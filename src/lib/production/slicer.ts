/**
 * Slices an insole into Marlin G-code: two walls, solid skins, sparse filling.
 * Pure and deterministic. The result is always checked by gcodeCheck.ts, which
 * shares no code with this file.
 */
import { BASE_MM, sample, type Field, type Insole, type Point } from "./insole";
import { MATERIALS, type Machine, type MaterialId } from "./schemas";

export type SliceResult = {
  gcode: string;
  layers: number;
  filamentMm: number;
  grams: number;
  minutes: number;
  rotated: boolean;
};

export const FILAMENT_DIAMETER_MM = 1.75;
export const BED_MARGIN_MM = 5;
const FILAMENT_AREA = Math.PI * (FILAMENT_DIAMETER_MM / 2) ** 2;
const SOLID_LAYERS = 3;
const SPARSE_EVERY = 4; // every 4th line is printed, so 25 % filling
const TRAVEL_MM_S = 120;
const FIRST_LAYER_MM_S = 15;
const MAX_PRINT_MM_S = 35;
const RETRACT_MM = 1;
const RETRACT_MM_S = 25;

/** "none" when the insole does not fit this machine in either orientation. */
export function bedOrientation(insole: Insole, machine: Machine): "straight" | "rotated" | "none" {
  const w = insole.widthMm + 2 * BED_MARGIN_MM;
  const l = insole.lengthMm + 2 * BED_MARGIN_MM;
  if (insole.maxHeightMm + 10 > machine.maxZMm) return "none";
  if (w <= machine.bedXMm && l <= machine.bedYMm) return "straight";
  if (l <= machine.bedXMm && w <= machine.bedYMm) return "rotated";
  return "none";
}

/** Distance into the material at height z, positive inside. */
function layerField(insole: Insole, z: number): Field {
  const { distance, height } = insole;
  if (z < BASE_MM) return distance;
  const { nx, ny, step } = distance;
  const values = new Float64Array(nx * ny);
  const h = height.values;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      const l = h[k - (i > 0 ? 1 : 0)];
      const r = h[k + (i < nx - 1 ? 1 : 0)];
      const d = h[k - (j > 0 ? nx : 0)];
      const u = h[k + (j < ny - 1 ? nx : 0)];
      const slope = Math.max(Math.hypot(r - l, u - d) / (2 * step), 0.05);
      values[k] = Math.min(distance.values[k], (h[k] - z) / slope);
    }
  }
  return { ...distance, values };
}

/** Closed contours of field = level (marching squares). */
export function contours(f: Field, level: number): Point[][] {
  const next = new Map<number, { to: number; from: Point }>();
  const v = f.values;
  // Edge ids: 2k = from node k to the right, 2k + 1 = from node k upwards.
  const crossing = (id: number): Point => {
    const k = id >> 1;
    const other = id & 1 ? k + f.nx : k + 1;
    const t = (level - v[k]) / (v[other] - v[k]);
    const x = f.x0 + (k % f.nx) * f.step;
    const y = f.y0 + Math.floor(k / f.nx) * f.step;
    return id & 1 ? [x, y + t * f.step] : [x + t * f.step, y];
  };
  for (let j = 0; j < f.ny - 1; j++) {
    for (let i = 0; i < f.nx - 1; i++) {
      const k = j * f.nx + i;
      const a = v[k] > level;
      const b = v[k + 1] > level;
      const c = v[k + f.nx + 1] > level;
      const d = v[k + f.nx] > level;
      if (a === b && b === c && c === d) continue;
      const sides: [boolean, boolean, number][] = [
        [a, b, 2 * k],
        [b, c, 2 * (k + 1) + 1],
        [c, d, 2 * (k + f.nx)],
        [d, a, 2 * k + 1],
      ];
      // Walking the cell counter-clockwise, a contour with material on its left
      // enters where we step out of the material and leaves where we step in.
      const enters = sides.flatMap(([p, q], s) => (p && !q ? [s] : []));
      for (const s of enters) {
        for (let n = 1; n < 4; n++) {
          const e = (s + 4 - n) % 4;
          const [p, q, id] = sides[e];
          if (!p && q) {
            next.set(sides[s][2], { to: id, from: crossing(sides[s][2]) });
            break;
          }
        }
      }
    }
  }
  const loops: Point[][] = [];
  while (next.size > 0) {
    const start = next.keys().next().value as number;
    const loop: Point[] = [];
    let at = start;
    for (let seg = next.get(at); seg; seg = next.get(at)) {
      loop.push(seg.from);
      next.delete(at);
      at = seg.to;
    }
    if (at === start && loop.length >= 4) loops.push(loop);
  }
  return loops;
}

/** Drops points that lie within `tolerance` of the line between their neighbours. */
function simplify(loop: Point[], tolerance: number): Point[] {
  const out: Point[] = [loop[0]];
  let anchor = 0;
  for (let i = 2; i < loop.length; i++) {
    const [ax, ay] = loop[anchor];
    const [bx, by] = loop[i];
    const len = Math.hypot(bx - ax, by - ay) || 1;
    for (let k = anchor + 1; k < i; k++) {
      const off = Math.abs((bx - ax) * (loop[k][1] - ay) - (by - ay) * (loop[k][0] - ax)) / len;
      if (off > tolerance) {
        out.push(loop[i - 1]);
        anchor = i - 1;
        break;
      }
    }
  }
  out.push(loop[loop.length - 1]);
  return out;
}

function fillLines(
  insole: Insole,
  field: Field,
  z: number,
  layer: number,
  lineWidth: number,
  layerHeight: number,
): [Point, Point][] {
  const inset = 2 * lineWidth;
  const alongX = layer % 2 === 0;
  const f = field;
  const xMax = f.x0 + (f.nx - 1) * f.step;
  const yMax = f.y0 + (f.ny - 1) * f.step;
  const [from, to, lo, hi] = alongX ? [f.y0, yMax, f.x0, xMax] : [f.x0, xMax, f.y0, yMax];
  const out: [Point, Point][] = [];
  const count = Math.floor((to - from) / lineWidth);
  const step = 0.5;
  for (let n = 1; n < count; n++) {
    const across = from + n * lineWidth;
    const at = (s: number): Point => (alongX ? [s, across] : [across, s]);
    const wanted = (s: number) => {
      const [x, y] = at(s);
      if (sample(field, x, y) <= inset) return false;
      return (
        n % SPARSE_EVERY === 0 ||
        layer < SOLID_LAYERS ||
        sample(insole.height, x, y) - z < SOLID_LAYERS * layerHeight
      );
    };
    const row: [Point, Point][] = [];
    let begin: number | null = null;
    for (let s = lo; s <= hi; s += step) {
      const on = wanted(s);
      if (on && begin === null) begin = s;
      if (!on && begin !== null) {
        if (s - step - begin >= 1) row.push([at(begin), at(s - step)]);
        begin = null;
      }
    }
    // Zigzag: print every other row backwards to keep travel moves short.
    if (n % 2 === 1) row.reverse().forEach(([a, b]) => out.push([b, a]));
    else out.push(...row);
  }
  return out;
}

export function sliceInsole(insole: Insole, machine: Machine, materialId: MaterialId): SliceResult {
  const orientation = bedOrientation(insole, machine);
  if (orientation === "none") throw new Error("insole_does_not_fit_machine");
  const material = MATERIALS[materialId];
  const lineWidth = machine.nozzleMm * 1.125;
  const layerHeight = machine.nozzleMm * 0.5;
  const printSpeed = Math.min(MAX_PRINT_MM_S, material.maxFlowMm3PerS / (lineWidth * layerHeight));

  const xs = insole.outline.map((p) => p[0]);
  const midX = (Math.min(...xs) + Math.max(...xs)) / 2;
  const midY = insole.lengthMm / 2;
  const cx = machine.bedXMm / 2;
  const cy = machine.bedYMm / 2;
  const place = ([x, y]: Point): Point =>
    orientation === "straight" ? [x - midX + cx, y - midY + cy] : [cx - (y - midY), x - midX + cy];

  const out: string[] = [
    "; MARQ micro-production, comfort insole",
    `; material ${material.label}, nozzle ${machine.nozzleMm} mm, layer ${layerHeight.toFixed(2)} mm`,
    "G21",
    "G90",
    "M83",
    `M140 S${material.bedTempC}`,
    `M104 S${material.nozzleTempC}`,
    `M190 S${material.bedTempC}`,
    `M109 S${material.nozzleTempC}`,
    "G28",
    "G92 E0",
    "M107",
  ];
  let pos: Point = [0, 0];
  let filament = 0;
  let seconds = 0;
  const travel = (p: Point) => {
    const d = Math.hypot(p[0] - pos[0], p[1] - pos[1]);
    if (d < 0.01) return;
    const retract = d > 3;
    if (retract) out.push(`G1 E-${RETRACT_MM} F${RETRACT_MM_S * 60}`);
    out.push(`G0 X${p[0].toFixed(3)} Y${p[1].toFixed(3)} F${TRAVEL_MM_S * 60}`);
    if (retract) out.push(`G1 E${RETRACT_MM} F${RETRACT_MM_S * 60}`);
    seconds += d / TRAVEL_MM_S + (retract ? (2 * RETRACT_MM) / RETRACT_MM_S : 0);
    pos = p;
  };
  const extrude = (p: Point, speed: number) => {
    const d = Math.hypot(p[0] - pos[0], p[1] - pos[1]);
    if (d < 0.01) return;
    const e = (d * lineWidth * layerHeight) / FILAMENT_AREA;
    out.push(
      `G1 X${p[0].toFixed(3)} Y${p[1].toFixed(3)} E${e.toFixed(5)} F${Math.round(speed * 60)}`,
    );
    filament += e;
    seconds += d / speed;
    pos = p;
  };

  const layers = Math.floor(insole.maxHeightMm / layerHeight + 1e-9);
  for (let layer = 0; layer < layers; layer++) {
    const z = (layer + 0.5) * layerHeight;
    const field = layerField(insole, z);
    const speed = layer === 0 ? FIRST_LAYER_MM_S : printSpeed;
    out.push(`;LAYER:${layer}`, `G0 Z${((layer + 1) * layerHeight).toFixed(3)} F600`);
    if (layer === SOLID_LAYERS) out.push("M106 S128");
    for (const wall of [1.5, 0.5]) {
      for (const loop of contours(field, wall * lineWidth)) {
        const path = simplify(loop, 0.03).map(place);
        travel(path[0]);
        for (const p of path.slice(1)) extrude(p, speed);
        extrude(path[0], speed);
      }
    }
    for (const [a, b] of fillLines(insole, field, z, layer, lineWidth, layerHeight)) {
      travel(place(a));
      extrude(place(b), speed);
    }
  }
  out.push(
    "M107",
    "M104 S0",
    "M140 S0",
    `G0 Z${Math.min(machine.maxZMm, layers * layerHeight + 10).toFixed(3)} F600`,
    "M84",
  );
  return {
    gcode: out.join("\n") + "\n",
    layers,
    filamentMm: filament,
    grams: ((filament * FILAMENT_AREA) / 1000) * material.densityGPerCm3,
    minutes: seconds / 60,
    rotated: orientation === "rotated",
  };
}
