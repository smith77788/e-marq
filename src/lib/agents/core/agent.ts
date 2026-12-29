/** Інтерфейс агента. Новий агент = один файл + рядок у реєстрі. */
import type { BrandMemory } from "./brandMemory";
import type { AgentType, ProposalDraft } from "./contracts";
import type { AgentSummary } from "./summary";

export type Candidate = {
  /** Повна пропозиція з детермінованим текстом: придатна й без LLM. */
  draft: ProposalDraft;
  /** Єдині факти, які бачить LLM. Числа вже пораховані. */
  facts: Record<string, string | number>;
};

export type AnalysisResult = {
  /** Від найціннішого до найменш цінного. */
  candidates: Candidate[];
  /** Чому нічого або не все запропоновано; потрапляє в журнал запуску. */
  skipped: string[];
};

export type AgentAiTask = "retention_strategy" | "bundle_strategy" | "inventory_forecast";

/** Власник запитав про одну знахідку: аналізуємо лише її, без мінімального розміру аудиторії. */
export type AgentAnalysisFocus = { customerIds?: string[]; productIds?: string[] };

export interface GrowthAgent {
  readonly type: AgentType;
  readonly aiTask: AgentAiTask;
  /** Роль агента в системному промпті. */
  readonly role: string;
  /** Чиста функція: ті самі сводка, памʼять і час дають той самий результат. */
  analyze(
    summary: AgentSummary,
    memory: BrandMemory,
    now: Date,
    focus?: AgentAnalysisFocus,
  ): AnalysisResult;
}

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Впевненість зростає з кількістю спостережень і ніколи не сягає 1. */
export function evidenceConfidence(observations: number, halfPoint: number, base = 0.3): number {
  const n = Math.max(0, observations);
  return Math.round((base + (0.95 - base) * (n / (n + halfPoint))) * 100) / 100;
}

/** Байєсівська оцінка частки: на малій вибірці тягнеться до обережного припущення. */
export function posteriorRate(hits: number, trials: number, prior: number, weight: number): number {
  const n = Math.max(0, trials);
  return (clamp(hits, 0, n) + prior * weight) / (n + weight);
}

/** Маржа за замовчуванням, коли собівартість не вказана (як product_economics.target_margin_pct). */
export const ASSUMED_MARGIN_PCT = 30;

/** Середньозважена маржа; measured лише тоді, коли собівартість відома для ВСІХ позицій. */
export function blendedMargin(
  items: ReadonlyArray<{ price_cents: number; unit_cost_cents: number | null; weight: number }>,
): { pct: number; source: "measured" | "assumed" } {
  let revenue = 0;
  let cost = 0;
  for (const i of items) {
    if (i.unit_cost_cents === null) return { pct: ASSUMED_MARGIN_PCT, source: "assumed" };
    revenue += i.price_cents * i.weight;
    cost += i.unit_cost_cents * i.weight;
  }
  if (revenue <= 0) return { pct: ASSUMED_MARGIN_PCT, source: "assumed" };
  return { pct: clamp(Math.round((1 - cost / revenue) * 1000) / 10, 0, 100), source: "measured" };
}

export function marginNote(margin: { pct: number; source: "measured" | "assumed" }): string {
  return margin.source === "measured"
    ? `Маржа ${margin.pct}% порахована із собівартості ваших товарів.`
    : `Собівартість не вказана для всіх товарів, тому взято маржу ${margin.pct}%.`;
}
