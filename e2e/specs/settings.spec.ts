import { type Browser, expect, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();

test.setTimeout(180_000);

async function signedInPage(browser: Browser) {
  const context = await browser.newContext({ baseURL: stack.webUrl });
  const page = await context.newPage();
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL((url) => url.href.startsWith(stack.webUrl));
  return { context, page };
}

test("signs out from Sharing & access with only agents", async ({ browser }) => {
  const { context, page } = await signedInPage(browser);
  await page.goto("/settings/access");
  const account = page.getByText("Signed in with Paddock");
  await expect(account).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("button", { name: "Sign in with Paddock" })).toBeVisible({
    timeout: 60_000,
  });
  await context.close();
});

test("a setting changed in one browser applies in another through /events", async ({ browser }) => {
  const first = await signedInPage(browser);
  const second = await signedInPage(browser);
  await first.page.goto("/settings/appearance");
  await second.page.goto("/settings/appearance");
  const firstSwitch = first.page.getByRole("switch", { name: "Render math" });
  const secondSwitch = second.page.getByRole("switch", { name: "Render math" });
  await expect(firstSwitch).toBeVisible({ timeout: 60_000 });
  await expect(secondSwitch).toBeVisible({ timeout: 60_000 });
  const before = (await secondSwitch.getAttribute("aria-checked")) === "true";

  await firstSwitch.click();
  await expect(firstSwitch).toHaveAttribute("aria-checked", String(!before));
  await expect(secondSwitch).toHaveAttribute("aria-checked", String(!before), { timeout: 15_000 });

  await second.page.reload();
  await expect(second.page.getByRole("switch", { name: "Render math" })).toHaveAttribute(
    "aria-checked",
    String(!before),
    { timeout: 60_000 },
  );

  await firstSwitch.click();
  await expect(second.page.getByRole("switch", { name: "Render math" })).toHaveAttribute(
    "aria-checked",
    String(before),
    { timeout: 15_000 },
  );
  await first.context.close();
  await second.context.close();
});
