import { expect, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();

test.use({ baseURL: stack.webUrl });
test.setTimeout(180_000);

test("Login with Paddock sends a user without a grant to the console and back into the app", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Sign in with Paddock" }).click({ timeout: 60_000 });
  await expect(page.getByRole("heading", { name: "Authorize Padcode" })).toBeVisible();
  expect(new URL(page.url()).searchParams.get("return_to")).toBe(
    `${stack.apiUrl}/auth/paddock/continue`,
  );

  const agents = page.waitForResponse(
    (response) => response.url() === `${stack.apiUrl}/paddock/agents`,
  );
  await page.getByRole("button", { name: /^Grant / }).click();
  await expect(page).toHaveURL((url) => url.href.startsWith(stack.webUrl));
  expect((await agents).status()).toBe(200);
  await expect(page.getByRole("combobox", { name: "Search threads" })).toBeVisible({
    timeout: 60_000,
  });

  const me = await page.request.get(`${stack.apiUrl}/me`);
  expect(me.status()).toBe(200);
  expect(await me.json()).toMatchObject({
    userId: "user_e2e",
    paddockBaseUrl: `${stack.paddockUrl}/v1`,
  });
});
