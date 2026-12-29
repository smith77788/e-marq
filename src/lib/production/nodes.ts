/** Chooses the workshop for a job. Pure: the caller loads the facts. */
import type { Insole } from "./insole";
import { MATERIALS, type Machine, type MaterialId } from "./schemas";
import { bedOrientation } from "./slicer";

export const ONLINE_WINDOW_MS = 15 * 60_000;

export type NodeFacts = {
  id: string;
  country: string;
  city: string;
  machine: Machine;
  isActive: boolean;
  hasKey: boolean;
  lastSeenAt: string | null;
  /** Jobs offered to the workshop or in production there. */
  openJobs: number;
};
export type Destination = { country: string | null; city: string | null };
export type NoNodeReason = "no_nodes" | "none_online" | "none_capable";
export type NodeChoice =
  | { status: "ok"; nodeId: string; proximity: "same_city" | "same_country" | "unknown" }
  | { status: "none"; reason: NoNodeReason };

export function canProduce(machine: Machine, insole: Insole, materialId: MaterialId): boolean {
  const material = MATERIALS[materialId];
  return (
    machine.materials.includes(materialId) &&
    machine.maxNozzleTempC >= material.nozzleTempC &&
    machine.maxBedTempC >= material.bedTempC &&
    bedOrientation(insole, machine) !== "none"
  );
}

const norm = (s: string | null) =>
  (s ?? "")
    .trim()
    .toLocaleLowerCase("uk")
    .replace(/^м\.\s*/, "");

/**
 * Free workshops first, then the closest, then the shortest queue. Closeness is
 * the same city or country, because orders carry no coordinates.
 */
export function chooseNode(
  nodes: readonly NodeFacts[],
  insole: Insole,
  materialId: MaterialId,
  to: Destination,
  now: Date,
): NodeChoice {
  const active = nodes.filter((n) => n.isActive);
  if (active.length === 0) return { status: "none", reason: "no_nodes" };
  const capable = active.filter((n) => canProduce(n.machine, insole, materialId));
  if (capable.length === 0) return { status: "none", reason: "none_capable" };
  const online = capable.filter(
    (n) =>
      n.hasKey &&
      n.lastSeenAt !== null &&
      now.getTime() - Date.parse(n.lastSeenAt) <= ONLINE_WINDOW_MS,
  );
  if (online.length === 0) return { status: "none", reason: "none_online" };
  const distance = (n: NodeFacts) => {
    const sameCountry = to.country !== null && norm(n.country) === norm(to.country);
    const countryConflicts = to.country !== null && !sameCountry;
    if (to.city !== null && norm(n.city) === norm(to.city) && !countryConflicts) return 0;
    return sameCountry ? 1 : 2;
  };
  const [best] = [...online].sort(
    (a, b) =>
      Math.min(a.openJobs, 1) - Math.min(b.openJobs, 1) ||
      distance(a) - distance(b) ||
      a.openJobs - b.openJobs ||
      a.id.localeCompare(b.id),
  );
  const proximity = (["same_city", "same_country", "unknown"] as const)[distance(best)];
  return { status: "ok", nodeId: best.id, proximity };
}
