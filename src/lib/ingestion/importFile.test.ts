import { expect, it, vi } from "vitest";
import * as XLSX from "xlsx";
import { mappingProblems, suggestMapping } from "./fields";
import { checkFile, excelToCsv, importFile, openFile, type Send } from "./importFile";
import { MAX_BATCH_ROWS, ingestionRequestSchema, type IngestionRequest } from "./protocol";

const fileOf = (csv: string, name = "orders.csv") => openFile(new File([csv], name));
const options = { dateOrder: "dmy", defaultCurrency: "UAH", statusMap: {} } as const;
const JOB = "00000000-0000-4000-8000-000000000001";
const TENANT = "00000000-0000-4000-8000-000000000002";

function fakeServer(failOnBatch?: number) {
  const requests: IngestionRequest[] = [];
  let imported = 0;
  const send: Send = async (request) => {
    requests.push(ingestionRequestSchema.parse(request)); // the real server schema
    if (request.action === "batch") {
      if (request.batchNo === failOnBatch) return { ok: false, error: "database down" };
      imported += request.groups.length;
    }
    return { ok: true, jobId: JOB, imported, failed: 0, errors: [] };
  };
  return { requests, send };
}

it.each([
  [
    "Shopify",
    [
      "Name",
      "Email",
      "Financial Status",
      "Paid at",
      "Currency",
      "Total",
      "Lineitem quantity",
      "Lineitem name",
      "Lineitem price",
      "Lineitem sku",
      "Billing Name",
      "Phone",
    ],
    {
      externalId: "Name",
      email: "Email",
      status: "Financial Status",
      placedAt: "Paid at",
      total: "Total",
      quantity: "Lineitem quantity",
      productName: "Lineitem name",
      unitPrice: "Lineitem price",
      sku: "Lineitem sku",
      customerName: "Billing Name",
      phone: "Phone",
    },
  ],
  [
    "Ukrainian CRM",
    [
      "№",
      "Дата створення",
      "Покупець",
      "Номер телефону",
      "Назва товару",
      "К-сть",
      "Ціна",
      "Сума замовлення",
      "Статус",
    ],
    {
      externalId: "№",
      placedAt: "Дата створення",
      customerName: "Покупець",
      phone: "Номер телефону",
      productName: "Назва товару",
      quantity: "К-сть",
      unitPrice: "Ціна",
      total: "Сума замовлення",
      status: "Статус",
    },
  ],
])("recognises the columns of a %s export", (_name, headers, expected) => {
  const mapping = suggestMapping(headers, "orders");
  expect(mapping).toMatchObject(expected);
  expect(mappingProblems(mapping, headers, "orders")).toEqual([]);
});

it("reports what is missing in a mapping", () => {
  expect(mappingProblems({ externalId: "a", placedAt: "a" }, ["a"], "orders")).toEqual([
    "Виберіть колонку із сумою замовлення або з ціною товару.",
    "Колонку вибрано двічі: a.",
  ]);
});

it("checks the whole file before import and finds its date order", async () => {
  const file = await fileOf(
    "id,date,total,status\n1,01/02/2024,10,paid\n2,01/25/2024,20,Новинка\n3,bad,30,paid\n1,01/26/2024,5,paid\n",
  );
  const mapping = { externalId: "id", placedAt: "date", total: "total", status: "status" };
  const check = await checkFile(file, "orders", mapping, {}, null);
  expect(check).toMatchObject({
    records: 4,
    valid: 1,
    issueCount: 3,
    dateOrder: "mdy",
    dateOrderIsGuess: false,
    unknownStatuses: [{ status: "новинка", count: 1 }],
  });
  expect(check.issues.map((i) => i.row)).toEqual([3, 4, 5]);
  expect(check.issues[2].message).toContain("не поруч");

  const mixed = await fileOf("id,date,total\n1,25/01/2024,1\n2,01/25/2024,1\n");
  await expect(checkFile(mixed, "orders", mapping, {}, null)).rejects.toThrow(
    "змішані формати дат",
  );
});

it("sends consecutive batches and never cuts an order in two", async () => {
  const rows = Array.from(
    { length: 1500 },
    (_, i) => `${i},2024-01-05,Товар ${i},1,10\n${i},2024-01-05,Пояс,1,5\n`,
  );
  const file = await fileOf(`id,date,product,qty,price\n${rows.join("")}`);
  const { requests, send } = fakeServer();
  const result = await importFile({
    file,
    kind: "orders",
    tenantId: TENANT,
    source: "csv",
    options,
    send,
    mapping: {
      externalId: "id",
      placedAt: "date",
      productName: "product",
      quantity: "qty",
      unitPrice: "price",
    },
  });
  expect(result.imported).toBe(1500);
  const batches = requests.flatMap((r) => (r.action === "batch" ? [r] : []));
  expect(batches.map((b) => b.batchNo)).toEqual([1, 2, 3]);
  for (const b of batches) {
    expect(b.groups.every((g) => g.rows.length === 2)).toBe(true);
    expect(b.groups.length * 2).toBeLessThanOrEqual(MAX_BATCH_ROWS);
  }
  expect(requests.at(-1)?.action).toBe("finish");
});

it("closes the job as failed when a batch cannot be written", async () => {
  const rows = Array.from({ length: 2500 }, (_, i) => `u${i}@x.co\n`).join("");
  const file = await fileOf(`email\n${rows}`);
  const { requests, send } = fakeServer(2);
  const onProgress = vi.fn();
  await expect(
    importFile({
      file,
      kind: "customers",
      mapping: { email: "email" },
      tenantId: TENANT,
      source: "csv",
      options,
      send,
      onProgress,
    }),
  ).rejects.toThrow("database down");
  expect(onProgress).toHaveBeenCalledTimes(1);
  expect(requests.at(-1)).toMatchObject({ action: "finish", error: "database down" });
});

it("reads stored Excel values, not their display format", async () => {
  const sheet = XLSX.utils.aoa_to_sheet([["Дата", "Сума", "Телефон"]]);
  sheet.A2 = { t: "n", v: 45296, z: "m/d/yy" }; // 2024-01-05
  sheet.B2 = { t: "n", v: 1234.5, z: "#,##0" };
  sheet.C2 = { t: "n", v: 380991234567, z: "0.00E+00" };
  sheet["!ref"] = "A1:C2";
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, "1");
  const csv = await excelToCsv(
    XLSX.write(book, { type: "array", bookType: "xlsx" }) as ArrayBuffer,
  );
  expect(csv.trim()).toBe("Дата,Сума,Телефон\n2024-01-05 00:00:00,1234.5,380991234567");
});
