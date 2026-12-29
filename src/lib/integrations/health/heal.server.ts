/**
 * Дія кнопки «Полагодити в 1 клік».
 *
 * 1. Перевіряє звʼязок наживо. Якщо ключ не діє — повертає `needs_input`.
 * 2. Закриває завислі імпорти і запускає імпорт заново від імені власника.
 * 3. Пише дію в self_heal_actions та audit_log.
 *
 * Усе це лише читає дані магазину: нічого не змінює на боці Shopify чи CRM.
 */
import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Json } from "@/integrations/supabase/types";
import type { EntityKind } from "@/lib/integrations/parser";
import {
  DETECTOR,
  INTEGRATION_COLUMNS,
  defaultEntity,
  probeIntegration,
  resolveIncidents,
  type IncidentScope,
  type IntegrationRow,
} from "./monitor.server";
import { getPlaybook } from "./playbook";
import { getIntegration } from "@/lib/integrations/catalog";

const SYNC_TIMEOUT_MS = 90_000;
const SyncReplySchema = z.object({
  error: z.string().optional(),
  code: z.string().optional(),
  done: z.boolean().optional(),
  imported: z.number().optional(),
  updated: z.number().optional(),
  failed: z.number().optional(),
});
const ENTITIES = ["products", "customers", "orders"] as const;

export type HealResult = {
  outcome: "fixed" | "needs_input" | "still_failing";
  message: string;
  provider: string;
  steps: string[];
};

export class HealError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "HealError";
  }
}

export async function healIncident(input: {
  tenantId: string;
  incidentId: string;
  userId: string;
  userToken: string;
  origin: string;
}): Promise<HealResult> {
  const { data: incident, error } = await supabaseAdmin
    .from("self_heal_incidents")
    .select("id, status, scope_json")
    .eq("id", input.incidentId)
    .eq("tenant_id", input.tenantId)
    .eq("detector", DETECTOR)
    .maybeSingle();
  if (error) throw new HealError(error.message, 500);
  if (!incident) throw new HealError("Проблему не знайдено.", 404);

  const scope = incident.scope_json as unknown as IncidentScope;
  const book = getPlaybook(scope.provider, scope.code);
  const reply = (outcome: HealResult["outcome"], message: string): HealResult => ({
    outcome,
    message,
    provider: scope.provider,
    steps: book.steps,
  });
  if (incident.status === "fixed") return reply("fixed", "Цю проблему вже вирішено.");

  const { data: integ, error: integErr } = await supabaseAdmin
    .from("tenant_integrations")
    .select(INTEGRATION_COLUMNS)
    .eq("id", scope.integration_id)
    .eq("tenant_id", input.tenantId)
    .eq("is_active", true)
    .maybeSingle();
  if (integErr) throw new HealError(integErr.message, 500);
  if (!integ) throw new HealError("Інтеграцію вимкнено або видалено.", 409);

  const probe = await probeIntegration(integ);
  if (probe.state === "failed") {
    const now = getPlaybook(scope.provider, probe.error.code);
    await logAction(input, incident.id, scope, false, probe.error.message);
    return {
      outcome: now.fixMode === "reconnect" ? "needs_input" : "still_failing",
      message: now.body,
      provider: scope.provider,
      steps: now.steps,
    };
  }
  if (probe.state === "skipped") {
    // Лише вебхук: підтягнути дані нізвідки, допомогти може тільки інструкція.
    return reply("needs_input", book.body);
  }

  if (scope.code === "sync_stuck" && scope.job_ids.length > 0) {
    const { error: jobErr } = await supabaseAdmin
      .from("import_jobs")
      .update({
        status: "failed",
        finished_at: new Date().toISOString(),
        error_summary: [{ row: 0, message: "Імпорт завис, запущено новий" }],
      })
      .eq("tenant_id", input.tenantId)
      .in("id", scope.job_ids)
      .in("status", ["queued", "running"]);
    if (jobErr) throw new HealError(jobErr.message, 500);
  }

  const { failure, inBackground } = await runSync(input, integ, scope.entities);
  await logAction(
    input,
    incident.id,
    scope,
    failure === null,
    failure ?? (inBackground ? "Імпорт запущено" : "Імпорт виконано"),
  );
  if (failure !== null)
    return reply("still_failing", `Звʼязок є, але імпорт не вдався: ${failure}`);

  await resolveIncidents([incident.id]);
  return reply(
    "fixed",
    inBackground ? "Звʼязок працює, імпорт триває у фоні." : "Звʼязок працює, дані оновлено.",
  );
}

/** Поки звʼязку не було, застаріли всі типи даних, тому оновлюємо все, що джерело вміє. */
function entitiesToSync(integ: IntegrationRow, broken: string[]): EntityKind[] {
  const known = ENTITIES.filter((e) => broken.includes(e));
  if (known.length > 0) return known;
  if (integ.provider === "dntrade") return [...ENTITIES];
  const def = getIntegration(integ.provider);
  // Таблиця чи довільний REST віддають один тип даних, обраний при підключенні.
  if (!def || def.method !== "apiKey") return [defaultEntity(integ)];
  // Stripe-транзакції імпортуються як замовлення.
  return ENTITIES.filter(
    (e) => def.imports.includes(e) || (e === "orders" && def.imports.includes("transactions")),
  );
}

type SyncOutcome = {
  /** null, якщо помилки немає. */
  failure: string | null;
  /** Імпорт великий або вже виконується: його завершить фоновий процес. */
  inBackground: boolean;
};

/** Відповідь маршруту синхронізації → що сказати власнику. */
export function readSyncReply(status: number, json: unknown): SyncOutcome {
  const body = SyncReplySchema.catch({}).parse(json);
  if (status === 409 && body.code === "busy") return { failure: null, inBackground: true };
  if (status < 200 || status >= 300) {
    return { failure: body.error ?? `помилка ${status}`, inBackground: false };
  }
  const saved = (body.imported ?? 0) + (body.updated ?? 0);
  if ((body.failed ?? 0) > 0 && saved === 0) {
    return { failure: `${body.failed} рядків з помилками`, inBackground: false };
  }
  return { failure: null, inBackground: body.done === false };
}

async function runSync(
  input: { tenantId: string; userToken: string; origin: string },
  integ: IntegrationRow,
  entities: string[],
): Promise<SyncOutcome> {
  const dntrade = integ.provider === "dntrade";
  const kinds = entitiesToSync(integ, entities);
  const requests = dntrade
    ? [{ path: "/hooks/integrations/dntrade-sync", body: { tenant_id: input.tenantId, kinds } }]
    : kinds.map((entityKind) => ({
        path: `/api/integrations/sync/${encodeURIComponent(integ.provider)}`,
        body: { tenantId: input.tenantId, entityKind },
      }));

  let inBackground = false;
  for (const req of requests) {
    try {
      const res = await fetch(input.origin + req.path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${input.userToken}`,
        },
        body: JSON.stringify(req.body),
        signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
      });
      const outcome = readSyncReply(res.status, await res.json().catch(() => null));
      if (outcome.failure !== null) return outcome;
      inBackground ||= outcome.inBackground;
    } catch (err) {
      const failure =
        err instanceof Error && err.name === "TimeoutError"
          ? "магазин відповідає надто довго"
          : "не вдалося запустити імпорт";
      return { failure, inBackground: false };
    }
  }
  return { failure: null, inBackground };
}

async function logAction(
  input: { tenantId: string; userId: string },
  incidentId: string,
  scope: IncidentScope,
  ok: boolean,
  result: string,
): Promise<void> {
  const payload = { ...scope } as unknown as Json;
  const [action, audit] = await Promise.all([
    supabaseAdmin.from("self_heal_actions").insert({
      incident_id: incidentId,
      kind: "retry_integration_sync",
      decision: "apply",
      payload_json: payload,
      reversible: false,
      status: ok ? "applied" : "failed",
      applied_at: new Date().toISOString(),
      applied_by: input.userId,
      result_text: result,
    }),
    supabaseAdmin.from("audit_log").insert({
      actor_user_id: input.userId,
      tenant_id: input.tenantId,
      entity_type: "integration_incident",
      entity_id: incidentId,
      action: ok ? "heal_succeeded" : "heal_failed",
      after: { ...scope, result } as unknown as Json,
    }),
  ]);
  const failed = action.error ?? audit.error;
  if (failed) throw new HealError(`Не вдалося записати дію в журнал: ${failed.message}`, 500);
}
