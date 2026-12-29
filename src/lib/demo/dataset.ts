/**
 * Dataset of the one-click demo workspace: a Ukrainian clothing brand with a
 * year of orders.
 *
 * Pure and deterministic: the same `now` and `seed` give the same shop. It only
 * produces source rows (products, customers, orders). Everything the user reads
 * about them (totals, segments, proposals) is computed from the stored rows, so
 * the numbers on the cards always match the tables behind them.
 */

const DAY_MS = 86_400_000;

export const DEMO_BRAND_NAME = "Тиха Нитка (демо)";

export type DemoProduct = {
  id: string;
  sku: string;
  name: string;
  description: string;
  price_cents: number;
  cost_cents: number;
  stock: number;
  created_at: string;
};
export type DemoCustomer = { id: string; email: string; name: string; created_at: string };
export type DemoOrder = {
  id: string;
  customer_id: string;
  total_cents: number;
  created_at: string;
};
export type DemoOrderItem = {
  order_id: string;
  product_id: string;
  quantity: number;
  unit_price_cents: number;
};
export type DemoDataset = {
  brandName: string;
  products: DemoProduct[];
  customers: DemoCustomer[];
  orders: DemoOrder[];
  items: DemoOrderItem[];
};

type Trend = "steady" | "rising" | "falling";
type CatalogRow = {
  sku: string;
  name: string;
  description: string;
  price: number;
  cost: number;
  weight: number;
  trend: Trend;
  /** Days of stock left at the current sales rate. */
  coverDays: number;
  /** Accessory often bought together with this product, and how often. */
  pair?: { sku: string; probability: number };
};

// Prices and costs in hryvnias.
const CATALOG: readonly CatalogRow[] = [
  {
    sku: "TN-HUD-01",
    name: "Худі «Затишок» оверсайз",
    description: "Футер трьохнитка з начосом, 80% бавовна.",
    price: 1890,
    cost: 820,
    weight: 9,
    trend: "rising",
    coverDays: 6,
  },
  {
    sku: "TN-SUK-01",
    name: "Сукня лляна «Липень»",
    description: "Пом'якшений льон, вільний крій, кишені.",
    price: 2450,
    cost: 980,
    weight: 8,
    trend: "steady",
    coverDays: 70,
    pair: { sku: "TN-POY-01", probability: 0.38 },
  },
  {
    sku: "TN-SOR-01",
    name: "Сорочка лляна біла",
    description: "Класичний комір, перламутрові ґудзики.",
    price: 1690,
    cost: 690,
    weight: 8,
    trend: "steady",
    coverDays: 64,
    pair: { sku: "TN-SHT-01", probability: 0.31 },
  },
  {
    sku: "TN-SHT-01",
    name: "Штани палаццо льон",
    description: "Висока посадка, широка штанина.",
    price: 1790,
    cost: 740,
    weight: 5,
    trend: "steady",
    coverDays: 75,
  },
  {
    sku: "TN-FUT-01",
    name: "Футболка базова біла",
    description: "Щільна бавовна 220 г/м².",
    price: 690,
    cost: 240,
    weight: 11,
    trend: "steady",
    coverDays: 58,
  },
  {
    sku: "TN-FUT-02",
    name: "Футболка базова чорна",
    description: "Щільна бавовна 220 г/м².",
    price: 690,
    cost: 240,
    weight: 10,
    trend: "steady",
    coverDays: 52,
  },
  {
    sku: "TN-SVE-01",
    name: "Светр мериносовий",
    description: "100% екстрафайн меринос.",
    price: 2890,
    cost: 1290,
    weight: 5,
    trend: "rising",
    coverDays: 40,
  },
  {
    sku: "TN-KAR-01",
    name: "Кардиган «Карпати»",
    description: "Об'ємна в'язка, дерев'яні ґудзики.",
    price: 3190,
    cost: 1410,
    weight: 3,
    trend: "steady",
    coverDays: 80,
  },
  {
    sku: "TN-DZH-01",
    name: "Джинси прямі сині",
    description: "Денім 12 oz, посадка regular.",
    price: 1990,
    cost: 860,
    weight: 6,
    trend: "steady",
    coverDays: 66,
  },
  {
    sku: "TN-SPI-01",
    name: "Спідниця міді плісе",
    description: "Легка тканина, що не мнеться.",
    price: 1490,
    cost: 560,
    weight: 5,
    trend: "falling",
    coverDays: 190,
  },
  {
    sku: "TN-KOS-01",
    name: "Костюм трикотажний",
    description: "Джемпер і штани, рубчик.",
    price: 2790,
    cost: 1180,
    weight: 5,
    trend: "steady",
    coverDays: 60,
  },
  {
    sku: "TN-PAL-01",
    name: "Пальто вовняне",
    description: "70% вовна, підкладка віскоза.",
    price: 6490,
    cost: 3050,
    weight: 2,
    trend: "steady",
    coverDays: 90,
  },
  {
    sku: "TN-VYS-01",
    name: "Вишиванка «Полтавська»",
    description: "Біла гладь на білому льоні.",
    price: 3290,
    cost: 1450,
    weight: 4,
    trend: "steady",
    coverDays: 55,
  },
  {
    sku: "TN-PIZ-01",
    name: "Піжама бавовняна",
    description: "Сорочка і штани, фланель.",
    price: 1590,
    cost: 620,
    weight: 4,
    trend: "steady",
    coverDays: 62,
  },
  {
    sku: "TN-POY-01",
    name: "Пояс плетений шкіряний",
    description: "Натуральна шкіра, ручне плетіння.",
    price: 590,
    cost: 190,
    weight: 2,
    trend: "steady",
    coverDays: 85,
  },
  {
    sku: "TN-SHP-01",
    name: "Шапка біні вовняна",
    description: "Меринос з кашеміром.",
    price: 790,
    cost: 270,
    weight: 4,
    trend: "steady",
    coverDays: 48,
  },
  {
    sku: "TN-SHA-01",
    name: "Шарф довгий сірий",
    description: "М'яка вовна, 200 см.",
    price: 990,
    cost: 360,
    weight: 3,
    trend: "steady",
    coverDays: 77,
  },
  {
    sku: "TN-SHK-01",
    name: "Шкарпетки, набір 3 пари",
    description: "Бавовна з українським орнаментом.",
    price: 390,
    cost: 120,
    weight: 7,
    trend: "steady",
    coverDays: 68,
  },
  {
    sku: "TN-SUM-01",
    name: "Сумка-шопер лляна",
    description: "Щільний льон, внутрішня кишеня.",
    price: 490,
    cost: 160,
    weight: 5,
    trend: "steady",
    coverDays: 71,
  },
  {
    sku: "TN-TOP-01",
    name: "Топ шовковий",
    description: "Натуральний шовк, тонкі бретелі.",
    price: 1390,
    cost: 590,
    weight: 3,
    trend: "falling",
    coverDays: 210,
  },
];

type Cohort = {
  size: number;
  orders: readonly [number, number];
  /** Days since the last order. */
  lastDaysAgo: readonly [number, number];
  /** Days between orders. */
  cycle: readonly [number, number];
};

const COHORTS: readonly Cohort[] = [
  // Loyal and buying now.
  { size: 72, orders: [4, 9], lastDaysAgo: [1, 32], cycle: [24, 42] },
  // Loyal and gone quiet: who the Retention Agent is for.
  { size: 41, orders: [4, 7], lastDaysAgo: [64, 150], cycle: [22, 36] },
  { size: 92, orders: [2, 3], lastDaysAgo: [2, 55], cycle: [30, 75] },
  // Bought once.
  { size: 78, orders: [1, 1], lastDaysAgo: [1, 50], cycle: [1, 1] },
  { size: 57, orders: [1, 1], lastDaysAgo: [75, 330], cycle: [1, 1] },
];

const FIRST_NAMES = [
  "Олена",
  "Ірина",
  "Наталія",
  "Марія",
  "Анна",
  "Юлія",
  "Тетяна",
  "Оксана",
  "Катерина",
  "Софія",
  "Дарина",
  "Вікторія",
  "Андрій",
  "Олександр",
  "Максим",
  "Дмитро",
  "Богдан",
  "Тарас",
  "Роман",
  "Назар",
] as const;
// Surnames that don't change with gender.
const LAST_NAMES = [
  "Шевченко",
  "Коваленко",
  "Бондаренко",
  "Ткаченко",
  "Кравченко",
  "Олійник",
  "Мельник",
  "Поліщук",
  "Савченко",
  "Руденко",
  "Мороз",
  "Марченко",
  "Гнатюк",
  "Лисенко",
  "Петренко",
  "Клименко",
  "Павленко",
  "Кузьменко",
  "Гончар",
  "Ващенко",
] as const;

/** mulberry32: small seeded generator, good enough for a demo shop. */
function createRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function weightAt(row: CatalogRow, daysAgo: number): number {
  if (row.trend === "steady") return row.weight;
  // Over the last 60 days the trend goes from none to its full effect.
  const progress = Math.max(0, 1 - daysAgo / 60);
  return row.weight * (row.trend === "rising" ? 1 + 1.4 * progress : 1 - 0.8 * progress);
}

export type BuildDemoDatasetOptions = {
  now: Date;
  /** Ids must be unique per workspace, so the caller supplies them. */
  uuid: () => string;
  seed?: number;
};

export function buildDemoDataset({
  now,
  uuid,
  seed = 20_261,
}: BuildDemoDatasetOptions): DemoDataset {
  const random = createRandom(seed);
  const between = ([min, max]: readonly [number, number]) =>
    min + Math.floor(random() * (max - min + 1));
  const iso = (daysAgo: number) => new Date(now.getTime() - daysAgo * DAY_MS).toISOString();

  const products = new Map<string, DemoProduct>(
    CATALOG.map((row) => [
      row.sku,
      {
        id: uuid(),
        sku: row.sku,
        name: row.name,
        description: row.description,
        price_cents: row.price * 100,
        cost_cents: row.cost * 100,
        stock: 0,
        created_at: iso(400),
      },
    ]),
  );
  const productBySku = (sku: string): DemoProduct => {
    const product = products.get(sku);
    if (!product) throw new Error(`Unknown demo SKU ${sku}`);
    return product;
  };

  const pick = (daysAgo: number): CatalogRow => {
    const total = CATALOG.reduce((sum, row) => sum + weightAt(row, daysAgo), 0);
    let roll = random() * total;
    for (const row of CATALOG) {
      roll -= weightAt(row, daysAgo);
      if (roll < 0) return row;
    }
    return CATALOG[CATALOG.length - 1];
  };

  const customers: DemoCustomer[] = [];
  const orders: DemoOrder[] = [];
  const items: DemoOrderItem[] = [];
  const soldLast30 = new Map<string, number>();

  const addOrder = (customerId: string, daysAgo: number) => {
    const orderId = uuid();
    const basket = new Map<string, number>();
    const lines = random() < 0.62 ? 1 : 2;
    for (let i = 0; i < lines; i++) {
      const row = pick(daysAgo);
      basket.set(row.sku, row.price < 800 && random() < 0.25 ? 2 : 1);
      if (row.pair && random() < row.pair.probability) basket.set(row.pair.sku, 1);
    }

    let total = 0;
    for (const [sku, quantity] of basket) {
      const product = productBySku(sku);
      total += product.price_cents * quantity;
      items.push({
        order_id: orderId,
        product_id: product.id,
        quantity,
        unit_price_cents: product.price_cents,
      });
      if (daysAgo <= 30) soldLast30.set(sku, (soldLast30.get(sku) ?? 0) + quantity);
    }
    orders.push({
      id: orderId,
      customer_id: customerId,
      total_cents: total,
      created_at: iso(daysAgo),
    });
  };

  for (const cohort of COHORTS) {
    for (let i = 0; i < cohort.size; i++) {
      const n = customers.length;
      const id = uuid();
      const count = between(cohort.orders);
      const cycle = between(cohort.cycle);
      // Fractions spread the orders over the day.
      let daysAgo = between(cohort.lastDaysAgo) + random() * 0.6;
      for (let k = 0; k < count; k++) {
        addOrder(id, daysAgo);
        if (k < count - 1) daysAgo += cycle * (0.75 + random() * 0.5);
      }
      customers.push({
        id,
        // example.com is reserved: mail to it can never reach a person.
        email: `demo.${String(n + 1).padStart(3, "0")}@example.com`,
        name: `${FIRST_NAMES[n % FIRST_NAMES.length]} ${LAST_NAMES[(n * 7 + Math.floor(n / 20)) % LAST_NAMES.length]}`,
        created_at: iso(daysAgo + 0.01),
      });
    }
  }

  for (const row of CATALOG) {
    const perDay = (soldLast30.get(row.sku) ?? 0) / 30;
    productBySku(row.sku).stock = Math.max(3, Math.round(perDay * row.coverDays));
  }

  orders.sort((a, b) => a.created_at.localeCompare(b.created_at));
  return { brandName: DEMO_BRAND_NAME, products: [...products.values()], customers, orders, items };
}
