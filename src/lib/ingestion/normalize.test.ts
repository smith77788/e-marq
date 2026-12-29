import { describe, expect, it } from "vitest";
import {
  dateOrderHint,
  normalizeCustomer,
  normalizeOrder,
  normalizePhone,
  parseDate,
  parseMoney,
  type NormalizeOptions,
  type RawRow,
} from "./normalize";

const options: NormalizeOptions = {
  dateOrder: "dmy",
  defaultCurrency: "UAH",
  statusMap: {},
  now: new Date("2026-06-01T00:00:00Z"),
};
const order = (...rows: RawRow[]) => normalizeOrder(rows, options);
const base = { externalId: "1", placedAt: "2026-01-05", total: "100", email: "a@b.co" };

it.each([
  ["1 200,50 грн", 120050],
  ["1\u00A0200.5", 120050],
  ["1,234.56", 123456],
  ["1.234,56 €", 123456],
  ["1,234", 123400],
  ["1,234,567", 123456700],
  ["12,5", 1250],
  ["99.995", 10000],
  ["19.99", 1999],
  ["₴0", 0],
  ["100 грн.", 10000],
])("parseMoney %s", (raw, cents) => expect(parseMoney(raw)).toBe(cents));

it.each(["", "abc", "-5", "12abc", "1.2.3", "12,34,5", "99999999999"])(
  "parseMoney rejects %j",
  (raw) => expect(parseMoney(raw)).toBeNull(),
);

it.each([
  ["2024-01-05", "2024-01-05T12:00:00.000Z"],
  ["2024-01-05 10:22:33 +0200", "2024-01-05T08:22:33.000Z"],
  ["2024-01-05T10:22:33.123Z", "2024-01-05T10:22:33.000Z"],
  ["05.01.2024 9:07", "2024-01-05T09:07:00.000Z"],
  ["5/1/24", "2024-01-05T12:00:00.000Z"],
])("parseDate %s", (raw, iso) => expect(parseDate(raw, "dmy")?.toISOString()).toBe(iso));

it("reads slashes in the order of the file but dots always day first", () => {
  expect(parseDate("05/06/2024 1:30 PM", "mdy")?.toISOString()).toBe("2024-05-06T13:30:00.000Z");
  expect(parseDate("05.06.2024", "mdy")?.toISOString()).toBe("2024-06-05T12:00:00.000Z");
  expect([
    dateOrderHint("13/01/2024"),
    dateOrderHint("01/13/2024"),
    dateOrderHint("01/02/2024"),
  ]).toEqual(["dmy", "mdy", null]);
});

it.each(["31.02.2024", "2024-13-01", "вчора", "45000", "2024-01-05 25:00"])(
  "parseDate rejects %s",
  (raw) => expect(parseDate(raw, "dmy")).toBeNull(),
);

it("brings every spelling of a phone to one form", () => {
  const forms = [
    "+380 (99) 123-45-67",
    "099 123 45 67",
    "80991234567",
    "380991234567",
    "991234567",
    "00380991234567",
  ];
  expect(new Set(forms.map(normalizePhone))).toEqual(new Set(["+380991234567"]));
  expect([
    normalizePhone("3.80671E+11"),
    normalizePhone("123"),
    normalizePhone("+48 601 234 567"),
  ]).toEqual([null, null, "+48601234567"]);
});

describe("normalizeOrder", () => {
  it("joins the rows of one order as Shopify exports them", () => {
    const result = order(
      {
        ...base,
        total: "350.00",
        productName: "Сукня",
        sku: "D1",
        quantity: "1",
        unitPrice: "150",
      },
      { externalId: "1", productName: "Пояс", quantity: "2", unitPrice: "100" },
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        totalCents: 35000,
        subtotalCents: 35000,
        status: "paid",
        items: [
          { name: "Сукня", sku: "D1", quantity: 1, unitPriceCents: 15000 },
          { name: "Пояс", sku: null, quantity: 2, unitPriceCents: 10000 },
        ],
      },
    });
  });

  it.each<[string, RawRow, string]>([
    ["unreadable date", { ...base, placedAt: "колись" }, "не вдалося прочитати дату"],
    ["missing date", { ...base, placedAt: "" }, "немає дати"],
    ["future date", { ...base, placedAt: "2030-01-01" }, "неможлива дата"],
    ["unknown status", { ...base, status: "Чекає Марину" }, "невідомий статус"],
    ["negative total", { ...base, total: "-100" }, "відʼємна сума"],
    ["text total", { ...base, total: "сто" }, "не вдалося прочитати суму"],
    [
      "fractional quantity",
      { ...base, productName: "Сир", quantity: "0,5" },
      "має бути цілим числом",
    ],
    ["no total and no items", { ...base, total: "" }, "немає суми"],
    ["unknown currency", { ...base, currency: "тугрики" }, "невідома валюта"],
  ])("rejects %s with a reason", (_name, row, message) => {
    const result = order(row);
    expect(result.ok ? "accepted" : result.message).toContain(message);
  });

  it("spots line totals mapped as the order total", () => {
    const result = order({ ...base, total: "150" }, { ...base, total: "200" });
    expect(result.ok ? "accepted" : result.message).toContain("різні суми");
  });

  it("uses the store's own status names, and is not fooled by object keys", () => {
    const own = normalizeOrder([{ ...base, status: "Чекає_Марину" }], {
      ...options,
      statusMap: { "чекає марину": "pending" },
    });
    expect(own).toMatchObject({ ok: true, value: { status: "pending" } });
    expect(order({ ...base, status: "constructor" }).ok).toBe(false);
  });

  it("keeps an order whose contacts are unreadable and says so", () => {
    const result = order({ ...base, email: "нема", phone: "1" });
    expect(result).toMatchObject({ ok: true, value: { customer: { email: null, phone: null } } });
    expect(result.ok && result.warnings).toHaveLength(3);
  });
});

it("never treats missing or unclear consent as consent", () => {
  const consent = (raw?: string) => {
    const r = normalizeCustomer({ email: "A@B.co", consentMarketing: raw });
    return r.ok && [r.value.email, r.value.consentMarketing];
  };
  expect([consent("так"), consent("no"), consent("мабуть"), consent()]).toEqual([
    ["a@b.co", true],
    ["a@b.co", false],
    ["a@b.co", null],
    ["a@b.co", null],
  ]);
  expect(normalizeCustomer({ name: "Без контактів" }).ok).toBe(false);
});
