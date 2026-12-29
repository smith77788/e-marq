/**
 * Compares the outline that a workshop's camera measured with the design.
 * The software that turns the camera picture into millimetres runs at the
 * workshop; the verdict is made here and does not depend on the workshop.
 */
import { polygonArea, signedDistance, type Insole, type Point } from "./insole";
import type { InspectionReport } from "./schemas";

export type InspectionResult = {
  verdict: "pass" | "review" | "fail";
  maxDeviationMm: number;
  meanDeviationMm: number;
  areaDifferencePct: number;
  thicknessDifferenceMm: number;
};

/** Up to PASS the part is accepted, above FAIL it is scrap, between them a person decides. */
export const TOLERANCE = {
  outlineMm: { pass: 1.5, fail: 4 },
  thicknessMm: { pass: 0.6, fail: 1.5 },
} as const;

function resample(loop: readonly Point[], count: number): Point[] {
  const lengths = loop.map((p, i) => {
    const q = loop[(i + 1) % loop.length];
    return Math.hypot(q[0] - p[0], q[1] - p[1]);
  });
  const total = lengths.reduce((a, b) => a + b, 0);
  const out: Point[] = [];
  let i = 0;
  let passed = 0;
  for (let n = 0; n < count; n++) {
    const target = (n * total) / count;
    while (i < loop.length - 1 && passed + lengths[i] < target) passed += lengths[i++];
    const t = lengths[i] === 0 ? 0 : (target - passed) / lengths[i];
    const [ax, ay] = loop[i];
    const [bx, by] = loop[(i + 1) % loop.length];
    out.push([ax + (bx - ax) * t, ay + (by - ay) * t]);
  }
  return out;
}

/** Centre of the points and the direction of their longest extent. */
function pose(points: readonly Point[]) {
  const n = points.length;
  const cx = points.reduce((s, p) => s + p[0], 0) / n;
  const cy = points.reduce((s, p) => s + p[1], 0) / n;
  let xx = 0;
  let yy = 0;
  let xy = 0;
  for (const [x, y] of points) {
    xx += (x - cx) ** 2;
    yy += (y - cy) ** 2;
    xy += (x - cx) * (y - cy);
  }
  return { cx, cy, angle: Math.atan2(2 * xy, xx - yy) / 2 };
}

export function inspectPart(insole: Insole, report: InspectionReport): InspectionResult {
  const expected = resample(insole.outline, 240);
  const measured = resample(report.outlineMm, 240);
  const e = pose(expected);
  const m = pose(measured);
  type Fit = { angle: number; dx: number; dy: number };
  const apply = (f: Fit): Point[] => {
    const cos = Math.cos(f.angle);
    const sin = Math.sin(f.angle);
    return measured.map(([x, y]) => [
      (x - m.cx) * cos - (y - m.cy) * sin + e.cx + f.dx,
      (x - m.cx) * sin + (y - m.cy) * cos + e.cy + f.dy,
    ]);
  };
  const cost = (f: Fit) =>
    apply(f).reduce((s, [x, y]) => s + Math.abs(signedDistance(expected, x, y)), 0) /
    measured.length;

  // The part may lie either way round under the camera. Only rotation and
  // shift are tried: a mirrored outline means the wrong foot was made.
  let best: { fit: Fit; cost: number } | null = null;
  for (const start of [e.angle - m.angle, e.angle - m.angle + Math.PI]) {
    let fit: Fit = { angle: start, dx: 0, dy: 0 };
    let current = cost(fit);
    for (let turn = 0.04, shift = 2; shift > 0.02; ) {
      const tries: Fit[] = [
        { ...fit, angle: fit.angle + turn },
        { ...fit, angle: fit.angle - turn },
        { ...fit, dx: fit.dx + shift },
        { ...fit, dx: fit.dx - shift },
        { ...fit, dy: fit.dy + shift },
        { ...fit, dy: fit.dy - shift },
      ];
      const scored = tries.map((f) => ({ f, c: cost(f) })).sort((a, b) => a.c - b.c)[0];
      if (scored.c < current - 1e-6) {
        fit = scored.f;
        current = scored.c;
      } else {
        turn /= 2;
        shift /= 2;
      }
    }
    if (!best || current < best.cost) best = { fit, cost: current };
  }
  const placed = best ? apply(best.fit) : measured;
  // Both directions, so that a missing piece and an extra piece are both seen.
  const deviations = [
    ...placed.map(([x, y]) => Math.abs(signedDistance(expected, x, y))),
    ...expected.map(([x, y]) => Math.abs(signedDistance(placed, x, y))),
  ];
  const maxDeviationMm = Math.max(...deviations);
  const thicknessDifferenceMm = report.maxThicknessMm - insole.maxHeightMm;
  const off = Math.abs(thicknessDifferenceMm);
  const verdict =
    maxDeviationMm > TOLERANCE.outlineMm.fail || off > TOLERANCE.thicknessMm.fail
      ? "fail"
      : maxDeviationMm > TOLERANCE.outlineMm.pass || off > TOLERANCE.thicknessMm.pass
        ? "review"
        : "pass";
  return {
    verdict,
    maxDeviationMm,
    meanDeviationMm: deviations.reduce((a, b) => a + b, 0) / deviations.length,
    areaDifferencePct: (Math.abs(polygonArea(report.outlineMm)) / insole.areaMm2 - 1) * 100,
    thicknessDifferenceMm,
  };
}
