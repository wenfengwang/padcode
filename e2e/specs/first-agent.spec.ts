import * as NodeCrypto from "node:crypto";

import { expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();

test.use({ baseURL: stack.webUrl });

async function listedAgents(page: Page) {
  const response = await page.request.get(`${stack.apiUrl}/paddock/agents`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { data: { id: string; metadata: Record<string, unknown> }[] })
    .data;
}

test("a user without servers creates the first one from the home screen", async ({ page }) => {
  test.setTimeout(300_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL((url) => url.href.startsWith(stack.webUrl));
  expect(
    await listedAgents(page),
    "needs an account without agents: run with E2E_FIRST_AGENT=1 in a new E2E_RUN_DIR",
  ).toEqual([]);

  const settings = page.getByRole("region", { name: "Settings content" });
  await page.goto("/settings/connections");
  await expect(settings.getByText("No servers yet", { exact: true })).toBeVisible({
    timeout: 60_000,
  });
  await expect(page.getByText("No saved remote environments")).toHaveCount(0);

  const main = page.getByRole("main");
  const sidebar = page.getByRole("navigation", { name: "Sessions" });
  await page.goto("/");
  await expect(main.getByText("No servers yet", { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(main.getByText("Create a server to start your first session.")).toBeVisible();
  await expect(sidebar.getByText("No servers yet", { exact: true })).toBeVisible();
  await expect(page.getByText("t3 pair")).toHaveCount(0);
  await expect(page.getByText("Add pairing link")).toHaveCount(0);

  await page.goto("/usage");
  await expect(page.getByText("Create a server to see usage.")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("Connect an environment to see usage.")).toHaveCount(0);
  await page.goto("/");
  await expect(main.getByText("No servers yet", { exact: true })).toBeVisible({ timeout: 60_000 });

  await sidebar.getByRole("button", { name: "Manage servers" }).click();
  await expect(page).toHaveURL(/\/settings\/connections/);
  await expect(settings.getByRole("button", { name: "New server" })).toBeVisible();
  await expect(page.getByText("Connect an environment")).toHaveCount(0);
  await page.goto("/");

  const name = `rb-338-first-${NodeCrypto.randomUUID().slice(0, 8)}`;
  await main.getByRole("button", { name: "New server" }).click();
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Add", exact: true }).click();
  try {
    await expect(page).toHaveURL(/\/draft\//, { timeout: 120_000 });
    await expect(page.getByRole("textbox", { name: "Message New session" })).toBeVisible();
    await expect(page.getByText("No servers yet", { exact: true })).toHaveCount(0);
    expect((await listedAgents(page)).map((agent) => agent.metadata.name)).toEqual([name]);
  } finally {
    for (const agent of await listedAgents(page)) {
      if (agent.metadata.name === name)
        await page.request.delete(`${stack.apiUrl}/paddock/agents/${agent.id}`);
    }
  }
});
