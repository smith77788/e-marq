/** Retention Agent: повертає клієнтів, які пропустили свій звичайний цикл покупки. */
import {
  blendedMargin,
  evidenceConfidence,
  marginNote,
  posteriorRate,
  type GrowthAgent,
} from "../core/agent";
import { computeRoi, MAX_CAMPAIGN_AUDIENCE, rollbackPlanFor } from "../core/contracts";
import type { DormantCustomer } from "../core/summary";
import { churnProbabilityFromCycles } from "@/lib/acos/ltvMath";
import { formatMoney } from "@/lib/money";

const HORIZON_DAYS = 30;
const MIN_AUDIENCE = 3;
/** Клієнт з однією покупкою вважається тим, що пішов, після стількох днів. */
const ONE_TIME_DORMANT_DAYS = 60;
const CYCLE_OVERDUE_FACTOR = 2;
const MAX_RECENCY_DAYS = 540;
const PRIOR_CONVERSION = 0.03;
const PRIOR_WEIGHT = 50;
const DEFAULT_DISCOUNT_PCT = 10;
const MIN_USEFUL_DISCOUNT_PCT = 5;

export function isDormant(c: DormantCustomer): boolean {
  if (c.frequency < 1 || c.avg_order_cents <= 0 || c.recency_days > MAX_RECENCY_DAYS) return false;
  if (c.cycle_days === null) return c.recency_days >= ONE_TIME_DORMANT_DAYS;
  return c.recency_days >= Math.max(14, c.cycle_days * CYCLE_OVERDUE_FACTOR);
}

/** Скільки звичайних циклів пропущено → ймовірність, що сам клієнт уже не повернеться. */
function churnRisk(c: DormantCustomer): number {
  const cycle = Math.max(1, c.cycle_days ?? ONE_TIME_DORMANT_DAYS);
  return churnProbabilityFromCycles(c.recency_days / cycle);
}

export const retentionAgent: GrowthAgent = {
  type: "retention",
  aiTask: "retention_strategy",
  role: "Ти Retention Agent. Повертаєш клієнтів, які давно не купували, коротким теплим повідомленням.",

  analyze(summary, memory, _now, focus) {
    const only = focus?.customerIds;
    const audience = summary.dormant_customers
      .filter((c) => isDormant(c) && (!only || only.includes(c.customer_id)))
      // Спершу ті, від кого повернення дає найбільше грошей.
      .sort(
        (a, b) =>
          b.avg_order_cents * b.frequency - a.avg_order_cents * a.frequency ||
          a.customer_id.localeCompare(b.customer_id),
      )
      .slice(0, MAX_CAMPAIGN_AUDIENCE);
    const required = only ? 1 : MIN_AUDIENCE;
    if (audience.length < required) {
      return {
        candidates: [],
        skipped: [`Клієнтів, яких варто повертати: ${audience.length}, потрібно від ${required}`],
      };
    }

    const margin = blendedMargin(
      summary.products.map((p) => ({ ...p, weight: Math.max(p.units_sold, 0) })),
    );
    const skipped: string[] = [];
    let discount = 0;
    if (!summary.promo_codes_supported) {
      skipped.push("Без знижки: промокод MARQ не діє в зовнішньому магазині");
    } else if (margin.source === "assumed") {
      skipped.push("Без знижки: собівартість вказана не для всіх товарів");
    } else {
      const allowed = Math.floor(
        Math.min(
          DEFAULT_DISCOUNT_PCT,
          memory.maxDiscountPct,
          margin.pct / 3,
          // Промокод діє на весь каталог, тож межу ставить найменш маржинальний товар.
          summary.catalogue_max_discount_pct,
        ),
      );
      if (allowed >= MIN_USEFUL_DISCOUNT_PCT) discount = allowed;
      else skipped.push("Без знижки: її не дозволяє маржа або попередні рішення власника");
    }

    const h = summary.winback_history;
    const rate = posteriorRate(h.converted, h.sent, PRIOR_CONVERSION, PRIOR_WEIGHT);
    // Хто, можливо, повернеться й сам, не є заслугою розсилки: рахуємо лише ризик втрати.
    const atRisk = audience.reduce((s, c) => s + c.avg_order_cents * churnRisk(c), 0);
    const fullPrice = atRisk * rate;
    const roi = computeRoi({
      expectedRevenueCents: fullPrice,
      grossMarginPct: margin.pct,
      marginSource: margin.source,
      actionCostCents: (fullPrice * discount) / 100,
      horizonDays: HORIZON_DAYS,
      assumptions: [
        h.sent > 0
          ? `Конверсія ${pct(rate)}: ${h.converted} покупок після ${h.sent} ваших повідомлень, згладжено.`
          : `Конверсія ${pct(rate)}: обережне припущення, бо своєї історії розсилок ще немає.`,
        "Середній чек кожного клієнта взято з його оплачених замовлень.",
        `Враховано ризик втрати кожного клієнта, у середньому ${Math.round((100 * audience.reduce((s, c) => s + churnRisk(c), 0)) / audience.length)}%.`,
        marginNote(margin),
      ],
    });
    if (roi.net_profit_cents <= 0) {
      return { candidates: [], skipped: [...skipped, "Очікуваний прибуток не додатний"] };
    }

    const avgRecency = Math.round(
      audience.reduce((s, c) => s + c.recency_days, 0) / audience.length,
    );
    const offer = discount > 0 ? ` зі знижкою ${discount}%` : "";
    return {
      skipped,
      candidates: [
        {
          draft: {
            agent_type: "retention",
            title: `Повернути клієнтів, які давно не купували: ${audience.length}`,
            summary:
              `Ці клієнти пропустили свій звичайний цикл покупки, у середньому минуло ${avgRecency} дн. ` +
              `Надіслати їм персональне повідомлення${offer}. ` +
              `Очікуваний виторг за ${HORIZON_DAYS} днів: ${formatMoney(roi.expected_revenue_cents)}.`,
            expected_revenue_cents: roi.expected_revenue_cents,
            confidence_score: evidenceConfidence(h.sent, 200),
            roi,
            execution_payload: {
              action: "winback_campaign",
              customer_ids: audience.map((c) => c.customer_id),
              message_template:
                discount > 0
                  ? `{name}, давно вас не бачили! Ваш промокод {code} дає знижку ${discount}% на наступне замовлення.`
                  : "{name}, давно вас не бачили! Будемо раді, якщо зазирнете до нашого магазину знову.",
              discount_pct: discount,
              promo_valid_days: 14,
            },
            rollback_payload: rollbackPlanFor("winback_campaign"),
            dedup_key: only ? `winback:${[...only].sort().join(":")}`.slice(0, 200) : "winback",
            expires_in_days: 7,
          },
          facts: {
            клієнтів: audience.length,
            середня_давність_днів: avgRecency,
            знижка_відсотків: discount,
            промокод_діє_днів: 14,
            очікуваний_виторг: formatMoney(roi.expected_revenue_cents),
            очікуваний_прибуток: formatMoney(roi.net_profit_cents),
          },
        },
      ],
    };
  },
};

function pct(rate: number): string {
  return `${Math.round(rate * 1000) / 10}%`;
}
