/**
 * Чисте правило: факти про інтеграцію → список проблем.
 * Жодних запитів до БД чи мережі, тому все покрито юніт-тестами.
 */
import { TRANSIENT_CODES, redactSecrets } from "./errors";
import type { ClassifiedError, ProblemCode, WebhookCode } from "./errors";

export const TRANSIENT_FAILURES_BEFORE_ALERT = 3;
export const STUCK_AFTER_MS = 60 * 60_000;
export const MIN_BAD_SIGNATURES = 3;

export type Family = "connection" | "webhook" | "sync";

export function familyOf(code: ProblemCode): Family {
  if (code === "webhook_signature" || code === "webhook_format") return "webhook";
  if (code === "sync_failed" || code === "sync_stuck") return "sync";
  return "connection";
}

/** `skipped` — провайдер лише надсилає вебхуки, API для перевірки немає. */
export type Probe =
  | { state: "ok" }
  | { state: "skipped" }
  | { state: "failed"; error: ClassifiedError };

export type JobFact = {
  id: string;
  entity_kind: string;
  source_kind: string;
  status: string;
  rows_imported: number;
  rows_failed: number;
  error_summary: unknown;
  created_at: string;
  finished_at: string | null;
};

export type WebhookErrorFact = {
  code: WebhookCode;
  count: number;
  last_seen_at: string;
  message: string;
};

export type Problem = {
  code: ProblemCode;
  message: string;
  entities: string[];
  jobIds: string[];
};

export type EvaluateInput = {
  probe: Probe;
  /** Скільки перевірок поспіль провалено, разом з поточною. */
  consecutiveFailures: number;
  jobs: JobFact[];
  /** Коли великий імпорт востаннє зберіг сторінку, за типом даних. */
  progressAt: Record<string, string>;
  webhookErrors: WebhookErrorFact[];
  /** Коли власник востаннє полагодив цю проблему: старіші помилки не рахуємо. */
  fixedAt: Partial<Record<ProblemCode, string>>;
  now: number;
};

export type Evaluation = {
  problems: Problem[];
  /** Групи, про які тепер точно відомо, що інших проблем у них немає. */
  settled: Family[];
};

function ms(iso: string | null | undefined): number {
  return iso ? new Date(iso).getTime() : 0;
}

function firstError(summary: unknown): string {
  if (!Array.isArray(summary)) return "";
  const first = summary[0] as { message?: unknown } | undefined;
  return typeof first?.message === "string" ? redactSecrets(first.message) : "";
}

export function evaluate(input: EvaluateInput): Evaluation {
  const { probe, jobs, webhookErrors, fixedAt, now } = input;
  const problems: Problem[] = [];
  const settled: Family[] = ["webhook"];

  if (probe.state === "failed") {
    const { code, message } = probe.error;
    const transient = TRANSIENT_CODES.has(code);
    if (!transient || input.consecutiveFailures >= TRANSIENT_FAILURES_BEFORE_ALERT) {
      problems.push({ code, message, entities: [], jobIds: [] });
      settled.push("connection");
    }
  } else {
    settled.push("connection", "sync");
    problems.push(...syncProblems(jobs, input.progressAt, fixedAt, now));
  }

  const lastGoodWebhook = Math.max(
    0,
    ...jobs
      .filter((j) => j.source_kind === "webhook" && j.status === "completed")
      .map((j) => ms(j.finished_at)),
  );
  for (const code of ["webhook_signature", "webhook_format"] as const) {
    const since = Math.max(lastGoodWebhook, ms(fixedAt[code]));
    const fresh = webhookErrors.filter((e) => e.code === code && ms(e.last_seen_at) > since);
    const count = fresh.reduce((sum, e) => sum + e.count, 0);
    // Підпис може підробити будь-хто, хто знає URL, тож одиничні спроби ігноруємо.
    if (count < (code === "webhook_signature" ? MIN_BAD_SIGNATURES : 1)) continue;
    const latest = fresh.reduce((a, b) => (ms(a.last_seen_at) >= ms(b.last_seen_at) ? a : b));
    problems.push({ code, message: latest.message, entities: [], jobIds: [] });
  }

  return { problems, settled };
}

function syncProblems(
  jobs: JobFact[],
  progressAt: EvaluateInput["progressAt"],
  fixedAt: EvaluateInput["fixedAt"],
  now: number,
): Problem[] {
  const latest = new Map<string, JobFact>();
  for (const job of jobs) {
    if (job.source_kind === "webhook") continue;
    const current = latest.get(job.entity_kind);
    if (!current || ms(job.created_at) > ms(current.created_at)) latest.set(job.entity_kind, job);
  }

  const failed: JobFact[] = [];
  const stuck: JobFact[] = [];
  for (const job of latest.values()) {
    const unfinished = job.status === "queued" || job.status === "running";
    const aliveAt = Math.max(ms(job.created_at), ms(progressAt[job.entity_kind]));
    if (unfinished && now - aliveAt > STUCK_AFTER_MS) stuck.push(job);
    const nothingSaved =
      job.status === "completed_with_errors" && job.rows_imported === 0 && job.rows_failed > 0;
    const at = ms(job.finished_at ?? job.created_at);
    if ((job.status === "failed" || nothingSaved) && at > ms(fixedAt.sync_failed)) failed.push(job);
  }

  const toProblem = (code: ProblemCode, list: JobFact[], fallback: string): Problem => ({
    code,
    message: firstError(list[0].error_summary) || fallback,
    entities: list.map((j) => j.entity_kind),
    jobIds: list.map((j) => j.id),
  });
  return [
    ...(failed.length ? [toProblem("sync_failed", failed, "Імпорт завершився помилкою")] : []),
    ...(stuck.length ? [toProblem("sync_stuck", stuck, "Імпорт не завершився за годину")] : []),
  ];
}
