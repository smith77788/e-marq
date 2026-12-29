/**
 * LLM тут лише стратег і редактор: обирає з уже порахованих кандидатів і пише текст
 * у стилі бренду. Суми, знижки, товари та клієнтів він змінити не може — цих полів
 * просто немає у схемі відповіді.
 */
import { z } from "zod";
import type { Candidate, GrowthAgent } from "./agent";
import type { BrandMemory } from "./brandMemory";
import { proposalDraftSchema, type ProposalDraft } from "./contracts";

export const copySchema = z
  .object({
    proposals: z
      .array(
        z
          .object({
            index: z.number().int().min(0),
            title: z.string().trim().min(5).max(160),
            summary: z.string().trim().min(10).max(800),
            message_template: z.string().trim().max(600).nullable(),
          })
          .strict(),
      )
      .max(10),
    /** Кандидати, які суперечать памʼяті бренду. */
    declined: z
      .array(z.object({ index: z.number().int().min(0), reason: z.string().max(300) }).strict())
      .max(10),
  })
  .strict();
export type CopyResult = z.infer<typeof copySchema>;

export function buildSystemPrompt(
  agent: GrowthAgent,
  brandName: string,
  memory: BrandMemory,
  /** Порівняння з ринком, уже пораховане; порожній рядок, коли даних замало. */
  marketBlock = "",
): string {
  return [
    agent.role,
    `Ти працюєш для магазину ${JSON.stringify(brandName || "без назви")}. Пиши українською, просто й конкретно.`,
    "Отримаєш кандидатів з уже порахованими фактами. Упорядкуй їх від найкориснішого й напиши для кожного title та summary для власника.",
    "Правила:",
    "- Використовуй лише числа й назви з фактів. Нічого не рахуй і не додавай нових чисел.",
    "- message_template пиши лише там, де він уже є в кандидаті, інакше null. Це повідомлення покупцю: до 300 символів, без HTML.",
    "- Збережи в ньому {name}. Збережи {code} тоді й лише тоді, коли він є в кандидаті. Інших плейсхолдерів не вигадуй.",
    "- Не обіцяй того, чого немає у фактах: подарунків, безкоштовної доставки, строків.",
    "- Кандидата, який суперечить памʼяті бренду, перенеси в declined з причиною.",
    'Відповідь: лише JSON {"proposals":[{"index","title","summary","message_template"}],"declined":[{"index","reason"}]}.',
    marketBlock,
    memory.promptBlock,
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildUserPrompt(candidates: readonly Candidate[]): string {
  return JSON.stringify(
    candidates.map((c, index) => ({
      index,
      факти: c.facts,
      чернетка: {
        title: c.draft.title,
        summary: c.draft.summary,
        message_template: templateOf(c.draft),
      },
    })),
  );
}

function templateOf(d: ProposalDraft): string | null {
  return "message_template" in d.execution_payload ? d.execution_payload.message_template : null;
}

/** «1 250,50 ₴» → «1250.5»: групи розрядів і десяткову кому зводимо до одного вигляду. */
export function numbersIn(text: string): string[] {
  const joined = text.replace(/(\d)[\s\u00a0\u202f](?=\d{3}(?!\d))/g, "$1");
  return (joined.match(/\d+(?:[.,]\d+)?/g) ?? []).map((n) => String(Number(n.replace(",", "."))));
}

/**
 * Накладає текст LLM на розрахований кандидат. Повертає null, якщо текст містить
 * число, якого немає у фактах, або не проходить контракт: тоді береться чернетка.
 */
export function applyCopy(
  candidate: Candidate,
  copy: CopyResult["proposals"][number],
  marketBlock = "",
): ProposalDraft | null {
  const original = templateOf(candidate.draft);
  const known = new Set(
    numbersIn(
      [...Object.values(candidate.facts), candidate.draft.title, candidate.draft.summary, original]
        .filter((v) => v !== null)
        .join(" ; "),
    ),
  );
  const market = new Set(numbersIn(marketBlock));
  const ownerText = numbersIn(`${copy.title} ; ${copy.summary}`);
  if (ownerText.some((n) => !known.has(n) && !market.has(n))) return null;
  // Покупцю цифри ринку ні до чого: у повідомленні лише факти самої пропозиції.
  const message = original === null ? "" : (copy.message_template ?? "");
  if (numbersIn(message).some((n) => !known.has(n))) return null;

  const payload = candidate.draft.execution_payload;
  const merged = proposalDraftSchema.safeParse({
    ...candidate.draft,
    title: copy.title,
    summary: copy.summary,
    execution_payload:
      original !== null && copy.message_template
        ? { ...payload, message_template: copy.message_template }
        : payload,
  });
  return merged.success ? merged.data : null;
}
