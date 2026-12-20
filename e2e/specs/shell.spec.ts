import { expect, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();

test.use({ baseURL: stack.webUrl });

test("signed-out browser sees the sign-in gate", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Sign in required" })).toBeVisible({
    timeout: 60_000,
  });
  await expect(page.getByRole("button", { name: "Sign in with Paddock" })).toBeVisible();
});

test("dev sign-in opens the app shell with agents from the API", async ({ page }) => {
  const agents = page.waitForResponse(
    (response) => response.url() === `${stack.apiUrl}/paddock/agents`,
  );
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL((url) => url.href.startsWith(stack.webUrl));
  expect((await agents).status()).toBe(200);
  await expect(page.getByRole("combobox", { name: "Search sessions" })).toBeVisible({
    timeout: 60_000,
  });
  await expect(page.getByRole("heading", { name: "Sign in required" })).toHaveCount(0);
});
