import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { md5Hmac } from "@/lib/payments/wayforpay.server";
import type { MonoInvoiceStatus } from "@/lib/payments/monobank.server";
import type { PaymentRow } from "./db.server";
import {
  configuredProviders,
  monoResult,
  readWebhook,
  stripeIntentResult,
  verifyStripeSignature,
  wayForPayResult,
} from "./providers.server";

afterEach(() => vi.unstubAllEnvs());

const invoice = (over: Partial<MonoInvoiceStatus>): MonoInvoiceStatus => ({
  invoiceId: "inv1",
  status: "success",
  amount: 120_000,
  ccy: 980,
  ...over,
});
const payment = { metadata: { ip: "1.2.3.4" } } as PaymentRow;

describe("provider answers", () => {
  it("reads Monobank statuses", () => {
    expect(monoResult(invoice({ walletData: { cardToken: "tok" } }))).toMatchObject({
      status: "paid",
      amountCents: 120_000,
      currency: "UAH",
      token: "tok",
    });
    expect(monoResult(invoice({ ccy: 840 }))).toMatchObject({ currency: "840" });
    expect(monoResult(invoice({ status: "hold" })).status).toBe("pending");
    expect(monoResult(invoice({ status: "expired" })).status).toBe("declined");
    expect(monoResult(invoice({ status: "reversed", finalAmount: 0 }))).toEqual({
      status: "refunded",
      full: true,
    });
    expect(monoResult(invoice({ status: "reversed", finalAmount: 100 }))).toEqual({
      status: "refunded",
      full: false,
    });
  });

  it("reads WayForPay statuses and never guesses an unknown one", () => {
    expect(
      wayForPayResult({ transactionStatus: "Approved", amount: 1200.1, currency: "UAH" }),
    ).toMatchObject({ status: "paid", amountCents: 120_010 });
    expect(wayForPayResult({ transactionStatus: "WaitingAuthComplete" }).status).toBe("pending");
    expect(wayForPayResult({ transactionStatus: "Declined" }).status).toBe("declined");
    expect(wayForPayResult({}).status).toBe("unknown");
    expect(
      wayForPayResult({ transactionStatus: "Refunded", amount: 1200, refundAmount: 200 }),
    ).toEqual({ status: "refunded", full: false });
  });

  it("reads Stripe intents", () => {
    const intent = {
      id: "pi_1",
      status: "succeeded",
      amount_received: 8900,
      currency: "usd",
      customer: "cus_1",
      payment_method: { id: "pm_1", card: { last4: "4242" } },
    };
    expect(stripeIntentResult(intent)).toMatchObject({
      status: "paid",
      amountCents: 8900,
      currency: "USD",
      token: "pm_1",
      cardMask: "**** 4242",
    });
    expect(stripeIntentResult({ ...intent, status: "requires_action" }).status).toBe("declined");
  });
});

describe("webhooks", () => {
  const stripeEnv = () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec");
  };
  const sign = (body: string, secret: string, t: number) =>
    `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
  const now = Math.floor(Date.now() / 1000);

  it("checks the Stripe signature and its age", () => {
    expect(verifyStripeSignature("{}", sign("{}", "whsec", now), "whsec")).toBe(true);
    expect(verifyStripeSignature("{ }", sign("{}", "whsec", now), "whsec")).toBe(false);
    expect(verifyStripeSignature("{}", sign("{}", "other", now), "whsec")).toBe(false);
    expect(verifyStripeSignature("{}", sign("{}", "whsec", now - 301), "whsec")).toBe(false);
    expect(verifyStripeSignature("{}", sign("{}", "", now), "")).toBe(false);
    expect(verifyStripeSignature("{}", "", "whsec")).toBe(false);
  });

  it("finds the payment of a Stripe refund and tells a partial one apart", async () => {
    stripeEnv();
    for (const refunded of [true, false]) {
      const body = JSON.stringify({
        type: "charge.refunded",
        data: { object: { id: "ch_1", payment_intent: "pi_1", refunded } },
      });
      const headers = new Headers({ "stripe-signature": sign(body, "whsec", now) });
      const hook = await readWebhook("stripe", body, headers);
      expect(hook?.find).toEqual({ column: "provider_transaction_id", value: "pi_1" });
      expect(hook?.result(payment)).toEqual({ status: "refunded", full: refunded });
    }
  });

  it("accepts a WayForPay message only with MARQ's own signature", async () => {
    vi.stubEnv("BILLING_WAYFORPAY_ACCOUNT", "marq");
    vi.stubEnv("BILLING_WAYFORPAY_SECRET", "secret");
    vi.stubEnv("BILLING_WAYFORPAY_DOMAIN", "marq.test");
    const answer = {
      merchantAccount: "marq",
      orderReference: "o1",
      amount: 1200,
      currency: "UAH",
      authCode: "1",
      cardPan: "44****1111",
      transactionStatus: "Approved",
      reasonCode: 1100,
      recToken: "rec",
    };
    const body = (secret: string, over = {}) =>
      JSON.stringify({
        ...answer,
        merchantSignature: md5Hmac(secret, "marq;o1;1200;UAH;1;44****1111;Approved;1100"),
        ...over,
      });
    const hook = await readWebhook("wayforpay", body("secret"), new Headers());
    expect(hook?.find).toEqual({ column: "provider_order_id", value: "o1" });
    expect(hook?.result(payment)).toMatchObject({
      status: "paid",
      token: "rec",
      payer: { ip: "1.2.3.4" },
    });
    expect(await readWebhook("wayforpay", body("shop-key"), new Headers())).toBeNull();
    expect(await readWebhook("wayforpay", body("secret", { amount: 1 }), new Headers())).toBeNull();
    expect(
      await readWebhook("wayforpay", body("secret", { merchantAccount: "shop" }), new Headers()),
    ).toBeNull();
  });

  it("offers only providers whose keys are complete", async () => {
    for (const k of ["BILLING_MONOBANK_TOKEN", "BILLING_WAYFORPAY_ACCOUNT", "STRIPE_SECRET_KEY"])
      vi.stubEnv(k, "");
    expect(configuredProviders()).toEqual([]);
    expect(await readWebhook("monobank", "{}", new Headers())).toBeNull();
    vi.stubEnv("STRIPE_SECRET_KEY", "sk");
    expect(configuredProviders()).toEqual([]);
  });
});
