/**
 * Typed access to the billing tables and functions of migration
 * 20261229060000_billing_trial_ai_metering.sql. The generated Supabase types do not
 * know them until Lovable regenerates `types.ts`, so their shape is declared here.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

export type BillingProvider = "monobank" | "wayforpay" | "stripe";

/** Extra data a provider needs next to a saved card token. */
export type Payer = { customerId?: string; email?: string; phone?: string; ip?: string };

export type PaymentRow = {
  id: string;
  tenant_id: string;
  plan_id: string;
  kind: "subscription" | "topup";
  pack_key: string | null;
  amount_cents: number;
  currency: string;
  provider: BillingProvider;
  provider_order_id: string;
  provider_transaction_id: string | null;
  renewal_key: string | null;
  status: "pending" | "processing" | "completed" | "failed" | "refunded";
  metadata: { ip?: string } | null;
  created_at: string;
};

export type ClaimedRenewal = {
  payment_id: string;
  tenant_id: string;
  provider: BillingProvider;
  provider_order_id: string;
  amount_cents: number;
  currency: string;
  plan_name: string;
  tenant_name: string;
  token: string;
  payer: Payer;
};

type Table<Row> = { Row: Row; Insert: Partial<Row>; Update: Partial<Row>; Relationships: [] };
type Fn<Args, Returns> = { Args: Args; Returns: Returns };

export type BillingDatabase = {
  public: {
    Tables: {
      subscription_payments: Table<PaymentRow>;
      billing_payment_methods: Table<{
        tenant_id: string;
        provider: BillingProvider;
        token: string;
        payer: Payer;
      }>;
      billing_alerts: Table<{
        tenant_id: string | null;
        kind: string;
        dedup_key: string;
        details: Record<string, string | number | null>;
      }>;
    };
    Views: Record<string, never>;
    Functions: {
      ai_authorize: Fn<
        {
          _request_id: string;
          _attempt: number;
          _tenant_id: string;
          _agent: string | null;
          _tier: string;
          _background: boolean;
          _estimate_fast: number;
          _estimate_flagship: number;
        },
        { allowed: boolean; tier?: "fast" | "flagship"; reason?: string }
      >;
      ai_record: Fn<
        {
          _request_id: string;
          _attempt: number;
          _tenant_id: string;
          _task: string;
          _agent: string | null;
          _tier: string;
          _provider: string;
          _model: string;
          _input_tokens: number;
          _cached_input_tokens: number;
          _output_tokens: number;
          _cost_micro_usd: number;
          _estimated: boolean;
          _latency_ms: number;
          _status: string;
        },
        undefined
      >;
      ai_release: Fn<{ _request_id: string }, undefined>;
      billing_create_payment: Fn<
        { _tenant_id: string; _kind: string; _item_key: string; _provider: string },
        PaymentRow
      >;
      billing_complete_payment: Fn<
        {
          _payment_id: string;
          _amount_cents: number;
          _currency: string;
          _transaction_id: string | null;
          _token: string | null;
          _payer: Payer | null;
          _card_mask: string | null;
        },
        "completed" | "already_completed" | "amount_mismatch"
      >;
      billing_fail_payment: Fn<{ _payment_id: string; _error: string }, undefined>;
      billing_refund_payment: Fn<{ _payment_id: string; _reason: string }, undefined>;
      billing_claim_renewals: Fn<{ _limit: number }, ClaimedRenewal[]>;
      billing_issue_documents: Fn<Record<string, never>, number>;
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
};

export const billingDb = supabaseAdmin as unknown as SupabaseClient<BillingDatabase>;
