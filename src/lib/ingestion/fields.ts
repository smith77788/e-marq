/** Fields a store file can be mapped to, and guessing that mapping from headers. */
export type ImportKind = "customers" | "orders";

type FieldDef = { id: string; label: string; required?: boolean; synonyms: string[] };

export const IMPORT_FIELDS = {
  orders: [
    {
      id: "externalId",
      label: "Номер замовлення",
      required: true,
      synonyms: [
        "номер замовлення",
        "номер заказа",
        "№ замовлення",
        "№ заказа",
        "замовлення",
        "заказ",
        "order id",
        "order number",
        "order",
        "id замовлення",
        "id заказа",
        "номер",
        "number",
        "№",
        "id",
        "name",
      ],
    },
    {
      id: "placedAt",
      label: "Дата замовлення",
      required: true,
      synonyms: [
        "дата замовлення",
        "дата заказа",
        "дата створення",
        "дата создания",
        "order date",
        "created at",
        "date created",
        "дата",
        "date",
        "created",
        "створено",
        "paid at",
      ],
    },
    {
      id: "total",
      label: "Сума замовлення",
      synonyms: [
        "сума замовлення",
        "сумма заказа",
        "загальна сума",
        "общая сумма",
        "order total",
        "total price",
        "grand total",
        "total",
        "разом",
        "итого",
        "всього",
        "сума",
        "сумма",
        "amount",
      ],
    },
    { id: "currency", label: "Валюта", synonyms: ["валюта", "currency"] },
    {
      id: "status",
      label: "Статус",
      synonyms: [
        "статус замовлення",
        "статус заказа",
        "order status",
        "financial status",
        "статус оплати",
        "статус оплаты",
        "payment status",
        "статус",
        "status",
        "стан",
      ],
    },
    {
      id: "email",
      label: "Email клієнта",
      synonyms: [
        "email клієнта",
        "customer email",
        "billing email",
        "email",
        "e-mail",
        "пошта",
        "почта",
        "ел. пошта",
      ],
    },
    {
      id: "phone",
      label: "Телефон клієнта",
      synonyms: [
        "телефон клієнта",
        "номер телефону",
        "номер телефона",
        "телефон покупця",
        "customer phone",
        "billing phone",
        "телефон",
        "phone",
        "тел",
        "mobile",
        "моб. телефон",
      ],
    },
    {
      id: "customerName",
      label: "Імʼя клієнта",
      synonyms: [
        "імя клієнта",
        "піб",
        "фио",
        "клієнт",
        "клиент",
        "покупець",
        "покупатель",
        "отримувач",
        "получатель",
        "customer name",
        "billing name",
        "customer",
        "full name",
      ],
    },
    {
      id: "productName",
      label: "Назва товару",
      synonyms: [
        "назва товару",
        "название товара",
        "lineitem name",
        "product name",
        "item name",
        "товар",
        "товари",
        "product",
        "item",
      ],
    },
    {
      id: "sku",
      label: "Артикул / SKU",
      synonyms: ["артикул", "sku", "lineitem sku", "product sku", "код товару", "код товара"],
    },
    {
      id: "quantity",
      label: "Кількість",
      synonyms: [
        "кількість",
        "количество",
        "к-сть",
        "кол-во",
        "lineitem quantity",
        "quantity",
        "qty",
      ],
    },
    {
      id: "unitPrice",
      label: "Ціна за одиницю",
      synonyms: [
        "ціна за одиницю",
        "цена за единицу",
        "lineitem price",
        "unit price",
        "item price",
        "ціна товару",
        "цена товара",
        "ціна",
        "цена",
        "price",
      ],
    },
  ],
  customers: [
    {
      id: "name",
      label: "Імʼя клієнта",
      synonyms: [
        "піб",
        "фио",
        "повне імя",
        "full name",
        "customer name",
        "клієнт",
        "клиент",
        "імя",
        "имя",
        "name",
        "customer",
      ],
    },
    {
      id: "email",
      label: "Email",
      synonyms: ["email", "e-mail", "ел. пошта", "пошта", "почта", "mail"],
    },
    {
      id: "phone",
      label: "Телефон",
      synonyms: ["телефон", "моб. телефон", "phone", "mobile", "тел", "номер телефону"],
    },
    {
      id: "externalId",
      label: "Код клієнта",
      synonyms: [
        "код клієнта",
        "код клиента",
        "id клієнта",
        "id клиента",
        "customer id",
        "id",
        "код",
      ],
    },
    { id: "telegramUsername", label: "Telegram", synonyms: ["telegram", "телеграм", "tg"] },
    {
      id: "consentMarketing",
      label: "Згода на розсилку",
      synonyms: [
        "згода на розсилку",
        "согласие на рассылку",
        "accepts email marketing",
        "accepts marketing",
        "marketing consent",
        "підписка",
        "подписка",
        "subscribed",
      ],
    },
  ],
} as const satisfies Record<ImportKind, readonly FieldDef[]>;

export type OrderField = (typeof IMPORT_FIELDS)["orders"][number]["id"];
export type CustomerField = (typeof IMPORT_FIELDS)["customers"][number]["id"];
/** field id -> column header */
export type Mapping = Record<string, string>;

export function fieldsOf(kind: ImportKind): readonly FieldDef[] {
  return IMPORT_FIELDS[kind];
}

const canonical = (s: string) =>
  s
    .toLowerCase()
    .replace(/['ʼ’`"]/g, "")
    .replace(/[_\s]+/g, " ")
    .trim();

/**
 * Exact synonym matches are assigned first, then whole-word matches. Each
 * column is used once, so "Номер телефону" never becomes the order number.
 */
export function suggestMapping(headers: string[], kind: ImportKind): Mapping {
  const mapping: Mapping = {};
  const free = new Map(headers.map((h) => [h, canonical(h)]));
  const fields = fieldsOf(kind);
  const assign = (matches: (header: string, synonym: string) => boolean) => {
    const candidates = fields
      .filter((f) => !mapping[f.id])
      .flatMap((f) => f.synonyms.map((s, rank) => ({ id: f.id, synonym: canonical(s), rank })))
      .sort((a, b) => b.synonym.length - a.synonym.length || a.rank - b.rank);
    for (const c of candidates) {
      if (mapping[c.id]) continue;
      for (const [header, name] of free) {
        if (!matches(name, c.synonym)) continue;
        mapping[c.id] = header;
        free.delete(header);
        break;
      }
    }
  };
  assign((h, s) => h === s);
  // Short generic words ("id", "name", "№") are only trusted as exact matches.
  assign((h, s) => s.length >= 5 && ` ${h.replace(/[.,:;()/-]/g, " ")} `.includes(` ${s} `));
  return mapping;
}

/** Problems that make the mapping unusable; empty when it is fine. */
export function mappingProblems(mapping: Mapping, headers: string[], kind: ImportKind): string[] {
  const problems: string[] = [];
  const mapped = (id: string) => Boolean(mapping[id]);
  for (const f of fieldsOf(kind)) {
    if (f.required && !mapped(f.id)) problems.push(`Виберіть колонку для поля «${f.label}».`);
  }
  if (kind === "orders" && !mapped("total") && !mapped("unitPrice")) {
    problems.push("Виберіть колонку із сумою замовлення або з ціною товару.");
  }
  if (kind === "customers" && !mapped("email") && !mapped("phone") && !mapped("externalId")) {
    problems.push("Потрібна хоча б одна колонка: email, телефон або код клієнта.");
  }
  const used = Object.values(mapping).filter(Boolean);
  const twice = [...new Set(used.filter((c, i) => used.indexOf(c) !== i))];
  if (twice.length) problems.push(`Колонку вибрано двічі: ${twice.join(", ")}.`);
  const unknown = used.filter((c) => !headers.includes(c));
  if (unknown.length) problems.push(`У файлі немає колонки: ${unknown.join(", ")}.`);
  return problems;
}
