/** What a shop owner does in the browser. Only real screens, no shortcuts. */
import { expect, type Page } from "@playwright/test";
import { one } from "./db.ts";

export type Owner = { email: string; password: string; tenantId: string };

export async function signUpWithShop(page: Page, label: string): Promise<Owner> {
  const id = `${label}-${Date.now().toString(36)}`;
  const owner = { email: `${id}@example.test`, password: "Correct-horse-42" };
  await page.goto("/signup");
  // The server sends the form before React listens to it.
  await page.waitForLoadState("networkidle");
  await page.locator("#email").fill(owner.email);
  await page.locator("#password").fill(owner.password);
  await page.locator("form button[type=submit]").click();
  await page.waitForURL(/\/(dashboard|onboarding|brand)/);

  await page.goto("/onboarding");
  await page.locator("#biz-name").fill(`Магазин ${id}`);
  await page.getByRole("button", { name: "Створити бізнес" }).click();
  await page.waitForURL(/tenant=/);
  const { id: tenantId } = one<{ id: string }>(
    `SELECT t.id FROM tenants t JOIN auth.users u ON u.id = t.owner_user_id WHERE u.email = :'email'`,
    { email: owner.email },
  );
  return { ...owner, tenantId };
}

type FileKind = "Товари" | "Клієнти" | "Замовлення";

/** Opens the CSV wizard with a file; the check of its columns is on screen after this. */
export async function chooseImportFile(page: Page, kind: FileKind, name: string, csv: string) {
  await page.goto("/brand/integrations");
  await page
    .getByRole("heading", { name: "CSV / Excel файл" })
    .locator("xpath=ancestor::div[contains(@class,'group')][1]")
    .getByRole("button")
    .click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox").click();
  await page.getByRole("option", { name: kind }).click();
  await page
    .getByTestId("import-file")
    .setInputFiles({ name, mimeType: "text/csv", buffer: Buffer.from(csv) });
  await expect(dialog.getByText(/Зчитано|Можна записати/)).toBeVisible();
  return dialog;
}
