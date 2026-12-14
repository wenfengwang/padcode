import { expect, test } from "@playwright/test";

import { readStack } from "./stack.ts";

test.use({ baseURL: readStack().webUrl });

test("web app shell loads", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveTitle(/Padcode/);
  await expect(page.locator("#root > *").first()).toBeVisible();
});
