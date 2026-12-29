import { describe, expect, it } from "vitest";
import { proposalDraftSchema } from "@/lib/agents/core/contracts";
import { buildDemoDataset } from "./dataset";
import { buildDemoProposals } from "./proposals";

/** Valid, distinct UUIDs in a fixed order. */
function uuidSequence() {
  let n = 0;
  return () => `00000000-0000-4000-8000-${String(n++).padStart(12, "0")}`;
}

describe("buildDemoProposals", () => {
  const now = new Date("2026-12-29T10:00:00Z");
  const data = buildDemoDataset({ now, uuid: uuidSequence() });
  const proposals = buildDemoProposals(data, now);

  it("gives five cards from all three agents that pass the shared contract", () => {
    expect(proposals).toHaveLength(5);
    for (const p of proposals) expect(proposalDraftSchema.safeParse(p).success).toBe(true);
    expect(new Set(proposals.map((p) => p.agent_type)).size).toBe(3);
    expect(new Set(proposals.map((p) => p.dedup_key)).size).toBe(5);
    for (const p of proposals) expect(p.roi.net_profit_cents).toBeGreaterThan(0);
  });

  it("only refers to customers and products of the same dataset", () => {
    const customers = new Set(data.customers.map((c) => c.id));
    const products = new Set(data.products.map((p) => p.id));
    for (const { execution_payload: payload } of proposals) {
      if ("customer_ids" in payload) {
        expect(payload.customer_ids.every((id) => customers.has(id))).toBe(true);
      }
      if ("product_ids" in payload) {
        expect(payload.product_ids.every((id) => products.has(id))).toBe(true);
      }
    }
  });

  it("holds on any day the demo is opened", () => {
    for (const day of ["2027-02-28T23:59:00Z", "2027-07-15T03:00:00Z"]) {
      const at = new Date(day);
      const later = buildDemoDataset({ now: at, uuid: uuidSequence() });
      expect(buildDemoProposals(later, at)).toHaveLength(5);
    }
  });
});
