import { expect, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();

test.use({ baseURL: stack.webUrl });
test.setTimeout(180_000);

test("Login with Paddock asks for a project grant, then opens the app shell", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Sign in with Paddock" }).click({ timeout: 60_000 });
  await expect(page.getByRole("heading", { name: "Pick a project for Padcode" })).toBeVisible();

  await page.getByRole("link", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Pick a project for Padcode" })).toBeVisible();

  const consolePage = context.waitForEvent("page");
  await page.getByRole("link", { name: "Pick one for Padcode in the Paddock console" }).click();
  const grant = await consolePage;
  await grant.getByRole("button", { name: /^Grant / }).click();
  await expect(grant.getByText("You can return to Padcode.")).toBeVisible();
  await grant.close();

  const agents = page.waitForResponse(
    (response) => response.url() === `${stack.apiUrl}/paddock/agents`,
  );
  await page.getByRole("link", { name: "Continue" }).click();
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
