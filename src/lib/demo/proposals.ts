/**
 * The five cards that wait in a new demo workspace. Every figure is calculated
 * from the demo dataset, and every draft passes the contract that real agents
 * write through, so the cards are approved, executed and undone by the same code.
 */
import {
  computeRoi,
  discountedCents,
  proposalDraftSchema,
  rollbackPlanFor,
  type AgentType,
  type ExecutionPayload,
  type ProposalDraft,
  type Roi,
} from "@/lib/agents/core/contracts";
import type { DemoDataset, DemoProduct } from "./dataset";

const DAY_MS = 86_400_000;
const HORIZON_DAYS = 30;

type Buyer = { id: string; orders: number; spentCents: number; lastDaysAgo: number };

const hryvnia = new Intl.NumberFormat("uk-UA", { maximumFractionDigits: 0 });
const money = (cents: number) => `${hryvnia.format(Math.round(cents / 100))} ₴`;

const pluralRules = new Intl.PluralRules("uk-UA");
function plural(n: number, one: string, few: string, many: string): string {
  const form = pluralRules.select(n);
  return `${n} ${form === "one" ? one : form === "few" ? few : many}`;
}

export function buildDemoProposals(data: DemoDataset, now: Date): ProposalDraft[] {
  const daysAgo = (iso: string) => (now.getTime() - Date.parse(iso)) / DAY_MS;

  const buyers = new Map<string, Buyer>();
  for (const order of data.orders) {
    const age = daysAgo(order.created_at);
    const buyer = buyers.get(order.customer_id);
    if (buyer) {
      buyer.orders += 1;
      buyer.spentCents += order.total_cents;
      buyer.lastDaysAgo = Math.min(buyer.lastDaysAgo, age);
    } else {
      buyers.set(order.customer_id, {
        id: order.customer_id,
        orders: 1,
        spentCents: order.total_cents,
        lastDaysAgo: age,
      });
    }
  }

  const orderById = new Map(data.orders.map((o) => [o.id, o]));
  const ordersWith = new Map<string, Set<string>>();
  const buyersOf = new Map<string, Set<string>>();
  const unitsLast30 = new Map<string, number>();
  let soldCents = 0;
  let costCents = 0;
  const productById = new Map(data.products.map((p) => [p.id, p]));
  for (const item of data.items) {
    const order = orderById.get(item.order_id);
    const product = productById.get(item.product_id);
    if (!order || !product) throw new Error("Broken demo dataset");
    addTo(ordersWith, item.product_id, order.id);
    addTo(buyersOf, item.product_id, order.customer_id);
    if (daysAgo(order.created_at) <= 30) {
      unitsLast30.set(item.product_id, (unitsLast30.get(item.product_id) ?? 0) + item.quantity);
    }
    soldCents += item.quantity * item.unit_price_cents;
    costCents += item.quantity * product.cost_cents;
  }

  const product = (sku: string): DemoProduct => {
    const found = data.products.find((p) => p.sku === sku);
    if (!found) throw new Error(`Unknown demo SKU ${sku}`);
    return found;
  };
  const shopMargin = (1 - costCents / soldCents) * 100;
  const marginOf = (price: number, cost: number) => (1 - cost / price) * 100;

  function draft(input: {
    agent: AgentType;
    title: string;
    summary: string;
    confidence: number;
    roi: Roi;
    payload: ExecutionPayload;
    key: string;
  }): ProposalDraft {
    return proposalDraftSchema.parse({
      agent_type: input.agent,
      title: input.title,
      summary: input.summary,
      expected_revenue_cents: input.roi.expected_revenue_cents,
      confidence_score: input.confidence,
      roi: input.roi,
      execution_payload: input.payload,
      rollback_payload: rollbackPlanFor(input.payload.action),
      dedup_key: `demo:${input.key}`,
      expires_in_days: 14,
    });
  }

  function winback(input: {
    key: string;
    audience: Buyer[];
    title: string;
    summary: string;
    message: string;
    responsePct: number;
    discountPct: number;
    confidence: number;
  }): ProposalDraft {
    const averageOrders = input.audience.reduce((sum, b) => sum + b.spentCents / b.orders, 0);
    const revenue = averageOrders * (input.responsePct / 100);
    const assumptions = [
      `Припускаємо, що повернеться ${input.responsePct}% покупців із цієї групи.`,
      "Кожен зробить одне замовлення на свій середній чек.",
    ];
    if (input.discountPct > 0) assumptions.push(`Враховано вартість знижки ${input.discountPct}%.`);
    return draft({
      agent: "retention",
      key: input.key,
      title: input.title,
      summary: input.summary,
      confidence: input.confidence,
      roi: computeRoi({
        expectedRevenueCents: revenue,
        grossMarginPct: shopMargin,
        marginSource: "measured",
        actionCostCents: (revenue * input.discountPct) / 100,
        horizonDays: HORIZON_DAYS,
        assumptions,
      }),
      payload: {
        action: "winback_campaign",
        customer_ids: input.audience.map((b) => b.id),
        message_template: input.message,
        discount_pct: input.discountPct,
        promo_valid_days: 14,
      },
    });
  }

  // 1. Loyal customers who went quiet.
  const lapsed = [...buyers.values()].filter((b) => b.orders >= 4 && b.lastDaysAgo > 60);
  const lapsedSpent = lapsed.reduce((sum, b) => sum + b.spentCents, 0);

  // 2. Bought once, more than a month and less than a year ago.
  const oneTime = [...buyers.values()].filter((b) => b.orders === 1 && b.lastDaysAgo > 30);

  // 3. A pair that people already buy together.
  const dress = product("TN-SUK-01");
  const belt = product("TN-POY-01");
  const dressOrders = ordersWith.get(dress.id) ?? new Set<string>();
  const beltOrders = ordersWith.get(belt.id) ?? new Set<string>();
  const together = [...dressOrders].filter((id) => beltOrders.has(id)).length;
  const togetherPct = Math.round((together / dressOrders.size) * 100);
  const dressOrdersLast30 = [...dressOrders].filter((id) => {
    const order = orderById.get(id);
    return order !== undefined && daysAgo(order.created_at) <= 30;
  }).length;
  const pairPrice = dress.price_cents + belt.price_cents;
  const bundleDiscountPct = 7;
  const bundlePrice = discountedCents(pairPrice, bundleDiscountPct);
  const extraBundles = Math.max(1, Math.round(dressOrdersLast30 * 0.25));

  // 4. People who bought the shirt and never saw the trousers that go with it.
  const shirt = product("TN-SOR-01");
  const trousers = product("TN-SHT-01");
  const trouserBuyers = buyersOf.get(trousers.id) ?? new Set<string>();
  const upsellAudience = [...(buyersOf.get(shirt.id) ?? [])].filter(
    (id) => !trouserBuyers.has(id) && (buyers.get(id)?.lastDaysAgo ?? Infinity) <= 180,
  );
  const upsellResponsePct = 7;

  // 5. The bestseller that runs out first.
  const hoodie = product("TN-HUD-01");
  const perDay = (unitsLast30.get(hoodie.id) ?? 0) / 30;
  const daysLeft = hoodie.stock / perDay;
  const lostUnits = perDay * (HORIZON_DAYS - daysLeft);
  const restockQuantity = Math.ceil(perDay * 45 - hoodie.stock);

  return [
    winback({
      key: "winback-loyal",
      audience: lapsed,
      title: `Повернути ${plural(lapsed.length, "постійного покупця", "постійних покупців", "постійних покупців")}`,
      summary: `Вони купували щонайменше 4 рази й витратили разом ${money(lapsedSpent)}, але мовчать понад 60 днів. Пропонуємо надіслати особисте повідомлення зі знижкою 10% на 14 днів.`,
      message:
        "{name}, ми скучили! Для вас знижка 10% на все протягом двох тижнів. Промокод: {code}. Ваша Тиха Нитка",
      responsePct: 14,
      discountPct: 10,
      confidence: 0.82,
    }),
    draft({
      agent: "inventory_guard",
      key: "restock-hoodie",
      title: `${hoodie.name} закінчиться за ${plural(Math.round(daysLeft), "день", "дні", "днів")}`,
      summary: `На складі ${hoodie.stock} шт., за останні 30 днів продано ${unitsLast30.get(hoodie.id) ?? 0} шт. Пропонуємо створити заявку на закупівлю ${restockQuantity} шт., цього вистачить на 45 днів.`,
      confidence: 0.91,
      roi: computeRoi({
        expectedRevenueCents: lostUnits * hoodie.price_cents,
        grossMarginPct: marginOf(hoodie.price_cents, hoodie.cost_cents),
        marginSource: "measured",
        capitalRequiredCents: restockQuantity * hoodie.cost_cents,
        horizonDays: HORIZON_DAYS,
        assumptions: [
          "Попит залишиться таким, як за останні 30 днів.",
          "Без поповнення продажі зупиняться, коли закінчиться залишок.",
        ],
      }),
      payload: {
        action: "restock_request",
        items: [
          {
            product_id: hoodie.id,
            quantity: restockQuantity,
            unit_cost_cents: hoodie.cost_cents,
            days_until_stockout: Math.round(daysLeft * 10) / 10,
          },
        ],
        pause_promotions: false,
      },
    }),
    draft({
      agent: "aov_booster",
      key: "bundle-dress-belt",
      title: "Набір «Сукня лляна + пояс»",
      summary: `Пояс беруть у ${togetherPct}% замовлень із цією сукнею. Пропонуємо продавати їх набором за ${money(bundlePrice)} замість ${money(pairPrice)}.`,
      confidence: 0.76,
      roi: computeRoi({
        expectedRevenueCents: extraBundles * bundlePrice,
        grossMarginPct: marginOf(bundlePrice, dress.cost_cents + belt.cost_cents),
        marginSource: "measured",
        horizonDays: HORIZON_DAYS,
        assumptions: [
          `Набір додасть продажі, рівні 25% нинішніх замовлень сукні: ${extraBundles} шт. за 30 днів.`,
          `Знижку ${bundleDiscountPct}% уже враховано в ціні набору.`,
        ],
      }),
      payload: {
        action: "create_bundle",
        name: "Сукня лляна + пояс плетений",
        product_ids: [dress.id, belt.id],
        individual_price_cents: pairPrice,
        bundle_price_cents: bundlePrice,
        discount_pct: bundleDiscountPct,
        valid_days: 30,
      },
    }),
    draft({
      agent: "aov_booster",
      key: "upsell-trousers",
      title: "Запропонувати штани палаццо тим, хто купив лляну сорочку",
      summary: `${plural(upsellAudience.length, "покупець узяв", "покупці взяли", "покупців узяли")} сорочку за пів року, але ще не мають штанів із того самого льону. Пропонуємо показати їм готовий образ, без знижки.`,
      confidence: 0.68,
      roi: computeRoi({
        expectedRevenueCents:
          upsellAudience.length * (upsellResponsePct / 100) * trousers.price_cents,
        grossMarginPct: marginOf(trousers.price_cents, trousers.cost_cents),
        marginSource: "measured",
        horizonDays: HORIZON_DAYS,
        assumptions: [
          `Припускаємо, що штани купить ${upsellResponsePct}% тих, хто отримає повідомлення.`,
        ],
      }),
      payload: {
        action: "upsell_campaign",
        product_id: trousers.id,
        customer_ids: upsellAudience,
        message_template:
          "{name}, до вашої лляної сорочки пасують штани палаццо з того самого льону. Подивіться готовий образ на сайті. Ваша Тиха Нитка",
      },
    }),
    winback({
      key: "second-purchase",
      audience: oneTime,
      title: `Друга покупка для ${plural(oneTime.length, "нового клієнта", "нових клієнтів", "нових клієнтів")}`,
      summary:
        "Вони купили один раз понад місяць тому й не повернулися. Пропонуємо коротке повідомлення з новинками, без знижки.",
      message:
        "{name}, дякуємо за перше замовлення! У нас нові речі з льону та мериноса, зазирніть подивитися. Ваша Тиха Нитка",
      responsePct: 6,
      discountPct: 0,
      confidence: 0.61,
    }),
  ];
}

function addTo(map: Map<string, Set<string>>, key: string, value: string): void {
  const set = map.get(key);
  if (set) set.add(value);
  else map.set(key, new Set([value]));
}
