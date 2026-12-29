/** Тексти аудиту українською. Числа підставляються лише з подій сервера. */
import { formatNumber } from "@/lib/money";
import type { AuditStageState } from "./useLiveAudit";
import type { AuditGap, AuditStageId, AuditStep, AuditStepKind } from "./types";

const PLURAL = new Intl.PluralRules("uk-UA");
type Forms = readonly [one: string, few: string, many: string];

export function plural(n: number, [one, few, many]: Forms): string {
  const rule = PLURAL.select(n);
  return `${formatNumber(n)} ${rule === "one" ? one : rule === "few" ? few : many}`;
}

const ORDERS: Forms = ["замовлення", "замовлення", "замовлень"];
const CUSTOMERS: Forms = ["клієнт", "клієнти", "клієнтів"];
const PRODUCTS: Forms = ["товар", "товари", "товарів"];
const DAYS: Forms = ["день", "дні", "днів"];
const ROWS: Forms = ["рядок", "рядки", "рядків"];

export function formatAuditMoney(cents: number, currency: string): string {
  try {
    return new Intl.NumberFormat("uk-UA", {
      style: "currency",
      currency,
      currencyDisplay: "narrowSymbol",
      maximumFractionDigits: 0,
    }).format(Math.round(cents / 100));
  } catch {
    // Невідомий код валюти з імпорту.
    return `${formatNumber(cents / 100)} ${currency}`;
  }
}

export const STAGE_TITLES: Record<AuditStageId, string> = {
  import: "Завантажуємо дані магазину",
  orders: "Читаємо замовлення",
  customers: "Шукаємо клієнтів, які перестали купувати",
  products: "Перевіряємо товари та залишки",
  losses: "Рахуємо втрачену виручку",
};

export const GAP_TEXT: Record<AuditGap, string> = {
  import_failed: "Останній імпорт завершився з помилкою. Причину видно в журналі імпортів.",
  no_orders: "Немає оплачених замовлень. Завантажте файл із замовленнями або підключіть магазин.",
  short_history:
    "Історія продажів коротша за 60 днів. Перевірте, що у файлі є колонка з датою замовлення.",
  few_orders:
    "Замовлень поки замало, щоб робити надійні висновки. Додайте більше історії продажів.",
  no_repeat_customers:
    "Немає клієнтів із двома покупками, тому ще не видно, хто перестав повертатися.",
  no_line_items: "У замовленнях немає складу кошика, тому втрати по товарах не пораховано.",
  no_stock: "Немає залишків товарів, тому дефіцит не пораховано.",
  other_currency: "Замовлення в інших валютах не враховано.",
  truncated:
    "Замовлень дуже багато, тому враховано лише частину. Реальні втрати можуть бути більші.",
};

export function stageLine(id: AuditStageId, state: AuditStageState): string | null {
  const { status, detail } = state;
  const { processed = 0, total = 0, facts = {} } = detail;
  if (status === "skipped") return detail.gap ? GAP_TEXT[detail.gap] : null;
  if (status === "running") {
    if (id === "import" && total > 0)
      return `Оброблено ${formatNumber(processed)} з ${plural(total, ROWS)}`;
    if (id === "orders" && total > 0)
      return `Прочитано ${formatNumber(processed)} з ${formatNumber(total)}`;
    if (id === "customers" && total > 0) return `Аналізуємо ${plural(total, ORDERS)}`;
    if (id === "products" && total > 0)
      return `Перевірено позицій у чеках: ${formatNumber(processed)} з ${formatNumber(total)}`;
    return null;
  }
  switch (id) {
    case "import":
      return `Завантажено ${plural(processed, ROWS)}`;
    case "orders":
      return `${plural(processed, ORDERS)} за ${plural(facts.historyDays ?? 0, DAYS)}`;
    case "customers": {
      const dormant = facts.dormant ?? 0;
      const base = `Перевірено ${plural(facts.customers ?? 0, CUSTOMERS)}`;
      if (dormant === 0) return `${base}. Сплячих постійних клієнтів не знайдено`;
      const vip = facts.dormantVip ?? 0;
      return `${base}. Перестали купувати: ${formatNumber(dormant)}${vip > 0 ? `, з них VIP: ${formatNumber(vip)}` : ""}`;
    }
    case "products": {
      const found = [
        facts.stockout ? `закінчилися: ${formatNumber(facts.stockout)}` : "",
        facts.atRisk ? `скоро закінчаться: ${formatNumber(facts.atRisk)}` : "",
        facts.falling ? `просіли продажі: ${formatNumber(facts.falling)}` : "",
      ].filter(Boolean);
      const base = `Перевірено ${plural(facts.products ?? 0, PRODUCTS)}`;
      return found.length > 0
        ? `${base}. ${capitalize(found.join(", "))}`
        : `${base}. Проблем не знайдено`;
    }
    case "losses":
      return "Готово";
  }
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

type StepCopy = {
  title: (count: number) => string;
  how: string;
  cta: string;
  to: "/brand/customers" | "/brand/products" | "/brand/promotions";
};

export const STEP_COPY: Record<AuditStepKind, StepCopy> = {
  dormant: {
    title: (n) => `Поверніть постійних клієнтів, які замовкли: ${formatNumber(n)}`,
    how: "Вони мовчать значно довше, ніж зазвичай між покупками. Почніть з тих, хто витрачав найбільше.",
    cta: "Відкрити клієнтів",
    to: "/brand/customers",
  },
  stockout: {
    title: (n) => `Поповніть товари, які закінчилися: ${formatNumber(n)}`,
    how: "Їх купували, а зараз залишок нульовий. Кожен день без них означає втрачені продажі.",
    cta: "Відкрити товари",
    to: "/brand/products",
  },
  falling: {
    title: (n) => `Перевірте товари, що просіли в продажах: ${formatNumber(n)}`,
    how: "Останнім часом вони продаються значно гірше за власний попередній темп. Перевірте ціну, фото й видимість у каталозі.",
    cta: "Відкрити товари",
    to: "/brand/products",
  },
  at_risk: {
    title: (n) => `Замовте товари, що скоро закінчаться: ${formatNumber(n)}`,
    how: "За поточного темпу продажів запасу лишилося менше ніж на 14 днів.",
    cta: "Відкрити товари",
    to: "/brand/products",
  },
  one_time: {
    title: (n) => `Запропонуйте другу покупку новим клієнтам: ${formatNumber(n)}`,
    how: "Вони купили один раз понад місяць тому і не повернулися.",
    cta: "Відкрити акції",
    to: "/brand/promotions",
  },
};

export function stepsHeading(steps: readonly AuditStep[], outcome: "loss" | "other"): string {
  const n = steps.length;
  if (outcome === "other") return "Що можна зробити вже сьогодні";
  if (n === 1) return "Ось перший крок, щоб повернути ці гроші";
  return `Ось перші ${n} кроки, щоб повернути ці гроші. Почніть сьогодні`;
}
