/** Machine-readable files made from a design. */
import type { Point, Triangle } from "./insole";

/** Binary STL, millimetres. */
export function toStl(triangles: readonly Triangle[]): Uint8Array<ArrayBuffer> {
  const buffer = new ArrayBuffer(84 + triangles.length * 50);
  const view = new DataView(buffer);
  view.setUint32(80, triangles.length, true);
  let at = 84;
  for (const [a, b, c] of triangles) {
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const len = Math.hypot(n[0], n[1], n[2]) || 1;
    for (const value of [n[0] / len, n[1] / len, n[2] / len, ...a, ...b, ...c]) {
      view.setFloat32(at, value, true);
      at += 4;
    }
    at += 2;
  }
  return new Uint8Array(buffer);
}

/** Cutting pattern of the top cover as DXF R12 (one closed polyline, millimetres). */
export function toDxf(outline: readonly Point[]): string {
  const lines: (string | number)[] = [
    0,
    "SECTION",
    2,
    "HEADER",
    9,
    "$ACADVER",
    1,
    "AC1009",
    9,
    "$INSUNITS",
    70,
    4,
    0,
    "ENDSEC",
    0,
    "SECTION",
    2,
    "ENTITIES",
    0,
    "POLYLINE",
    8,
    "CUT",
    66,
    1,
    10,
    "0.0",
    20,
    "0.0",
    30,
    "0.0",
    70,
    1,
  ];
  for (const [x, y] of outline) {
    lines.push(0, "VERTEX", 8, "CUT", 10, x.toFixed(3), 20, y.toFixed(3), 30, "0.0");
  }
  lines.push(0, "SEQEND", 8, "CUT", 0, "ENDSEC", 0, "EOF");
  return lines.join("\r\n") + "\r\n";
}
