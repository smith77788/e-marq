/**
 * MARQ's own merchant accounts (plan and top-up payments). Keys come from the
 * environment, never from tenant_configs: those are the shops' accounts.
 *
 * Monobank  https://monobank.ua/api-docs/acquiring
 * WayForPay https://wiki.wayforpay.com/en/view/852194 (Charge), /852117 (Check status)
 * Stripe    https://docs.stripe.com/payments/checkout/save-during-payment
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  createMonoInvoice,
  getMonoInvoiceStatus,
  type MonoInvoiceStatus,
} from "@/lib/payments/monobank.server";
import {
  buildWayForPayForm,
  md5Hmac,
  verifyWayForPayCallback,
  type WayForPayCallback,
} from "@/lib/payments/wayforpay.server";
import type { BillingProvider, ClaimedRenewal, Payer, PaymentRow } from "./db.server";

const TIMEOUT_MS = 25_000;
const UAH = 980;

/** What a provider says about a payment. "unknown" means money may or may not have moved. */
export type ChargeResult =
  | {
      status: "paid";
      amountCents: number;
      currency: string;
      transactionId: string | null;
      token?: string;
      payer?: Payer;
      cardMask?: string;
    }
  | { status: "declined"; error: string }
  | { status: "pending"; transactionId?: string }
  /** Money went back to the payer: all of it, or a part that a person has to settle. */
  | { status: "refunded"; full: boolean }
  | { status: "unknown"; error: string };

export type CheckoutStart = {
  /** Where to send the browser. With `fields`, submit them there as a POST form. */
  url: string;
  fields?: Record<string, string>;
  /** Provider's own id of the checkout, needed to look the payment up later. */
  externalId?: string;
};

export type CheckoutInput = { payment: PaymentRow; title: string; email?: string; baseUrl: string };

function env(name: string): string {
  return (process.env[name] ?? "").trim();
}

const mono = () => env("BILLING_MONOBANK_TOKEN");
const wfp = () => ({
  account: env("BILLING_WAYFORPAY_ACCOUNT"),
  secret: env("BILLING_WAYFORPAY_SECRET"),
  domain: env("BILLING_WAYFORPAY_DOMAIN"),
});
const stripeKey = () => env("STRIPE_SECRET_KEY");

export function configuredProviders(): BillingProvider[] {
  const w = wfp();
  const list: BillingProvider[] = [];
  if (mono()) list.push("monobank");
  if (w.account && w.secret && w.domain) list.push("wayforpay");
  if (stripeKey() && env("STRIPE_WEBHOOK_SECRET")) list.push("stripe");
  return list;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** "1200.5" → 120050 without float drift. */
const toCents = (amount: unknown) => Math.round(Number(amount) * 100);

// ─── Monobank ───────────────────────────────────────────────────────────────

export function monoResult(s: MonoInvoiceStatus): ChargeResult {
  switch (s.status) {
    case "reversed":
      return { status: "refunded", full: !s.finalAmount };
    case "success":
      return {
        status: "paid",
        amountCents: s.amount,
        currency: s.ccy === UAH ? "UAH" : String(s.ccy),
        transactionId: s.invoiceId,
        token: s.walletData?.cardToken,
        cardMask: s.paymentInfo?.maskedPan,
      };
    case "failure":
    case "expired":
      return { status: "declined", error: s.failureReason ?? s.status };
    default:
      return { status: "pending", transactionId: s.invoiceId };
  }
}

async function monoCharge(r: ClaimedRenewal, baseUrl: string): Promise<ChargeResult> {
  const res = await fetch("https://api.monobank.ua/api/merchant/wallet/payment", {
    method: "POST",
    headers: { "X-Token": mono(), "Content-Type": "application/json" },
    body: JSON.stringify({
      cardToken: r.token,
      amount: r.amount_cents,
      ccy: UAH,
      initiationKind: "merchant",
      webHookUrl: `${baseUrl}/api/public/billing/callback/monobank`,
      merchantPaymInfo: { reference: r.provider_order_id, destination: `MARQ ${r.plan_name}` },
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status >= 500) return { status: "unknown", error: `monobank HTTP ${res.status}` };
  if (!res.ok)
    return {
      status: "declined",
      error: `monobank HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`,
    };
  const body = (await res.json()) as Partial<MonoInvoiceStatus> & { tdsUrl?: string };
  if (!body.invoiceId) return { status: "unknown", error: "monobank: no invoiceId in the answer" };
  // The status endpoint is the authority on amount and currency.
  const status = await getMonoInvoiceStatus(mono(), body.invoiceId);
  return status ? monoResult(status) : { status: "pending", transactionId: body.invoiceId };
}

// ─── WayForPay ──────────────────────────────────────────────────────────────

export type WayForPayAnswer = Partial<WayForPayCallback> & {
  recToken?: string;
  email?: string;
  phone?: string;
  reason?: string;
  /** Sum of all refunds; the status check sends it. */
  refundAmount?: number;
};

export function wayForPayResult(a: WayForPayAnswer, ip?: string): ChargeResult {
  switch (a.transactionStatus) {
    case "Approved":
      return {
        status: "paid",
        amountCents: toCents(a.amount),
        currency: String(a.currency),
        transactionId: a.authCode ? String(a.authCode) : null,
        token: a.recToken || undefined,
        payer: { email: a.email, phone: a.phone, ip },
        cardMask: a.cardPan,
      };
    case "Declined":
    case "Expired":
      return {
        status: "declined",
        error: `${a.reasonCode ?? ""} ${a.reason ?? a.transactionStatus}`.trim(),
      };
    // "Voided" is a hold released before the money was taken.
    case "Voided":
    case "Refunded":
      return {
        status: "refunded",
        full: a.refundAmount === undefined || toCents(a.refundAmount) >= toCents(a.amount),
      };
    case "InProcessing":
    case "Pending":
    case "WaitingAuthComplete":
      return { status: "pending" };
    default:
      return {
        status: "unknown",
        error: `wayforpay: ${a.reasonCode ?? "?"} ${a.reason ?? "no status"}`,
      };
  }
}

async function wayForPayCall(body: Record<string, unknown>): Promise<ChargeResult> {
  const { account, secret } = wfp();
  const res = await fetch("https://api.wayforpay.com/api", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ apiVersion: 1, merchantAccount: account, ...body }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) return { status: "unknown", error: `wayforpay HTTP ${res.status}` };
  const answer = (await res.json()) as WayForPayAnswer;
  if (
    answer.transactionStatus === "Approved" &&
    !verifyWayForPayCallback(secret, answer as WayForPayCallback)
  ) {
    return { status: "unknown", error: "wayforpay: bad signature in the answer" };
  }
  return wayForPayResult(answer);
}

function wayForPayCharge(r: ClaimedRenewal, baseUrl: string): Promise<ChargeResult> {
  const { account, secret, domain } = wfp();
  const orderDate = Math.floor(Date.now() / 1000);
  const amount = String(r.amount_cents / 100);
  const name = `MARQ ${r.plan_name}`;
  return wayForPayCall({
    transactionType: "CHARGE",
    merchantDomainName: domain,
    merchantTransactionType: "SALE",
    merchantTransactionSecureType: "NON3DS",
    merchantSignature: md5Hmac(
      secret,
      [account, domain, r.provider_order_id, orderDate, amount, r.currency, name, 1, amount].join(
        ";",
      ),
    ),
    orderReference: r.provider_order_id,
    orderDate,
    amount,
    currency: r.currency,
    productName: [name],
    productPrice: [amount],
    productCount: [1],
    recToken: r.token,
    clientFirstName: r.tenant_name,
    clientLastName: r.tenant_name,
    clientEmail: r.payer.email,
    clientPhone: r.payer.phone,
    clientCountry: "UKR",
    clientIpAddress: r.payer.ip,
    serviceUrl: `${baseUrl}/api/public/billing/callback/wayforpay`,
  });
}

// ─── Stripe ─────────────────────────────────────────────────────────────────

type StripePaymentIntent = {
  id: string;
  status: string;
  amount_received: number;
  currency: string;
  customer: string | null;
  payment_method: string | { id: string; card?: { last4?: string } } | null;
  last_payment_error?: { message?: string } | null;
};
type StripeSession = {
  id: string;
  url: string | null;
  status: "open" | "complete" | "expired";
  client_reference_id: string | null;
  payment_intent: StripePaymentIntent | null;
};
type StripeError = {
  error?: { type?: string; message?: string; payment_intent?: StripePaymentIntent };
};

async function stripeCall<T>(
  path: string,
  params?: Record<string, string>,
  idempotencyKey?: string,
) {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: params ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${stripeKey()}`,
      ...(params ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: params ? new URLSearchParams(params) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return { httpStatus: res.status, body: (await res.json()) as T & StripeError };
}

export function stripeIntentResult(pi: StripePaymentIntent | null): ChargeResult {
  if (!pi) return { status: "pending" };
  if (pi.status === "succeeded") {
    const method =
      typeof pi.payment_method === "string" ? { id: pi.payment_method } : pi.payment_method;
    const last4 = method && "card" in method ? method.card?.last4 : undefined;
    return {
      status: "paid",
      amountCents: pi.amount_received,
      currency: pi.currency.toUpperCase(),
      transactionId: pi.id,
      token: pi.customer && method ? method.id : undefined,
      payer: pi.customer ? { customerId: pi.customer } : undefined,
      cardMask: last4 ? `**** ${last4}` : undefined,
    };
  }
  if (pi.status === "processing") return { status: "pending", transactionId: pi.id };
  return { status: "declined", error: pi.last_payment_error?.message ?? pi.status };
}

/** Same key → Stripe returns the first outcome (kept for 24 h) instead of charging again. */
async function stripeCharge(r: ClaimedRenewal): Promise<ChargeResult> {
  const { httpStatus, body } = await stripeCall<StripePaymentIntent>(
    "payment_intents",
    {
      amount: String(r.amount_cents),
      currency: r.currency.toLowerCase(),
      customer: r.payer.customerId ?? "",
      payment_method: r.token,
      "payment_method_types[0]": "card",
      off_session: "true",
      confirm: "true",
      description: `MARQ ${r.plan_name}`,
      "metadata[payment_id]": r.payment_id,
    },
    r.provider_order_id,
  );
  if (httpStatus >= 500 || httpStatus === 429 || httpStatus === 409) {
    return { status: "unknown", error: `stripe HTTP ${httpStatus}` };
  }
  if (body.error)
    return { status: "declined", error: body.error.message ?? body.error.type ?? "stripe error" };
  return stripeIntentResult(body);
}

async function stripeSessionResult(sessionId: string) {
  const { httpStatus, body } = await stripeCall<StripeSession>(
    `checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=payment_intent.payment_method`,
  );
  if (httpStatus !== 200) throw new Error(`stripe HTTP ${httpStatus}`);
  const result: ChargeResult =
    body.status === "complete"
      ? stripeIntentResult(body.payment_intent)
      : body.status === "expired"
        ? { status: "declined", error: "checkout expired" }
        : { status: "pending" };
  return { orderId: body.client_reference_id, result };
}

/** `Stripe-Signature: t=<unix>,v1=<hmac>[,v1=…]` over `${t}.${rawBody}`. */
export function verifyStripeSignature(
  rawBody: string,
  header: string,
  secret: string,
  nowSec = Date.now() / 1000,
) {
  const parts = header.split(",").map((p) => p.trim().split("=", 2));
  const t = parts.find(([k]) => k === "t")?.[1];
  if (!secret || !t || !(Math.abs(nowSec - Number(t)) <= 300)) return false;
  const expected = Buffer.from(
    createHmac("sha256", secret).update(`${t}.${rawBody}`, "utf8").digest("hex"),
  );
  return parts.some(([k, v]) => {
    if (k !== "v1" || !v) return false;
    const got = Buffer.from(v);
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

// ─── Common entry points ────────────────────────────────────────────────────

export async function startCheckout({
  payment,
  title,
  email,
  baseUrl,
}: CheckoutInput): Promise<CheckoutStart> {
  const back = `${baseUrl}/brand/billing?tenant=${payment.tenant_id}`;
  const callback = `${baseUrl}/api/public/billing/callback/${payment.provider}`;
  const saveCard = payment.kind === "subscription";

  if (payment.provider === "monobank") {
    const r = await createMonoInvoice({
      token: mono(),
      amountCents: payment.amount_cents,
      currency: UAH,
      orderRef: payment.provider_order_id,
      destination: title,
      webHookUrl: callback,
      redirectUrl: `${back}&payment=done`,
      saveToWalletId: saveCard ? payment.tenant_id : undefined,
    });
    if (!r.ok) throw new Error(`monobank: ${r.error}`);
    return { url: r.pageUrl, externalId: r.invoiceId };
  }

  if (payment.provider === "wayforpay") {
    const { account, secret, domain } = wfp();
    const amount = payment.amount_cents / 100;
    const form = buildWayForPayForm({
      merchantAccount: account,
      merchantDomainName: domain,
      secretKey: secret,
      orderReference: payment.provider_order_id,
      amount,
      currency: payment.currency,
      products: [{ name: title, price: amount, count: 1 }],
      clientEmail: email,
      serviceUrl: callback,
      returnUrl: `${baseUrl}/api/public/billing/return?tenant=${payment.tenant_id}`,
      transactionType: "SALE",
    });
    return { url: form.action, fields: form.fields };
  }

  const { httpStatus, body } = await stripeCall<StripeSession>(
    "checkout/sessions",
    {
      mode: "payment",
      "payment_method_types[0]": "card",
      client_reference_id: payment.provider_order_id,
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": payment.currency.toLowerCase(),
      "line_items[0][price_data][unit_amount]": String(payment.amount_cents),
      "line_items[0][price_data][product_data][name]": title,
      success_url: `${back}&payment=done`,
      cancel_url: back,
      ...(email ? { customer_email: email } : {}),
      ...(saveCard
        ? { customer_creation: "always", "payment_intent_data[setup_future_usage]": "off_session" }
        : {}),
    },
    payment.provider_order_id,
  );
  if (httpStatus !== 200 || !body.url)
    throw new Error(`stripe: ${body.error?.message ?? httpStatus}`);
  return { url: body.url, externalId: body.id };
}

/** Merchant-initiated charge of a saved card. Never throws. */
export async function chargeSavedCard(r: ClaimedRenewal, baseUrl: string): Promise<ChargeResult> {
  if (!configuredProviders().includes(r.provider)) {
    return { status: "declined", error: `${r.provider} is not configured` };
  }
  try {
    if (r.provider === "monobank") return await monoCharge(r, baseUrl);
    if (r.provider === "wayforpay") return await wayForPayCharge(r, baseUrl);
    return await stripeCharge(r);
  } catch (e) {
    return { status: "unknown", error: message(e) };
  }
}

/** Ask the provider what became of a payment. Never throws. */
export async function lookUpPayment(p: PaymentRow): Promise<ChargeResult> {
  try {
    if (p.provider === "wayforpay") {
      const { account, secret } = wfp();
      return await wayForPayCall({
        transactionType: "CHECK_STATUS",
        orderReference: p.provider_order_id,
        merchantSignature: md5Hmac(secret, `${account};${p.provider_order_id}`),
      });
    }
    if (!p.provider_transaction_id)
      return { status: "unknown", error: "no provider id was received" };
    if (p.provider === "monobank") {
      const s = await getMonoInvoiceStatus(mono(), p.provider_transaction_id);
      return s ? monoResult(s) : { status: "unknown", error: "monobank status is unavailable" };
    }
    if (p.provider_transaction_id.startsWith("cs_")) {
      return (await stripeSessionResult(p.provider_transaction_id)).result;
    }
    const { httpStatus, body } = await stripeCall<StripePaymentIntent>(
      `payment_intents/${encodeURIComponent(p.provider_transaction_id)}?expand[]=payment_method`,
    );
    return httpStatus === 200
      ? stripeIntentResult(body)
      : { status: "unknown", error: `stripe HTTP ${httpStatus}` };
  } catch (e) {
    return { status: "unknown", error: message(e) };
  }
}

/** How a webhook names a payment. Stripe refunds carry only Stripe's own id. */
export type PaymentKey = { column: "provider_order_id" | "provider_transaction_id"; value: string };
const byOrder = (value: string | null | undefined): PaymentKey | null =>
  value ? { column: "provider_order_id", value } : null;

/**
 * Read a webhook and confirm it. Returns null when it cannot be trusted, and
 * `find: null` when it is authentic but not about a payment.
 */
export async function readWebhook(
  provider: BillingProvider,
  rawBody: string,
  headers: Headers,
): Promise<{ find: PaymentKey | null; result: (payment: PaymentRow) => ChargeResult } | null> {
  if (!configuredProviders().includes(provider)) return null;

  if (provider === "monobank") {
    // The body is only a hint: the answer of the status endpoint is what counts.
    const { invoiceId } = JSON.parse(rawBody) as { invoiceId?: string };
    if (!invoiceId) return null;
    const s = await getMonoInvoiceStatus(mono(), invoiceId);
    if (!s) return null;
    return { find: byOrder(s.reference), result: () => monoResult(s) };
  }

  if (provider === "wayforpay") {
    const answer = JSON.parse(rawBody) as WayForPayAnswer;
    const { account, secret } = wfp();
    if (
      answer.merchantAccount !== account ||
      !verifyWayForPayCallback(secret, answer as WayForPayCallback)
    )
      return null;
    return {
      find: byOrder(answer.orderReference),
      result: (p) => wayForPayResult(answer, p.metadata?.ip),
    };
  }

  if (
    !verifyStripeSignature(
      rawBody,
      headers.get("stripe-signature") ?? "",
      env("STRIPE_WEBHOOK_SECRET"),
    )
  )
    return null;
  const event = JSON.parse(rawBody) as {
    type?: string;
    data?: { object?: { id?: string; payment_intent?: string | null; refunded?: boolean } };
  };
  const object = event.data?.object;
  if (event.type === "charge.refunded" && object?.payment_intent) {
    const full = object.refunded === true;
    return {
      find: { column: "provider_transaction_id", value: object.payment_intent },
      result: () => ({ status: "refunded", full }),
    };
  }
  if (!event.type?.startsWith("checkout.session.") || !object?.id) {
    return { find: null, result: () => ({ status: "pending" }) };
  }
  const { orderId, result } = await stripeSessionResult(object.id);
  return { find: byOrder(orderId), result: () => result };
}

export function wayForPaySecret(): string {
  return wfp().secret;
}
