/**
 * Referral code kept in the browser between the /r/<code> page and the moment
 * the visitor creates a store. All rules live in the claim_referral function in
 * the database; this file only carries the code there.
 */
import { supabase } from "@/integrations/supabase/client";
import { withTimeout } from "@/lib/async/withTimeout";

const STORAGE_KEY = "marq.referral";
const TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function normalizeReferralCode(value: string): string | null {
  const code = value.trim().toUpperCase();
  return /^[A-Z0-9]{6,16}$/.test(code) ? code : null;
}

export function parseStoredReferral(raw: string | null, now: number): string | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const { code, savedAt } = value as { code?: unknown; savedAt?: unknown };
    if (typeof code !== "string" || typeof savedAt !== "number") return null;
    if (now - savedAt > TTL_MS) return null;
    return normalizeReferralCode(code);
  } catch {
    return null;
  }
}

export function rememberReferral(code: string): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ code, savedAt: Date.now() }));
  } catch {
    // Storage is blocked: the store can still be connected from the /r/ page.
  }
}

export function forgetReferral(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing was stored.
  }
}

export type ClaimResult = { kind: "store" | "partner"; partnerName: string | null };

export async function claimReferral(
  tenantId: string,
  code: string,
  source: "signup" | "connect",
): Promise<ClaimResult> {
  const { data, error } = await withTimeout(
    supabase.rpc("claim_referral", { _tenant_id: tenantId, _code: code, _source: source }),
    10_000,
    "Підключення триває занадто довго. Спробуйте ще раз.",
  );
  if (error) throw error;
  const row = data as { kind?: string; partner_name?: string | null } | null;
  return {
    kind: row?.kind === "partner" ? "partner" : "store",
    partnerName: row?.partner_name ?? null,
  };
}

/** Never throws: a referral problem must not block creating the store. */
export async function claimStoredReferral(tenantId: string): Promise<ClaimResult | null> {
  let code: string | null = null;
  try {
    code = parseStoredReferral(window.localStorage.getItem(STORAGE_KEY), Date.now());
  } catch {
    return null;
  }
  if (!code) return null;
  try {
    const result = await claimReferral(tenantId, code, "signup");
    forgetReferral();
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : (err as { message?: string }).message;
    console.warn("[referral] claim failed", message);
    // The database refused the code for good; a network failure keeps it.
    if (message?.startsWith("referral_")) forgetReferral();
    return null;
  }
}
