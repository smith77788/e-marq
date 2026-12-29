# MARQ (e-marq)

Read [AGENTS.md](AGENTS.md) first: all work happens on `main`, shared with Lovable. Fetch and merge before starting, push after finishing, never rebase or force-push.

MARQ is a multi-tenant growth platform for online stores. Agents propose, a person approves, the system executes, and every action can be traced and, where possible, undone.

## Non-negotiable rules

1. **No mock data or stubs in business logic.** When data is missing, return an explicit `insufficient_data` state. Never invent a number.
2. **No external action without approval.** Sending a message or changing a price needs an `agent_proposals` row with status `APPROVED`, an `audit_log` record written in the same transaction, and a `rollback_payload` when the action can be undone.
3. **TypeScript strict, no `any`, every error handled.** Validate all external input with Zod at the boundary. Files are read as a stream, never loaded whole.

## Stack and layout

TanStack Start (React 19, Vite, Nitro) on Workers, Supabase (PostgreSQL, Auth, RLS, pg_cron), Tailwind 4, shadcn/Radix, TanStack Query, Vitest.

| Path | What lives there |
| --- | --- |
| `src/routes/_authenticated/brand.*`, `admin.*` | Owner cabinet, platform admin |
| `src/routes/s.$slug.*` | Public storefronts |
| `src/routes/api/*` | User-facing server routes (user JWT) |
| `src/routes/hooks/*` | Cron and agent routes (`authorizeAgentRequest`) |
| `src/lib/ingestion/` | CSV import: streaming parser, mapping, validation, server write |
| `src/lib/analytics/` | Pure RFM and product analysis, compact LLM context |
| `src/lib/market/` | Anonymous niche benchmarks: store profile, comparison, market facts for agent prompts |
| `src/lib/integrations/` | Store connectors, integration catalogue |
| `src/lib/ai-catalog/` | Public catalogue, `llms.txt` and MCP server for outside AI agents. Everything it returns is public: extend the field list in `model.ts` deliberately |
| `src/lib/acquisitions/` | Store valuation (DCF), term sheet drafts, autopilot labels |
| `src/lib/acos/` | Older agent runtime. Many `*System.ts` modules have no callers: check before reusing one |
| `supabase/migrations/`, `supabase/tests/` | Schema, and SQL tests run on a clean database |

## Data model

A **workspace is a `tenants` row**. The key is `tenant_id` in every table; do not introduce `workspace_id` columns. One user can own several workspaces through `tenant_memberships`.

| Product term | Base table (write here) | Read-only view |
| --- | --- | --- |
| Workspace | `tenants` | `workspaces` |
| Integration | `tenant_integrations` | `integrations` (no secrets) |
| Audit log | `audit_log` (append-only) | `audit_logs` |
| Customer, order, line item, product | `customers`, `orders`, `order_items`, `products` | |
| Recommendation | `agent_proposals` | |
| Referral link, who brought a store | `referral_codes`, `referral_attributions` (written by `claim_referral`) | |
| Partner, commission ledger, payouts | `partners`, `partner_commissions` (append-only), `partner_payouts` | |

- A sale is an order with status `paid` or `fulfilled`. The order date is `orders.created_at`, also for imported history.
- `source` and `external_id` identify a record in the store it came from. On `orders` and `products` they are generated from `metadata.import_source` and `metadata.external_id`, so write the metadata.
- Customer totals come only from `recompute_customer_stats(uuid[])`.
- Bulk history import sets `marq.bulk_import = 'on'` inside its transaction, which skips the live-order triggers (stock, loyalty, notifications, plan limit).
- Imported customers get `consent_marketing = false` unless the file says otherwise. Agents may only message customers who consented.
- `decision_queue` and `ai_actions` belong to the older pipeline. New agents write to `agent_proposals` only.

### Partners and referrals

- A store has one referrer for life: another store (bonus) or a partner (commission), never both.
- Commission is written by a trigger on `subscription_payments` and `topup_requests`, in the payment's own transaction, and only when the backend or a super admin writes the status. Do not complete a payment with a store user's token.
- A referral gives a partner no store data. Access is a `tenant_memberships` row that only the store owner can grant, through `set_partner_access`.
- Payouts: `requested → approved → paid`, each step by RPC with an audit row. The balance is calculated by `get_partner_balances`, never stored.

### Proposal lifecycle

```
PENDING ──review_agent_proposal (owner/admin JWT)──> APPROVED or REJECTED
APPROVED ──claim_proposal_execution──> EXECUTING ──complete_proposal_execution──> SUCCEEDED | FAILED
SUCCEEDED ──request_proposal_rollback (owner/admin JWT)──> ROLLING_BACK ──complete_proposal_rollback──> ROLLED_BACK
```

Autopilot is the one exception to manual review. After a signed deal the store's owner switches it on (`store_autopilot`), and `autopilot_approve_proposal` approves reversible proposals with `approval_mode = 'autopilot'`. Execute them the same way as after a manual approval. A store is valued only with its owner's consent (`asset_valuation_consents`), which `get_asset_facts` enforces.

A database trigger enforces this for every role, `service_role` included. Call the external API only after `claim_proposal_execution` returned the row, and always finish with `complete_*`, also on error.

## Security

- Every new table: RLS enabled, an index on `tenant_id`, `REVOKE ALL` from `anon, authenticated`, then grant only what is needed.
- `SECURITY DEFINER` functions set `search_path = public` and check membership themselves. Supabase grants EXECUTE to `anon` and `authenticated` by default, so revoke it explicitly.
- `supabaseAdmin` only in `routes/hooks/`, `routes/api/` and `*.server.ts`, always with a `tenant_id` filter and after checking the caller's access.
- Secrets never reach the client, logs or LLM prompts. Neither do customers' names, e-mails and phones: LLM context uses ids.
- LLMs do not calculate. All figures come from `src/lib/analytics`; the model only words them.
- Figures of other stores leave the database only through `refresh_market_benchmarks()`, which needs at least 5 different owners per figure. Do not read `market_store_metrics` of another tenant or lower that limit.
- AI calls are metered through `src/lib/billing/aiMeter.server.ts`; limits live in the database.
- Marketing sends go through `claimMarketingTouch` (`src/lib/guardrails`), price cuts through `check_price_change`.

## Conventions

- Money is integer minor units, suffix `_cents` / `Cents`, always next to a `currency`. Never add up different currencies.
- Database: `snake_case`, plural tables, `_id` foreign keys, `_at` timestamps in UTC. RPC arguments start with `_`.
- TypeScript: `camelCase` functions, `PascalCase` types and components. Server-only files end in `.server.ts`.
- UI text is Ukrainian first, through `useT()` where the screen already uses it.
- Never edit an applied migration; add a new one. PostgreSQL cannot change a function's return type with `CREATE OR REPLACE`: `DROP FUNCTION` first.
- After a schema change, update `src/integrations/supabase/types.ts` in the same commit.

## Checks before every push

```
npx tsc --noEmit
npm test
npm run build
psql -v ON_ERROR_STOP=1 -f supabase/tests/<file>.sql   # clean database with all migrations
```

`npm run lint` already reports about 1,500 formatting errors in older files. Keep new files clean and do not reformat unrelated ones.
