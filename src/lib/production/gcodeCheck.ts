/**
 * Independent safety check of generated G-code. It reads the program the way a
 * printer does and refuses anything outside the machine's stated limits. An
 * unknown command is an error, not a warning.
 */
import { MATERIALS, type Machine, type MaterialId } from "./schemas";

export type GcodeCheck = {
  ok: boolean;
  problems: string[];
  bounds: { minX: number; maxX: number; minY: number; maxY: number; maxZ: number };
  filamentMm: number;
};

const FILAMENT_AREA_MM2 = 2.405; // 1.75 mm
const MAX_FEED_MM_MIN = 12_000;
const MAX_PROBLEMS = 20;
const SETUP = new Set(["G21", "G90", "M83", "M84", "M106", "M107"]);
const HEAT = new Set(["M104", "M109", "M140", "M190"]);

export function checkGcode(gcode: string, machine: Machine, materialId: MaterialId): GcodeCheck {
  const material = MATERIALS[materialId];
  const problems: string[] = [];
  const bounds = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity, maxZ: 0 };
  const at = { X: 0, Y: 0, Z: 0 };
  const seen = new Set<string>();
  let feed = 0;
  let nozzle = 0;
  let bed = 0;
  let nozzleReady = false;
  let homed = false;
  let filament = 0;
  let retracted = 0;
  let printedZ = 0;

  const lines = gcode.split("\n");
  for (let n = 0; n < lines.length && problems.length < MAX_PROBLEMS; n++) {
    const line = lines[n].split(";")[0].trim();
    if (!line) continue;
    const fail = (why: string) => problems.push(`line ${n + 1}: ${why}`);
    const [command, ...words] = line.split(/\s+/);
    const args: Record<string, number> = {};
    let malformed = false;
    for (const word of words) {
      const m = /^([XYZEFS])(-?\d+(?:\.\d+)?)$/.exec(word);
      if (!m || m[1] in args) malformed = true;
      else args[m[1]] = Number(m[2]);
    }
    if (malformed) {
      fail("malformed arguments");
      continue;
    }

    if (SETUP.has(command)) {
      seen.add(command);
    } else if (command === "G28") {
      if (words.length > 0) fail("partial homing");
      homed = true;
      at.X = at.Y = at.Z = 0;
    } else if (command === "G92") {
      if (words.length !== 1 || args.E !== 0) fail("only G92 E0 is allowed");
    } else if (HEAT.has(command)) {
      const s = args.S;
      if (s === undefined || s < 0) fail("temperature missing");
      else if (command === "M104" || command === "M109") {
        if (s > Math.min(machine.maxNozzleTempC, material.maxNozzleTempC))
          fail(`nozzle ${s} C too hot`);
        nozzle = s;
        nozzleReady = command === "M109" && s >= material.minNozzleTempC;
      } else {
        if (s > machine.maxBedTempC) fail(`bed ${s} C too hot`);
        bed = s;
      }
    } else if (command === "G0" || command === "G1") {
      if (!homed) fail("move before homing");
      if (!seen.has("G90") || !seen.has("M83") || !seen.has("G21")) fail("units or modes not set");
      if (args.F !== undefined) feed = args.F;
      if (feed <= 0 || feed > MAX_FEED_MM_MIN) fail(`feed rate ${feed}`);
      const to = { X: args.X ?? at.X, Y: args.Y ?? at.Y, Z: args.Z ?? at.Z };
      if (to.X < 0 || to.X > machine.bedXMm || to.Y < 0 || to.Y > machine.bedYMm)
        fail("outside the bed");
      if (to.Z < 0 || to.Z > machine.maxZMm) fail("outside the Z range");
      const e = args.E ?? 0;
      const length = Math.hypot(to.X - at.X, to.Y - at.Y);
      if (command === "G0" && e !== 0) fail("extrusion in a travel move");
      if (e !== 0 && !nozzleReady) fail("extrusion with a cold nozzle");
      if (e !== 0 && length === 0) {
        retracted -= e;
        if (retracted < -1e-6 || retracted > 5) fail("unbalanced retraction");
      } else if (e < 0) {
        fail("negative extrusion while moving");
      } else if (e > 0) {
        if (to.Z !== at.Z) fail("extrusion while changing height");
        if (to.Z < printedZ) fail("printing below a finished layer");
        if (retracted > 1e-6) fail("printing while retracted");
        printedZ = to.Z;
        const flow = (e * FILAMENT_AREA_MM2) / (length / (feed / 60));
        // Rounding of very short segments may add a little.
        if (flow > material.maxFlowMm3PerS * 1.1) fail(`flow ${flow.toFixed(1)} mm3/s too high`);
        filament += e;
        bounds.minX = Math.min(bounds.minX, at.X, to.X);
        bounds.maxX = Math.max(bounds.maxX, at.X, to.X);
        bounds.minY = Math.min(bounds.minY, at.Y, to.Y);
        bounds.maxY = Math.max(bounds.maxY, at.Y, to.Y);
        bounds.maxZ = Math.max(bounds.maxZ, to.Z);
      }
      Object.assign(at, to);
    } else {
      fail(`command ${command} is not allowed`);
    }
  }
  if (problems.length === 0) {
    if (filament === 0) problems.push("nothing is printed");
    if (nozzle !== 0 || bed !== 0) problems.push("heaters stay on at the end");
  }
  return { ok: problems.length === 0, problems, bounds, filamentMm: filament };
}
