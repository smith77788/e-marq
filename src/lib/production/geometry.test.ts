import { describe, expect, it } from "vitest";
import { buildInsole, insoleMesh, polygonArea, type Point3 } from "./insole";
import { toDxf, toStl } from "./files";
import { contours, sliceInsole } from "./slicer";
import { checkGcode } from "./gcodeCheck";
import { FootMeasuresSchema, type FootMeasures, type Machine } from "./schemas";

const foot: FootMeasures = {
  side: "right",
  lengthMm: 262,
  ballWidthMm: 101,
  heelWidthMm: 66,
  archHeightMm: 24,
};
const machine: Machine = {
  bedXMm: 300,
  bedYMm: 300,
  maxZMm: 300,
  nozzleMm: 0.6,
  maxNozzleTempC: 260,
  maxBedTempC: 100,
  materials: ["TPU_95A"],
};
const FEET: FootMeasures[] = [
  foot,
  { ...foot, side: "left" },
  { side: "left", lengthMm: 130, ballWidthMm: 55, heelWidthMm: 38, archHeightMm: 0 },
  { side: "right", lengthMm: 330, ballWidthMm: 128, heelWidthMm: 85, archHeightMm: 45 },
];

describe("measurements", () => {
  it("rejects swapped and impossible values", () => {
    expect(FootMeasuresSchema.safeParse(foot).success).toBe(true);
    expect(FootMeasuresSchema.safeParse({ ...foot, heelWidthMm: 110 }).success).toBe(false);
    expect(FootMeasuresSchema.safeParse({ ...foot, ballWidthMm: 60 }).success).toBe(false);
    expect(FootMeasuresSchema.safeParse({ ...foot, lengthMm: 26.2 }).success).toBe(false);
  });
});

describe("insole solid", () => {
  it.each(FEET)("is a closed, outward-facing mesh with the volume of the height field: %o", (m) => {
    const insole = buildInsole(m);
    const mesh = insoleMesh(m, insole);
    const key = (p: Point3) => p.join(",");
    const edges = new Map<string, number>();
    let volume = 0;
    for (const [a, b, c] of mesh) {
      for (const [p, q] of [
        [a, b],
        [b, c],
        [c, a],
      ] as const) {
        edges.set(`${key(p)}|${key(q)}`, (edges.get(`${key(p)}|${key(q)}`) ?? 0) + 1);
      }
      volume +=
        (a[0] * (b[1] * c[2] - b[2] * c[1]) -
          a[1] * (b[0] * c[2] - b[2] * c[0]) +
          a[2] * (b[0] * c[1] - b[1] * c[0])) /
        6;
    }
    let open = 0;
    for (const [e, n] of edges) {
      const [p, q] = e.split("|");
      if (n !== 1 || edges.get(`${q}|${p}`) !== 1) open++;
    }
    expect(open).toBe(0);
    expect(volume / insole.volumeMm3).toBeGreaterThan(0.98);
    expect(volume / insole.volumeMm3).toBeLessThan(1.02);
    expect(insole.widthMm).toBeGreaterThan(m.ballWidthMm * 0.97);
    expect(insole.widthMm).toBeLessThan(m.ballWidthMm * 1.08);
  });

  it("mirrors left and right", () => {
    const right = buildInsole(foot);
    const left = buildInsole({ ...foot, side: "left" });
    expect(left.areaMm2).toBeCloseTo(right.areaMm2, 6);
    const xs = (o: typeof right) => o.outline.map((p) => p[0]);
    expect(Math.min(...xs(left))).toBeCloseTo(-Math.max(...xs(right)), 9);
  });

  it("exports STL and DXF with the right sizes", () => {
    const insole = buildInsole(foot);
    const mesh = insoleMesh(foot, insole);
    const stl = toStl(mesh);
    expect(stl.byteLength).toBe(84 + 50 * mesh.length);
    expect(new DataView(stl.buffer).getUint32(80, true)).toBe(mesh.length);
    expect(toDxf(insole.outline).match(/VERTEX/g)).toHaveLength(insole.outline.length);
  });
});

describe("slicer", () => {
  it("traces contours that enclose the right area", () => {
    const insole = buildInsole(foot);
    const loops = contours(insole.distance, 0);
    expect(loops).toHaveLength(1);
    expect(Math.abs(polygonArea(loops[0]))).toBeCloseTo(insole.areaMm2, -2);
  });

  it.each(FEET)("produces G-code that passes the independent check: %o", (m) => {
    const insole = buildInsole(m);
    const big = { ...machine, bedYMm: 400 };
    const r = sliceInsole(insole, big, "TPU_95A");
    const check = checkGcode(r.gcode, big, "TPU_95A");
    expect(check.problems).toEqual([]);
    expect(check.filamentMm).toBeCloseTo(r.filamentMm, 0);
    // The printed part has the size of the design, within one line width.
    expect(Math.abs(check.bounds.maxY - check.bounds.minY - insole.lengthMm)).toBeLessThan(1);
    expect(Math.abs(check.bounds.maxX - check.bounds.minX - insole.widthMm)).toBeLessThan(1);
    expect(insole.maxHeightMm - check.bounds.maxZ).toBeLessThan(0.31);
    // Plastic used: less than a solid block, more than the sparse filling alone.
    const share = (r.filamentMm * 2.405) / insole.volumeMm3;
    expect(share).toBeGreaterThan(0.3);
    expect(share).toBeLessThan(1);
    expect(sliceInsole(insole, big, "TPU_95A").gcode).toBe(r.gcode);
  });

  it("turns the part when only that way fits, and refuses a small bed", () => {
    const insole = buildInsole(foot);
    const wide = { ...machine, bedXMm: 320, bedYMm: 150 };
    const r = sliceInsole(insole, wide, "TPU_95A");
    expect(r.rotated).toBe(true);
    expect(checkGcode(r.gcode, wide, "TPU_95A").ok).toBe(true);
    expect(() => sliceInsole(insole, { ...machine, bedXMm: 220, bedYMm: 220 }, "TPU_95A")).toThrow(
      "insole_does_not_fit_machine",
    );
  });
});

describe("G-code check", () => {
  const head = "G21\nG90\nM83\nM190 S45\nM109 S225\nG28\n";
  const tail = "M104 S0\nM140 S0\n";
  const problems = (body: string) =>
    checkGcode(head + body + tail, machine, "TPU_95A").problems.join();
  it.each([
    ["G1 X10 Y10 E0.1 F600\nM502\n", "not allowed"],
    ["G1 X400 Y10 E0.1 F600\n", "outside the bed"],
    ["G1 X10 Y10 E9 F1800\n", "flow"],
    ["G1 X10 Y10 E-1 F600\n", "negative"],
    ["M104 S300\n", "too hot"],
    ["G1 X10 Y1O E0.1 F600\n", "malformed"],
    ["G0 Z1 F600\nG1 X10 Y10 E0.1\nG0 Z0.2\nG1 X20 Y10 E0.1\n", "below a finished layer"],
    ["", "nothing is printed"],
  ])("refuses %j", (body, why) => {
    expect(problems(body)).toContain(why);
  });
  it("refuses a cold start and heaters left on", () => {
    expect(
      checkGcode("G21\nG90\nM83\nG28\nG1 X10 Y10 E0.1 F600\n", machine, "TPU_95A").problems[0],
    ).toContain("cold");
    expect(checkGcode(head + "G1 X10 Y10 E0.1 F600\n", machine, "TPU_95A").problems[0]).toContain(
      "heaters",
    );
  });
});
