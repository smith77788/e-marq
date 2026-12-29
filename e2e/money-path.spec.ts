/** The critical path of money, as one owner walks it. Each step needs the one before. */
import { expect, test, type Page } from "@playwright/test";
import { generateDirtyShop } from "../scripts/generate-dirty-csv.ts";
import { one, sql } from "./support/db.ts";
import { chooseImportFile, signUpWithShop, type Owner } from "./support/owner.ts";

test.describe.configure({ mode: "serial" });

const shop = generateDirtyShop({ rows: 10_000, seed: 7, now: new Date() });
const { expected } = shop;
const uk = (n: number) => n.toLocaleString("uk-UA");

let page: Page;
let owner: Owner;
const pageErrors: string[] = [];

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  page.on("pageerror", (e) => pageErrors.push(e.message));
  owner = await signUpWithShop(page, "money");
});
test.afterAll(async () => page.close());

test("1. a dirty CSV of 10,000 rows becomes clean customers, orders and segments", async () => {
  await test.step("products", async () => {
    const dialog = await chooseImportFile(page, "Товари", "products.csv", shop.products);
    await dialog.getByRole("button", { name: "Запустити імпорт" }).click();
    await expect(dialog.getByText("Готово!")).toBeVisible();
  });

  await test.step("client list with consents", async () => {
    await chooseImportFile(page, "Клієнти", "customers.csv", shop.customers);
    await page.getByTestId("history-import-start").click();
    await expect(page.getByTestId("history-import-imported")).toHaveText(
      uk(expected.customers.length),
    );
  });

  await test.step("orders", async () => {
    expect(shop.orders.length, "the file really is big").toBeGreaterThan(1_000_000);
    const dialog = await chooseImportFile(page, "Замовлення", "orders.csv", shop.orders);
    await expect(dialog).toContainText(`Рядків у файлі: ${uk(10_000)}`);
    await page.getByTestId("history-import-start").click();
    await expect(page.getByTestId("history-import-imported")).toHaveText(
      uk(expected.validOrders),
      { timeout: 90_000 },
    );
    await expect(page.getByTestId("history-import-failed")).toHaveText(
      uk(expected.rejected.badDate + expected.rejected.negativeTotal),
    );
  });

  await test.step("the database holds exactly what the shop sold", async () => {
    const v = { t: owner.tenantId };
    expect(
      one(
        `SELECT count(*)::int AS orders, count(*) FILTER (WHERE status = 'refunded')::int AS refunded,
                min(total_cents) >= 0 AS no_negative, max(created_at) <= now() + interval '1 day' AS no_future,
                count(*) FILTER (WHERE created_at > now() - interval '5 minutes')::int AS dated_by_import
           FROM orders WHERE tenant_id = :'t'`,
        v,
      ),
    ).toEqual({
      orders: expected.validOrders,
      refunded: expected.refundedOrders,
      no_negative: true,
      no_future: true,
      dated_by_import: 0,
    });
    expect(
      sql(`SELECT DISTINCT product_name AS n FROM order_items WHERE tenant_id = :'t'`, v)
        .map((r) => (r as { n: string }).n)
        .sort(),
    ).toEqual([...expected.productNames].sort());

    const customers = sql(
      `SELECT phone, email, total_orders AS orders, total_spent_cents::bigint AS "spentCents",
              coalesce(to_char(last_order_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'), '') AS "lastOrderDay"
         FROM customers WHERE tenant_id = :'t'`,
      v,
    );
    const byPhone = (a: unknown, b: unknown) =>
      (a as { phone: string }).phone.localeCompare((b as { phone: string }).phone);
    expect(customers.sort(byPhone)).toEqual([...expected.customers].sort(byPhone));
  });
});

test("nothing broke or ran a script from the file on the way", async () => {
  expect(await page.evaluate(() => "__xss" in window)).toBe(false);
  expect(pageErrors).toEqual([]);
});
