/**
 * Parametric insole: foot measurements in, a solid out. Pure and deterministic,
 * so the same measurements always give the same design hash.
 *
 * The solid is a height field: flat underside at z = 0, top surface h(x, y)
 * inside a closed outline. It therefore has no overhangs and prints without
 * supports. This is a comfort insole, not a medical device.
 *
 * Axes: y runs from heel (0) to toe, x points to the outer side of the foot
 * for a right foot. A left insole is the mirror image.
 */
import type { FootMeasures } from "./schemas";

export type Point = readonly [number, number];
export type Point3 = readonly [number, number, number];
export type Triangle = readonly [Point3, Point3, Point3];

/** Scalar field sampled on a square grid. */
export type Field = {
  x0: number;
  y0: number;
  step: number;
  nx: number;
  ny: number;
  values: Float64Array;
};

export type Insole = {
  outline: Point[];
  /** Signed distance to the outline, positive inside. */
  distance: Field;
  /** Thickness of the insole. */
  height: Field;
  lengthMm: number;
  widthMm: number;
  maxHeightMm: number;
  areaMm2: number;
  volumeMm3: number;
};

export const BASE_MM = 3;
const TOE_ALLOWANCE_MM = 8;
const HEEL_CUP_MM = 4;
const HEEL_CUP_WIDTH_MM = 12;
const ARCH_SUPPORT_SHARE = 0.6;
const ARCH_SUPPORT_MAX_MM = 18;
const GRID_MM = 1;
const ROWS = 160;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const smoothstep = (a: number, b: number, v: number) => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/** Smooth curve through control points, flat at each of them. */
function curve(points: readonly Point[], t: number): number {
  for (let i = 1; i < points.length; i++) {
    const [t1, v1] = points[i];
    if (t <= t1) {
      const [t0, v0] = points[i - 1];
      return v0 + (v1 - v0) * smoothstep(t0, t1, t);
    }
  }
  return points[points.length - 1][1];
}

export function sample(f: Field, x: number, y: number): number {
  const gx = clamp((x - f.x0) / f.step, 0, f.nx - 1.000001);
  const gy = clamp((y - f.y0) / f.step, 0, f.ny - 1.000001);
  const i = Math.floor(gx);
  const j = Math.floor(gy);
  const fx = gx - i;
  const fy = gy - j;
  const k = j * f.nx + i;
  const v = f.values;
  return (
    (v[k] * (1 - fx) + v[k + 1] * fx) * (1 - fy) +
    (v[k + f.nx] * (1 - fx) + v[k + f.nx + 1] * fx) * fy
  );
}

export function polygonArea(p: readonly Point[]): number {
  let sum = 0;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++)
    sum += p[j][0] * p[i][1] - p[i][0] * p[j][1];
  return sum / 2;
}

/** Signed distance from a point to a closed polygon, positive inside. */
export function signedDistance(p: readonly Point[], x: number, y: number): number {
  let best = Infinity;
  let inside = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [ax, ay] = p[j];
    const [bx, by] = p[i];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : clamp(((x - ax) * dx + (y - ay) * dy) / len2, 0, 1);
    const ex = x - ax - t * dx;
    const ey = y - ay - t * dy;
    best = Math.min(best, ex * ex + ey * ey);
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside ? Math.sqrt(best) : -Math.sqrt(best);
}

function shape(m: FootMeasures) {
  const length = m.lengthMm + TOE_ALLOWANCE_MM;
  const ball = m.ballWidthMm;
  const heel = m.heelWidthMm;
  const waist = Math.min(heel, ball * 0.78);
  const mirror = m.side === "right" ? 1 : -1;
  const width: Point[] = [
    [0, heel],
    [0.17, heel],
    [0.42, waist],
    [0.7, ball],
    [1, ball * 0.86],
  ];
  // The waist sits towards the outer side, the toes towards the big toe.
  const shift: Point[] = [
    [0, 0],
    [0.17, 0],
    [0.42, ball * 0.05],
    [0.7, 0],
    [1, -ball * 0.07],
  ];
  const halfWidth = (t: number) => {
    let cap = 1;
    if (t < 0.17) cap = Math.sqrt(Math.max(0, 1 - ((0.17 - t) / 0.17) ** 2));
    if (t > 0.75) cap = Math.sqrt(Math.max(0, 1 - ((t - 0.75) / 0.25) ** 2.4));
    return (curve(width, t) / 2) * cap;
  };
  return { length, mirror, halfWidth, centre: (t: number) => curve(shift, t) };
}

export function buildInsole(m: FootMeasures): Insole {
  const { length, mirror, halfWidth, centre } = shape(m);
  const medial: Point[] = [];
  const lateral: Point[] = [];
  for (let i = 0; i <= ROWS; i++) {
    const t = (1 - Math.cos((Math.PI * i) / ROWS)) / 2; // denser at the rounded ends
    medial.push([mirror * (centre(t) - halfWidth(t)), t * length]);
    if (i > 0 && i < ROWS) lateral.push([mirror * (centre(t) + halfWidth(t)), t * length]);
  }
  let outline: Point[] = [...lateral, ...medial.reverse()];
  if (polygonArea(outline) < 0) outline = outline.reverse();

  const xs = outline.map((p) => p[0]);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const margin = 3;
  const grid = {
    x0: Math.floor(minX) - margin,
    y0: -margin,
    step: GRID_MM,
    nx: Math.ceil((Math.ceil(maxX) - Math.floor(minX) + 2 * margin) / GRID_MM) + 1,
    ny: Math.ceil((length + 2 * margin) / GRID_MM) + 1,
  };
  const distance: Field = { ...grid, values: new Float64Array(grid.nx * grid.ny) };
  const height: Field = { ...grid, values: new Float64Array(grid.nx * grid.ny) };
  const arch = Math.min(m.archHeightMm * ARCH_SUPPORT_SHARE, ARCH_SUPPORT_MAX_MM);

  let volume = 0;
  let maxHeight = 0;
  for (let j = 0; j < grid.ny; j++) {
    const y = grid.y0 + j * GRID_MM;
    const t = clamp(y / length, 0, 1);
    const half = Math.max(halfWidth(t), 1);
    const alongArch = Math.abs(t - 0.42) < 0.24 ? Math.cos((Math.PI * (t - 0.42)) / 0.48) ** 2 : 0;
    const alongHeel = 1 - smoothstep(0.18, 0.36, t);
    for (let i = 0; i < grid.nx; i++) {
      const x = grid.x0 + i * GRID_MM;
      const d = signedDistance(outline, x, y);
      const u = (mirror * x - centre(t)) / half; // -1 inner edge, 1 outer edge
      const support = arch * alongArch * smoothstep(0.1, 1, -u);
      const cup = HEEL_CUP_MM * alongHeel * (1 - smoothstep(0, HEEL_CUP_WIDTH_MM, Math.max(d, 0)));
      const h = BASE_MM + Math.max(support, cup);
      const k = j * grid.nx + i;
      distance.values[k] = d;
      height.values[k] = h;
      if (d > 0) {
        volume += h * GRID_MM * GRID_MM;
        maxHeight = Math.max(maxHeight, h);
      }
    }
  }
  return {
    outline,
    distance,
    height,
    lengthMm: length,
    widthMm: maxX - minX,
    maxHeightMm: maxHeight,
    areaMm2: polygonArea(outline),
    volumeMm3: volume,
  };
}

/** Closed triangle mesh of the insole, for STL export and visual review. */
export function insoleMesh(m: FootMeasures, insole: Insole): Triangle[] {
  const { length, mirror, halfWidth, centre } = shape(m);
  const cols = 40;
  const vertex = (i: number, c: number, top: boolean): Point3 => {
    const t = (1 - Math.cos((Math.PI * i) / ROWS)) / 2;
    // sqrt(1 - x^2) is not exactly 0 at the ends in floating point.
    const half = i === 0 || i === ROWS ? 0 : halfWidth(t);
    const x = mirror * (centre(t) + ((2 * c) / cols - 1) * half);
    const y = t * length;
    return [x, y, top ? sample(insole.height, x, y) : 0];
  };
  const out: Triangle[] = [];
  const same = (a: Point3, b: Point3) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
  const add = (a: Point3, b: Point3, c: Point3) => {
    if (same(a, b) || same(b, c) || same(a, c)) return;
    out.push(mirror === 1 ? [a, b, c] : [a, c, b]);
  };
  const quad = (a: Point3, b: Point3, c: Point3, d: Point3) => {
    add(a, b, c);
    add(a, c, d);
  };
  for (let i = 0; i < ROWS; i++) {
    for (let c = 0; c < cols; c++) {
      quad(
        vertex(i, c, true),
        vertex(i, c + 1, true),
        vertex(i + 1, c + 1, true),
        vertex(i + 1, c, true),
      );
      quad(
        vertex(i, c, false),
        vertex(i + 1, c, false),
        vertex(i + 1, c + 1, false),
        vertex(i, c + 1, false),
      );
    }
    quad(vertex(i, 0, false), vertex(i, 0, true), vertex(i + 1, 0, true), vertex(i + 1, 0, false));
    quad(
      vertex(i, cols, false),
      vertex(i + 1, cols, false),
      vertex(i + 1, cols, true),
      vertex(i, cols, true),
    );
  }
  return out;
}
