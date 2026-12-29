/**
 * ШІ-черговий: перевіряє інтеграції, веде інциденти, сповіщає власника.
 *
 * Перевірка лише читає дані з зовнішніх систем. Змінює щось тільки власник,
 * натиснувши кнопку (див. heal.server.ts).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Database, Json } from "@/integrations/supabase/types";
import { allSettledWithConcurrency } from "@/lib/acos/fanout";
import { FANOUT_TENANT_STATUSES } from "@/lib/acos/fanoutTenants";
import {
  isConnectorSupported,
  runConnectorPull,
  verifyDnTradeKey,
} from "@/lib/integrations/connectors";
import type { EntityKind } from "@/lib/integrations/parser";
import { classifyConnectorError, type ProblemCode, type WebhookCode } from "./errors";
import {
  evaluate,
  familyOf,
  type Family,
  type JobFact,
  type Probe,
  type Problem,
} from "./evaluate";
import { getPlaybook, providerName } from "./playbook";

export const DETECTOR = "integration_health";
export const NOTIFICATION_KIND = "integration_health";
const OPEN_STATUSES = ["open", "fixing", "monitoring"];
const BATCH_SIZE = 80;
const CONCURRENCY = 10;
/** Трохи менше години, щоб кожна інтеграція перевірялась у «свою» годину. */
const DUE_AFTER_MS = 55 * 60_000;
const LOOKBACK_MS = 7 * 24 * 3600_000;
const WEBHOOK_LOOKBACK_MS = 24 * 3600_000;
const REMIND_AFTER_MS = 72 * 3600_000;
/** Якщо та сама проблема то зникає, то вертається, не пишемо частіше. */
const FLAP_QUIET_MS = 6 * 3600_000;
const DISMISSED_FOR_MS = 7 * 24 * 3600_000;

export type IntegrationRow = Pick<
  Database["public"]["Tables"]["tenant_integrations"]["Row"],
  "id" | "tenant_id" | "provider" | "credentials_encrypted" | "config"
>;
export const INTEGRATION_COLUMNS = "id, tenant_id, provider, credentials_encrypted, config";

export type IncidentScope = {
  integration_id: string;
  provider: string;
  code: ProblemCode;
  message: string;
  entities: string[];
  job_ids: string[];
};

type OpenIncident = { id: string; fingerprint: string; occurrences: number; scope_json: Json };

/** Кидає, щоб збій БД не виглядав як «усе здорове». */
function must<T>(res: { data: T; error: { message: string } | null }, what: string): T {
  if (res.error) throw new Error(`${what}: ${res.error.message}`);
  return res.data;
}

export function configOf(integ: IntegrationRow): Record<string, unknown> {
  const c = integ.config;
  return c && typeof c === "object" && !Array.isArray(c) ? (c as Record<string, unknown>) : {};
}

export function defaultEntity(integ: IntegrationRow): EntityKind {
  const saved = configOf(integ).default_entity_kind;
  if (saved === "products" || saved === "customers" || saved === "orders") return saved;
  // API SalesDrive не віддає списку клієнтів.
  if (integ.provider === "salesdrive") return "orders";
  // Stripe і Bitrix24 не мають товарів.
  return integ.provider === "stripe" || integ.provider === "bitrix24" ? "customers" : "products";
}

/** Справжній запит до API провайдера: один рядок, без запису в БД. */
export async function probeIntegration(integ: IntegrationRow): Promise<Probe> {
  if (!isConnectorSupported(integ.provider)) return { state: "skipped" };
  try {
    if (integ.provider === "dntrade" && integ.credentials_encrypted) {
      const res = await verifyDnTradeKey(integ.credentials_encrypted);
      if (!res.ok) throw new Error(res.error ?? "DN Trade: перевірка не вдалася");
    } else {
      await runConnectorPull({
        provider: integ.provider,
        entityKind: defaultEntity(integ),
        credentials: integ.credentials_encrypted,
        config: configOf(integ),
        limit: 1,
      });
    }
    return { state: "ok" };
  } catch (err) {
    return { state: "failed", error: classifyConnectorError(err, [integ.credentials_encrypted]) };
  }
}

export type CheckResult = {
  problems: ProblemCode[];
  opened: number;
  resolved: number;
  notified: number;
};

export async function checkIntegration(integ: IntegrationRow): Promise<CheckResult> {
  const now = Date.now();
  const [progressAt, prevRes, jobsRes, statsRes, incidentsRes] = await Promise.all([
    loadSyncProgress(integ.id),
    supabaseAdmin
      .from("integration_health")
      .select("consecutive_failures, last_ok_at")
      .eq("integration_id", integ.id)
      .maybeSingle(),
    supabaseAdmin
      .from("import_jobs")
      .select(
        "id, entity_kind, source_kind, status, rows_imported, rows_failed, error_summary, created_at, finished_at",
      )
      .eq("integration_id", integ.id)
      .gte("created_at", new Date(now - LOOKBACK_MS).toISOString())
      .order("created_at", { ascending: false })
      .limit(200),
    supabaseAdmin
      .from("integration_error_stats")
      .select("code, count, last_seen_at, last_message")
      .eq("integration_id", integ.id)
      .gte("last_seen_at", new Date(now - WEBHOOK_LOOKBACK_MS).toISOString()),
    supabaseAdmin
      .from("self_heal_incidents")
      .select("id, fingerprint, occurrences, scope_json, status, resolved_at, last_seen_at")
      .eq("detector", DETECTOR)
      .eq("tenant_id", integ.tenant_id)
      .like("fingerprint", `${fingerprintPrefix(integ.id)}%`)
      .order("last_seen_at", { ascending: false })
      .limit(100),
  ]);
  const prev = must(prevRes, "integration_health");
  const jobs = must(jobsRes, "import_jobs") ?? [];
  const stats = must(statsRes, "integration_error_stats") ?? [];
  const incidents = must(incidentsRes, "self_heal_incidents") ?? [];

  const probe = await probeIntegration(integ);
  const failures = probe.state === "failed" ? (prev?.consecutive_failures ?? 0) + 1 : 0;

  const fixedAt: Partial<Record<ProblemCode, string>> = {};
  for (const inc of incidents) {
    const code = inc.fingerprint.slice(fingerprintPrefix(integ.id).length) as ProblemCode;
    if (inc.resolved_at && (fixedAt[code] ?? "") < inc.resolved_at) fixedAt[code] = inc.resolved_at;
  }

  const dismissed = new Set(
    incidents
      .filter(
        (i) => i.status === "dismissed" && now - Date.parse(i.last_seen_at) < DISMISSED_FOR_MS,
      )
      .map((i) => i.fingerprint),
  );
  const { problems: found, settled } = evaluate({
    probe,
    consecutiveFailures: failures,
    jobs: jobs as JobFact[],
    progressAt,
    webhookErrors: stats.map((s) => ({
      code: s.code as WebhookCode,
      count: s.count,
      last_seen_at: s.last_seen_at,
      message: s.last_message,
    })),
    fixedAt,
    now,
  });
  const problems = found.filter((p) => !dismissed.has(fingerprint(integ.id, p.code)));

  const checkedAt = new Date(now).toISOString();
  must(
    await supabaseAdmin.from("integration_health").upsert(
      {
        integration_id: integ.id,
        tenant_id: integ.tenant_id,
        status: probe.state === "failed" ? "failing" : problems.length ? "degraded" : "healthy",
        code: probe.state === "failed" ? probe.error.code : (problems[0]?.code ?? null),
        http_status: probe.state === "failed" ? probe.error.httpStatus : null,
        message: probe.state === "failed" ? probe.error.message : (problems[0]?.message ?? null),
        consecutive_failures: failures,
        checked_at: checkedAt,
        last_ok_at: probe.state === "failed" ? (prev?.last_ok_at ?? null) : checkedAt,
      },
      { onConflict: "integration_id" },
    ),
    "integration_health upsert",
  );

  const open = incidents.filter((i) => OPEN_STATUSES.includes(i.status));
  const result: CheckResult = {
    problems: problems.map((p) => p.code),
    opened: 0,
    resolved: 0,
    notified: 0,
  };

  for (const problem of problems) {
    const { id, created } = await saveIncident(integ, problem, open);
    if (created) result.opened++;
    if (await notifyOwner(integ, id, problem, created, now)) result.notified++;
  }

  const active = new Set(problems.map((p) => fingerprint(integ.id, p.code)));
  const gone = open.filter(
    (i) => !active.has(i.fingerprint) && settled.includes(familyFromFingerprint(integ.id, i)),
  );
  if (gone.length > 0) {
    await resolveIncidents(gone.map((i) => i.id));
    result.resolved = gone.length;
    if (problems.length === 0) await notifyRecovered(integ);
  }
  return result;
}

const ProgressSchema = z.array(z.object({ entity: z.string(), updated_at: z.string() }));
/** Коди «такої таблиці немає» від PostgREST і PostgreSQL. */
const NO_TABLE = new Set(["PGRST205", "42P01"]);

/**
 * Таблиця приходить з міграцією конекторів, тому тут без згенерованих типів.
 * Поки її немає, імпорти не мають проміжного прогресу.
 */
async function loadSyncProgress(integrationId: string): Promise<Record<string, string>> {
  const { data, error } = await (supabaseAdmin as unknown as SupabaseClient)
    .from("integration_sync_state")
    .select("entity, updated_at")
    .eq("integration_id", integrationId);
  if (error) {
    if (NO_TABLE.has(error.code)) return {};
    throw new Error(`integration_sync_state: ${error.message}`);
  }
  return Object.fromEntries(ProgressSchema.parse(data).map((r) => [r.entity, r.updated_at]));
}

function fingerprintPrefix(integrationId: string): string {
  return `integration:${integrationId}:`;
}
export function fingerprint(integrationId: string, code: ProblemCode): string {
  return fingerprintPrefix(integrationId) + code;
}
function familyFromFingerprint(integrationId: string, i: { fingerprint: string }): Family {
  return familyOf(i.fingerprint.slice(fingerprintPrefix(integrationId).length) as ProblemCode);
}

async function saveIncident(
  integ: IntegrationRow,
  problem: Problem,
  open: OpenIncident[],
): Promise<{ id: string; created: boolean }> {
  const book = getPlaybook(integ.provider, problem.code);
  const scope: IncidentScope = {
    integration_id: integ.id,
    provider: integ.provider,
    code: problem.code,
    message: problem.message,
    entities: problem.entities,
    job_ids: problem.jobIds,
  };
  const fp = fingerprint(integ.id, problem.code);
  const fields = {
    title: book.title,
    severity: book.severity,
    root_cause: problem.message,
    scope_json: scope as unknown as Json,
    last_seen_at: new Date().toISOString(),
  };

  const existing = open.find((i) => i.fingerprint === fp);
  if (existing) {
    must(
      await supabaseAdmin
        .from("self_heal_incidents")
        .update({ ...fields, occurrences: existing.occurrences + 1 })
        .eq("id", existing.id),
      "incident update",
    );
    return { id: existing.id, created: false };
  }
  const inserted = must(
    await supabaseAdmin
      .from("self_heal_incidents")
      .insert({
        ...fields,
        detector: DETECTOR,
        tenant_id: integ.tenant_id,
        fingerprint: fp,
        regression_risk: "low",
        inc_code: "", // заповнює тригер
      })
      .select("id")
      .single(),
    "incident insert",
  );
  if (!inserted) throw new Error("incident insert: порожня відповідь");
  return { id: inserted.id, created: true };
}

export async function resolveIncidents(ids: string[]): Promise<void> {
  must(
    await supabaseAdmin
      .from("self_heal_incidents")
      .update({ status: "fixed", resolved_at: new Date().toISOString() })
      .in("id", ids),
    "incident resolve",
  );
  // Проблеми вже немає, тож сповіщення про неї не повинні висіти непрочитаними.
  must(
    await supabaseAdmin
      .from("owner_notifications")
      .update({ is_read: true })
      .eq("kind", NOTIFICATION_KIND)
      .in("metadata->>incident_id", ids),
    "notification resolve",
  );
}

function fixLink(tenantId: string, incidentId: string): string {
  return `/brand/integrations?tenant=${tenantId}&fix=${incidentId}`;
}

/** Одразу при появі, далі нагадування раз на 72 години, поки не полагоджено. */
async function notifyOwner(
  integ: IntegrationRow,
  incidentId: string,
  problem: Problem,
  created: boolean,
  now: number,
): Promise<boolean> {
  const quietMs = created ? FLAP_QUIET_MS : REMIND_AFTER_MS;
  const recent = must(
    await supabaseAdmin
      .from("owner_notifications")
      .select("id")
      .eq("tenant_id", integ.tenant_id)
      .eq("kind", NOTIFICATION_KIND)
      .eq("metadata->>integration_id", integ.id)
      .eq("metadata->>code", problem.code)
      .gte("created_at", new Date(now - quietMs).toISOString())
      .limit(1),
    "notification lookup",
  );
  if (recent && recent.length > 0) return false;
  const book = getPlaybook(integ.provider, problem.code);
  must(
    await supabaseAdmin.from("owner_notifications").insert({
      tenant_id: integ.tenant_id,
      kind: NOTIFICATION_KIND,
      severity: "high", // high дублюється власнику в Telegram, якщо той підключений
      channel: "in_app",
      title: book.title,
      body: book.body,
      link: fixLink(integ.tenant_id, incidentId),
      metadata: {
        incident_id: incidentId,
        integration_id: integ.id,
        provider: integ.provider,
        code: problem.code,
        steps: book.steps,
      },
    }),
    "notification insert",
  );
  return true;
}

async function notifyRecovered(integ: IntegrationRow): Promise<void> {
  must(
    await supabaseAdmin.from("owner_notifications").insert({
      tenant_id: integ.tenant_id,
      kind: "integration_recovered",
      severity: "info",
      channel: "in_app",
      title: `${providerName(integ.provider)} знову працює`,
      body: "Перевірка пройшла успішно, дані знову надходять.",
      link: `/brand/integrations?tenant=${integ.tenant_id}`,
      metadata: { integration_id: integ.id, provider: integ.provider },
    }),
    "recovery notification",
  );
}

export type CycleSummary = {
  due: number;
  checked: number;
  opened: number;
  resolved: number;
  notified: number;
  closed_orphans: number;
  errors: Array<{ integration_id: string; error: string }>;
};

/**
 * Одна порція. Cron викликає її кожні 10 хвилин, а `list_due_integrations`
 * віддає лише ті, які не перевірялись майже годину, найдавніші першими.
 */
export async function runIntegrationHealthCycle(): Promise<CycleSummary> {
  const due = (must(
    await supabaseAdmin.rpc("list_due_integrations", {
      _checked_before: new Date(Date.now() - DUE_AFTER_MS).toISOString(),
      _tenant_statuses: [...FANOUT_TENANT_STATUSES],
      _limit: BATCH_SIZE,
    }),
    "list_due_integrations",
  ) ?? []) as IntegrationRow[];

  const summary: CycleSummary = {
    due: due.length,
    checked: 0,
    opened: 0,
    resolved: 0,
    notified: 0,
    closed_orphans: 0,
    errors: [],
  };
  const results = await allSettledWithConcurrency(due, CONCURRENCY, checkIntegration);
  results.forEach((r, i) => {
    if (r.status === "fulfilled") {
      summary.checked++;
      summary.opened += r.value.opened;
      summary.resolved += r.value.resolved;
      summary.notified += r.value.notified;
    } else {
      const error = r.reason instanceof Error ? r.reason.message : String(r.reason);
      summary.errors.push({ integration_id: due[i].id, error });
    }
  });
  summary.closed_orphans = await closeOrphans();
  return summary;
}

/** Інтеграцію вимкнули або видалили — її інциденти більше не актуальні. */
async function closeOrphans(): Promise<number> {
  const open =
    must(
      await supabaseAdmin
        .from("self_heal_incidents")
        .select("id, scope_json")
        .eq("detector", DETECTOR)
        .in("status", OPEN_STATUSES)
        .order("last_seen_at", { ascending: true })
        .limit(100),
      "open incidents",
    ) ?? [];
  if (open.length === 0) return 0;
  const idOf = (i: { scope_json: Json }) =>
    (i.scope_json as unknown as IncidentScope).integration_id;
  const active =
    must(
      await supabaseAdmin
        .from("tenant_integrations")
        .select("id")
        .eq("is_active", true)
        .in("id", [...new Set(open.map(idOf))]),
      "active integrations",
    ) ?? [];
  const alive = new Set(active.map((a) => a.id));
  const orphans = open.filter((i) => !alive.has(idOf(i))).map((i) => i.id);
  if (orphans.length > 0) await resolveIncidents(orphans);
  return orphans.length;
}
