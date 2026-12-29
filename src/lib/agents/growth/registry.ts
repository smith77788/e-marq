import type { GrowthAgent } from "../core/agent";
import { aovBoosterAgent } from "./aovBooster";
import { inventoryGuardAgent } from "./inventoryGuard";
import { retentionAgent } from "./retention";

/** Щоб додати агента, реалізуйте GrowthAgent і допишіть його сюди. */
export const GROWTH_AGENTS: readonly GrowthAgent[] = [
  retentionAgent,
  aovBoosterAgent,
  inventoryGuardAgent,
];
