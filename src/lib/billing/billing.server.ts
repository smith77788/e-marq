/**
 * Payment lifecycle: start a checkout, apply a provider's answer, charge renewals.
 * The database decides what a payment changes; this module only carries facts to it.
 */
import { billingDb, type BillingProvider, type ClaimedRenewal, type PaymentRow } from "./db.server";
import {
  chargeSavedCard,
  configuredProviders,
  lookUpPayment,
  startCheckout,
  type ChargeResult,
  type CheckoutStart,
  type PaymentKey,
} from "./providers.server";

const PAYMENT_COLUMNS =
  "id, tenant_id, plan_id, kind, pack_key, amount_cents, currency, provider, provider_order_id, provider_transaction_id, renewal_key, status, metadata, created_at";

export function appBaseUrl(fallback: string): string {
  return (process.env.PUBLIC_APP_URL || process.env.APP_BASE_URL || fallback).replace(/\/+$/, "");
}

export async function createCheckout(input: {
  tenantId: string;
  kind: "subscription" | "topup";
  itemKey: string;
  provider: BillingProvider;
  email?: string;
  ip: string;
  baseUrl: string;
}): Promise<CheckoutStart> {
  if (!configuredProviders().includes(input.provider)) throw new Error("provider_not_configured");
  const { data: payment, error } = await billingDb.rpc("billing_create_payment", {
    _tenant_id: input.tenantId,
    _kind: input.kind,
    _item_key: input.itemKey,
    _provider: input.provider,
  });
  if (error || !payment) throw new Error(error?.message ?? "payment_not_created");

  let started: CheckoutStart;
  try {
    started = await startCheckout({
      payment,
      title:
        input.kind === "topup"
          ? `MARQ AI ${input.itemKey.replace("pack_", "")}`
          : `MARQ ${input.itemKey}`,
      email: input.email,
      baseUrl: input.baseUrl,
    });
  } catch (e) {
    await failPayment(payment.id, e instanceof Error ? e.message : String(e));
    throw new Error("provider_unavailable");
  }
  const { error: saveError } = await billingDb
    .from("subscription_payments")
    .update({ provider_transaction_id: started.externalId ?? null, metadata: { ip: input.ip } })
    .eq("id", payment.id);
  // Without the provider's id a lost webhook could never be reconciled.
  if (saveError) throw new Error(saveError.message);
  return started;
}

async function failPayment(paymentId: string, reason: string): Promise<void> {
  const { error } = await billingDb.rpc("billing_fail_payment", {
    _payment_id: paymentId,
    _error: reason,
  });
  if (error) throw new Error(error.message);
}

/** Apply what the provider reported. Repeating it is harmless. */
export async function applyResult(payment: PaymentRow, result: ChargeResult): Promise<string> {
  if (result.status === "paid") {
    const saveCard = payment.kind === "subscription" && !!result.token;
    const { data, error } = await billingDb.rpc("billing_complete_payment", {
      _payment_id: payment.id,
      _amount_cents: result.amountCents,
      _currency: result.currency,
      _transaction_id: result.transactionId,
      _token: saveCard ? (result.token ?? null) : null,
      _payer: saveCard ? (result.payer ?? {}) : null,
      _card_mask: saveCard ? (result.cardMask ?? null) : null,
    });
    if (error || !data) throw new Error(error?.message ?? "completion_failed");
    // A missing document is created by the hourly job, so it must not fail the payment.
    const docs = await billingDb.rpc("billing_issue_documents", {});
    if (docs.error) console.error("[billing] documents:", docs.error.message);
    return data;
  }
  if (result.status === "refunded") {
    if (!result.full) {
      await raiseAlert(
        payment,
        "partial_refund",
        "Only a part was refunded; the plan was not changed.",
      );
      return "partly_refunded";
    }
    const { error } = await billingDb.rpc("billing_refund_payment", {
      _payment_id: payment.id,
      _reason: `refunded at ${payment.provider}`,
    });
    if (error) throw new Error(error.message);
    // A payment refunded before we saw it succeed is simply not paid. No effect on others.
    await failPayment(payment.id, "refunded");
    return "refunded";
  }
  if (result.status === "declined") {
    await failPayment(payment.id, result.error);
    return "failed";
  }
  if (result.status === "pending" && result.transactionId && !payment.provider_transaction_id) {
    const { error } = await billingDb
      .from("subscription_payments")
      .update({ provider_transaction_id: result.transactionId })
      .eq("id", payment.id);
    if (error) throw new Error(error.message);
  }
  return result.status;
}

export async function findPayment(
  provider: BillingProvider,
  key: PaymentKey,
): Promise<PaymentRow | null> {
  const { data, error } = await billingDb
    .from("subscription_payments")
    .select(PAYMENT_COLUMNS)
    .eq("provider", provider)
    .eq(key.column, key.value)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data as PaymentRow | null;
}

async function paymentById(id: string): Promise<PaymentRow> {
  const { data, error } = await billingDb
    .from("subscription_payments")
    .select(PAYMENT_COLUMNS)
    .eq("id", id)
    .single();
  if (error) throw new Error(error.message);
  return data as PaymentRow;
}

async function raiseAlert(payment: PaymentRow, kind: string, note: string): Promise<void> {
  const { error } = await billingDb.from("billing_alerts").upsert(
    {
      tenant_id: payment.tenant_id,
      kind,
      dedup_key: `${kind}:${payment.id}`,
      details: { payment_id: payment.id, provider: payment.provider, note },
    },
    { onConflict: "dedup_key", ignoreDuplicates: true },
  );
  if (error) console.error("[billing] alert:", error.message);
}

const count = (map: Record<string, number>, key: string) => {
  map[key] = (map[key] ?? 0) + 1;
};

/** Settle payments whose webhook never came or whose charge was cut off half-way. */
async function reconcile(summary: Record<string, number>): Promise<void> {
  const { data, error } = await billingDb
    .from("subscription_payments")
    .select(PAYMENT_COLUMNS)
    .in("status", ["pending", "processing"])
    .lt("created_at", new Date(Date.now() - 10 * 60_000).toISOString())
    .order("created_at", { ascending: true })
    .limit(50);
  if (error) throw new Error(error.message);
  for (const payment of (data ?? []) as PaymentRow[]) {
    try {
      const result = await lookUpPayment(payment);
      count(summary, `reconciled_${await applyResult(payment, result)}`);
      // An unfinished checkout is normal; an unexplained card charge is not. It is never
      // charged again automatically, because the first attempt may have taken the money.
      if (result.status === "unknown" && payment.renewal_key)
        await raiseAlert(payment, "charge_outcome_unknown", result.error);
    } catch (e) {
      count(summary, "errors");
      console.error("[billing] reconcile", payment.id, e instanceof Error ? e.message : e);
    }
  }
}

export async function runRenewals(baseUrl: string): Promise<Record<string, number>> {
  const summary: Record<string, number> = {};
  await reconcile(summary);
  // Without any merchant account a claim could only decline everybody.
  if (configuredProviders().length === 0) return summary;

  const { data, error } = await billingDb.rpc("billing_claim_renewals", { _limit: 20 });
  if (error) throw new Error(error.message);
  for (const renewal of (data ?? []) as ClaimedRenewal[]) {
    try {
      const result = await chargeSavedCard(renewal, baseUrl);
      count(summary, `renewal_${await applyResult(await paymentById(renewal.payment_id), result)}`);
    } catch (e) {
      // The payment stays 'processing' and the next run looks it up at the provider.
      count(summary, "errors");
      console.error("[billing] renewal", renewal.payment_id, e instanceof Error ? e.message : e);
    }
  }
  return summary;
}
