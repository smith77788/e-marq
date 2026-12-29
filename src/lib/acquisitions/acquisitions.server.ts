import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Json } from "@/integrations/supabase/types";
import { buildTermSheet, buyoutPriceCents, MANAGEMENT_PROFIT_SHARE_PCT } from "./termSheet";
import type { DealTerms } from "./termSheet";
import { assetFactsSchema, valuationResultSchema } from "./types";
import { ENGINE_VERSION, valueAsset } from "./valuation";

const OFFER_VALID_DAYS = 14;
const SCAN_PARALLEL = 4;

/** Reads the store's facts now and stores a new valuation. Throws without consent. */
export async function valueStore(
  tenantId: string,
  opts: { discountRate?: number; userId: string },
): Promise<{ valuationId: string; candidate: boolean }> {
  const { data, error } = await supabaseAdmin.rpc("get_asset_facts", { _tenant_id: tenantId });
  if (error) throw new Error(error.message);
  const facts = assetFactsSchema.parse(data);
  const result = valueAsset(facts, { discountRate: opts.discountRate });

  const { data: row, error: insertError } = await supabaseAdmin
    .from("asset_valuations")
    .insert({
      tenant_id: tenantId,
      status: result.status,
      currency: facts.currency,
      equity_low_cents: result.equity_cents?.low ?? null,
      equity_base_cents: result.equity_cents?.base ?? null,
      equity_high_cents: result.equity_cents?.high ?? null,
      is_candidate: result.is_candidate,
      facts: facts satisfies Json,
      result: result satisfies Json,
      engine_version: ENGINE_VERSION,
      created_by: opts.userId,
    })
    .select("id")
    .single();
  if (insertError) throw new Error(insertError.message);
  return { valuationId: row.id, candidate: result.is_candidate };
}

/** Values every consenting store. One store's failure does not stop the others. */
export async function scanStores(userId: string): Promise<{
  valued: number;
  candidates: number;
  failed: { tenantId: string; error: string }[];
}> {
  const { data, error } = await supabaseAdmin
    .from("asset_valuation_consents")
    .select("tenant_id")
    .is("revoked_at", null)
    .order("granted_at")
    .limit(500);
  if (error) throw new Error(error.message);

  const summary = { valued: 0, candidates: 0, failed: [] as { tenantId: string; error: string }[] };
  const queue = data.map((r) => r.tenant_id);
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      try {
        const r = await valueStore(id, { userId });
        summary.valued++;
        if (r.candidate) summary.candidates++;
      } catch (e) {
        summary.failed.push({ tenantId: id, error: e instanceof Error ? e.message : String(e) });
      }
    }
  };
  await Promise.all(Array.from({ length: SCAN_PARALLEL }, worker));
  return summary;
}

/** Stores a DRAFT. Nothing is sent to the store's owner. */
export async function draftOffer(
  valuationId: string,
  terms: DealTerms,
  userId: string,
): Promise<{ offerId: string }> {
  const { data: v, error } = await supabaseAdmin
    .from("asset_valuations")
    .select("id, currency, result, created_at, tenants(name)")
    .eq("id", valuationId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!v) throw new Error("valuation_not_found");

  const valuation = valuationResultSchema.parse(v.result);
  const validUntil = new Date(Date.now() + OFFER_VALID_DAYS * 86_400_000);
  const document = buildTermSheet({
    storeName: v.tenants?.name ?? "",
    currency: v.currency,
    valuation,
    valuedAt: new Date(v.created_at),
    validUntil,
    terms,
  });
  const { data: offerId, error: rpcError } = await supabaseAdmin.rpc("create_acquisition_offer", {
    _valuation_id: valuationId,
    _deal_type: terms.type,
    _stake_pct: terms.type === "BUYOUT" ? terms.stakePct : null,
    _price_cents:
      terms.type === "BUYOUT"
        ? buyoutPriceCents(valuation.equity_cents?.base ?? 0, terms.stakePct)
        : null,
    _profit_share_pct: terms.type === "MANAGEMENT" ? MANAGEMENT_PROFIT_SHARE_PCT : null,
    _document_md: document,
    _valid_until: validUntil.toISOString().slice(0, 10),
    _created_by: userId,
  });
  if (rpcError) throw new Error(rpcError.message);
  return { offerId };
}
