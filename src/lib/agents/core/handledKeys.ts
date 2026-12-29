export type HandledRow = {
  dedup_key: string | null;
  action_type: string;
  status: string;
  execution_status: string;
  expires_at: string;
  decided_at: string | null;
};

const DAY = 86_400_000;
const COOLDOWN_DAYS = 14;
/** Схвалений набір діє 30 днів, тож раніше пропонувати його знову немає сенсу. */
const ACTIVE_BUNDLE_DAYS = 30;

/** Ключі, які не треба пропонувати зараз. Невдале виконання можна повторити одразу. */
export function handledKeys(rows: readonly HandledRow[], now: Date): Set<string> {
  const keys = new Set<string>();
  for (const r of rows) {
    if (!r.dedup_key) continue;
    if (r.status === "PENDING") {
      if (new Date(r.expires_at) > now) keys.add(r.dedup_key);
      continue;
    }
    if (r.execution_status === "FAILED" || !r.decided_at) continue;
    const days =
      r.status === "APPROVED" && r.action_type === "create_bundle"
        ? ACTIVE_BUNDLE_DAYS
        : COOLDOWN_DAYS;
    if (now.getTime() - new Date(r.decided_at).getTime() < days * DAY) keys.add(r.dedup_key);
  }
  return keys;
}
