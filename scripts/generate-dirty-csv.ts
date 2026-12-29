/**
 * Makes the export of a messy but believable Ukrainian shop.
 *
 *   node scripts/generate-dirty-csv.ts [--rows 10000] [--seed 7] [--out e2e/.data]
 *
 * Writes orders.csv, customers.csv, products.csv and expected.json. The last one
 * is what a correct import must produce. It comes from how the rows were made
 * and not from the app's parser, so the tests can catch the parser's mistakes.
 * The same seed and date always give the same files.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export type ExpectedCustomer = {
  phone: string;
  email: string | null;
  orders: number;
  spentCents: number;
  lastOrderDay: string;
};
export type Expected = {
  rows: number;
  /** Orders that must be stored, whatever their status. */
  validOrders: number;
  /** Orders that must be refused, by what is wrong with them. */
  rejected: { badDate: number; negativeTotal: number };
  phoneSpellings: Record<string, number>;
  emptyEmailRows: number;
  refundedOrders: number;
  productNames: string[];
  /** Buyers with at least one valid order; orders and money count paid ones only. */
  customers: ExpectedCustomer[];
  consented: number;
};
export type DirtyShop = {
  orders: string;
  customers: string;
  products: string;
  expected: Expected;
};

const DAY = 86_400_000;

// Sales roles give the agents something real to find.
type Product = { sku: string; name: string; price: number; stock: number; role?: Role };
type Role = "anchor" | "companion" | "falling" | "scarce";
const PRODUCTS: Product[] = [
  { sku: "SUK-01", name: 'Сукня "Літо" 100% льон; р. S/M', price: 1890_00, stock: 140, role: "anchor" },
  { sku: "POY-02", name: "Пояс шкіряний, чорний & коричневий", price: 490_00, stock: 220, role: "companion" },
  { sku: "KRM-05", name: "Крем №5 — 50 мл 🌿 (для обличчя)", price: 420_00, stock: 9, role: "scarce" },
  { sku: "KED-03", name: "Кеди <b>New</b> & Co", price: 2150_00, stock: 300, role: "falling" },
  { sku: "FUT-04", name: "Футболка <img src=x onerror=\"window.__xss=1\">", price: 650_00, stock: 410 },
  { sku: "SVI-06", name: "Свічка '; DROP TABLE orders;--", price: 310_00, stock: 260 },
  { sku: "CHA-07", name: '=HYPERLINK("http://evil.example";"Чай")', price: 180_00, stock: 500 },
  { sku: "SHA-08", name: "Шарф\nдворядкова назва", price: 560_00, stock: 180 },
  { sku: "OLI-09", name: "Олія «Сонях» 1/2 л, т. м. Ґанок’ї", price: 95_00, stock: 900 },
  { sku: "RYU-10", name: "Рюкзак\t20 л \\ міський", price: 1450_00, stock: 120 },
  { sku: "SHK-11", name: "Шкарпетки 3+1 (€/$/₴)", price: 120_00, stock: 1200 },
  { sku: "KAV-12", name: "Кава Ethiopia Yirgacheffe 250г, œuvre", price: 390_00, stock: 330 },
];
const FIRST = ["Олена", "Андрій", "Марія", "Іван", "Софія", "Дмитро", "Наталія", "Мар'яна", "Юрій", "Їванна"];
const LAST = ["Коваленко", "Шевченко", "Бондар", "Ткачук", "О'Коннор", "Мельник-Гай", "Лисенко", "Ґалаґан"];
const OPERATORS = ["50", "63", "66", "67", "68", "73", "93", "95", "96", "97", "98", "99"];

const PHONE_SPELLINGS: Record<string, (local: string) => string> = {
  "+380…": (d) => `+380${d}`,
  "099…": (d) => `0${d}`,
  "8099…": (d) => `80${d}`,
  "+38 (099) …": (d) => `+38 (0${d.slice(0, 2)}) ${d.slice(2, 5)}-${d.slice(5, 7)}-${d.slice(7)}`,
  "38 099 …": (d) => `38 0${d.slice(0, 2)} ${d.slice(2)}`,
};
const BAD_DATES = ["31.02.2026", "0000-00-00", "вчора", "45321", "2026-13-45", "", "01.01.2099"];
const SALE = ["Оплачено", "Виконано", "completed", "ДОСТАВЛЕНО", " paid "];

function randomFrom(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    chance: (p: number) => next() < p,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)],
  };
}
type Random = ReturnType<typeof randomFrom>;

const pad = (n: number) => String(n).padStart(2, "0");
const DATE_SPELLINGS: ((d: Date) => string)[] = [
  (d) => d.toISOString().replace(/\.\d+Z$/, "Z"),
  (d) => d.toISOString().slice(0, 10),
  (d) => `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)}.${d.getUTCFullYear()} 14:05`,
  (d) => `${d.getUTCDate()}/${d.getUTCMonth() + 1}/${d.getUTCFullYear()}`,
  (d) => `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)}.${pad(d.getUTCFullYear() % 100)}`,
];
const MONEY_SPELLINGS: ((cents: number) => string)[] = [
  (c) => (c / 100).toFixed(2),
  (c) => (c / 100).toFixed(2).replace(".", ","),
  (c) => `${(c / 100).toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+,)/g, " ")} грн`,
  (c) => (c / 100).toFixed(2).replace(/\B(?=(\d{3})+\.)/g, ","),
];

const cell = (value: string) => (/[";\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
/** Excel in Ukraine: BOM, semicolons, CRLF. */
const toCsv = (rows: string[][]) =>
  `\uFEFF${rows.map((r) => r.map(cell).join(";")).join("\r\n")}\r\n`;

type Buyer = {
  phone: string;
  email: string | null;
  name: string;
  consent: boolean;
  /** Days between purchases, and how long ago the last one was. */
  cycle: number;
  silentFor: number;
};

function makeBuyer(n: number, random: Random): Buyer {
  const gone = random.chance(0.35);
  const cycle = random.int(18, 60);
  return {
    phone: `${OPERATORS[n % OPERATORS.length]}${String(1_000_000 + n * 37).padStart(7, "0")}`,
    email: random.chance(0.2) ? null : `buyer${n}@example.test`,
    name: `${random.pick(FIRST)} ${random.pick(LAST)}`,
    consent: random.chance(0.6),
    cycle,
    silentFor: gone ? cycle * 3 + random.int(10, 60) : random.int(1, cycle),
  };
}

function basket(daysAgo: number, random: Random): { product: Product; quantity: number }[] {
  const by = (role: Role) => PRODUCTS.find((p) => p.role === role) as Product;
  if (random.chance(0.16)) {
    const pair = [{ product: by("anchor"), quantity: 1 }];
    if (random.chance(0.55)) pair.push({ product: by("companion"), quantity: 1 });
    return pair;
  }
  if (random.chance(0.12)) return [{ product: by("scarce"), quantity: random.int(1, 3) }];
  if (random.chance(daysAgo > 45 ? 0.2 : 0.02)) return [{ product: by("falling"), quantity: 1 }];
  const plain = PRODUCTS.filter((p) => !p.role);
  return [{ product: random.pick(plain), quantity: random.int(1, 4) }];
}

export function generateDirtyShop(options: { rows: number; seed: number; now: Date }): DirtyShop {
  const { rows: target, seed, now } = options;
  const random = randomFrom(seed);
  const rows: string[][] = [];
  const spellings: Record<string, number> = {};
  const rejected = { badDate: 0, negativeTotal: 0 };
  const customers = new Map<string, ExpectedCustomer>();
  const buyers: Buyer[] = [];
  const names = new Set<string>();
  let validOrders = 0;
  let refundedOrders = 0;
  let emptyEmailRows = 0;
  let number = 1000;
  // Noon today in UTC, so that a date without a time falls on the same day.
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 12);

  const addOrder = (buyer: Buyer, daysAgo: number) => {
    const items = basket(daysAgo, random).slice(0, target - rows.length);
    const total = items.reduce((sum, i) => sum + i.product.price * i.quantity, 0);
    const placed = new Date(today - daysAgo * DAY);
    const fault = random.chance(0.03) ? "badDate" : random.chance(0.03) ? "negativeTotal" : null;
    const outcome = random.chance(0.04) ? "refunded" : random.chance(0.05) ? "other" : "sale";
    const id = `№${++number}`;
    const date = fault === "badDate" ? random.pick(BAD_DATES) : random.pick(DATE_SPELLINGS)(placed);
    const money = random.pick(MONEY_SPELLINGS);
    const status = {
      refunded: "Повернено",
      other: random.pick(["Скасовано", "Нове"]),
      sale: random.pick(SALE),
    }[outcome];

    for (const { product, quantity } of items) {
      const spelling = random.pick(Object.keys(PHONE_SPELLINGS));
      const email = buyer.email && !random.chance(0.15) ? buyer.email : "";
      spellings[spelling] = (spellings[spelling] ?? 0) + 1;
      if (!email) emptyEmailRows++;
      rows.push([
        id,
        date,
        buyer.name,
        PHONE_SPELLINGS[spelling](buyer.phone),
        random.chance(0.1) ? email.toUpperCase() : email,
        product.name,
        product.sku,
        String(quantity),
        money(product.price),
        `${fault === "negativeTotal" ? "-" : ""}${money(total)}`,
        status,
      ]);
    }
    if (fault) return void rejected[fault]++;

    validOrders++;
    if (outcome === "refunded") refundedOrders++;
    items.forEach((i) => names.add(i.product.name));
    const phone = `+380${buyer.phone}`;
    const known = customers.get(phone) ?? {
      phone,
      email: null,
      orders: 0,
      spentCents: 0,
      lastOrderDay: "",
    };
    if (outcome === "sale") {
      known.orders++;
      known.spentCents += total;
      const day = placed.toISOString().slice(0, 10);
      if (day > known.lastOrderDay) known.lastOrderDay = day;
    }
    customers.set(phone, known);
  };

  while (rows.length < target) {
    const buyer = makeBuyer(buyers.length, random);
    buyers.push(buyer);
    const orders = random.int(1, 9);
    for (let n = 0; n < orders && rows.length < target; n++) {
      const daysAgo = buyer.silentFor + n * buyer.cycle;
      if (daysAgo < 540) addOrder(buyer, daysAgo);
    }
  }

  // The shop's client list knows every e-mail, also where the order lost it.
  for (const b of buyers) {
    const known = customers.get(`+380${b.phone}`);
    if (known) known.email = b.email;
  }
  const listed = buyers.filter((b) => customers.has(`+380${b.phone}`));

  return {
    orders: toCsv([
      // prettier-ignore
      ["№ замовлення", "Дата створення", "ПІБ", "Телефон покупця", "Ел. пошта", "Назва товару", "Артикул", "К-сть", "Ціна за одиницю", "Разом", "Статус"],
      ...rows,
    ]),
    customers: toCsv([
      ["ПІБ", "Моб. телефон", "Пошта", "Згода на розсилку"],
      ...listed.map((b) => [
        b.name,
        PHONE_SPELLINGS[random.pick(Object.keys(PHONE_SPELLINGS))](b.phone),
        b.email ?? "",
        b.consent ? "так" : "ні",
      ]),
    ]),
    products: toCsv([
      ["Назва", "Артикул", "Ціна", "Залишок"],
      ...PRODUCTS.map((p) => [p.name, p.sku, (p.price / 100).toFixed(2), String(p.stock)]),
    ]),
    expected: {
      rows: rows.length,
      validOrders,
      rejected,
      phoneSpellings: spellings,
      emptyEmailRows,
      refundedOrders,
      productNames: [...names],
      customers: [...customers.values()],
      consented: listed.filter((b) => b.consent).length,
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      rows: { type: "string", default: "10000" },
      seed: { type: "string", default: "7" },
      out: { type: "string", default: "e2e/.data" },
    },
  });
  const rows = Number(values.rows);
  const seed = Number(values.seed);
  if (!Number.isInteger(rows) || rows < 1 || !Number.isInteger(seed)) {
    console.error("--rows must be a positive whole number and --seed a whole number");
    process.exit(1);
  }
  const shop = generateDirtyShop({ rows, seed, now: new Date() });
  mkdirSync(values.out, { recursive: true });
  for (const name of ["orders", "customers", "products"] as const) {
    writeFileSync(join(values.out, `${name}.csv`), shop[name]);
  }
  writeFileSync(join(values.out, "expected.json"), JSON.stringify(shop.expected, null, 2));
  console.log(
    `${shop.expected.rows} rows, ${shop.expected.validOrders} valid orders, ${shop.expected.customers.length} customers -> ${values.out}`,
  );
}
