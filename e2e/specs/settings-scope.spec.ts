import { expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const agentName = "rb-e2e-settings-scope";

test.use({ baseURL: stack.webUrl });

async function signIn(page: Page): Promise<string> {
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const listed = await page.request.get(`${stack.apiUrl}/paddock/agents`);
  expect(listed.status()).toBe(200);
  const { data } = (await listed.json()) as {
    data: { id: string; metadata: Record<string, unknown> }[];
  };
  const existing = data.find((agent) => agent.metadata.name === agentName);
  if (existing) return existing.id;
  const created = await page.request.post(`${stack.apiUrl}/paddock/agents`, {
    data: { name: agentName },
  });
  expect(created.status()).toBe(200);
  return ((await created.json()) as { id: string }).id;
}

test("settings list the user's agent as a scope, and pages opened for it with ?machine= grey out T3-only flows", async ({
  page,
}) => {
  test.setTimeout(300_000);
  const agentId = await signIn(page);

  await page.goto("/settings/threads");
  const environmentScope = page.getByRole("button", { name: /^Server scope:/ });
  await expect(environmentScope).toBeVisible({ timeout: 60_000 });
  await environmentScope.click();
  await expect(page.getByRole("menuitemradio", { name: new RegExp(agentName) })).toBeVisible();
  await page.keyboard.press("Escape");

  const modelRow = page.locator("#default-model");
  await expect(modelRow).toContainText(/claude-(opus|sonnet|haiku)-5-5/, { timeout: 60_000 });
  await expect(modelRow).not.toContainText("No providers available");

  await page.goto(`/settings/providers?machine=${agentId}`);
  await expect(page.getByRole("button", { name: `Server scope: ${agentName}` })).toBeVisible({
    timeout: 60_000,
  });
  await expect(page.getByText(/to set up its providers/)).toHaveCount(0);

  await page.goto(`/settings/source-control?machine=${agentId}`);
  await expect(page.getByRole("button", { name: `Server scope: ${agentName}` })).toBeVisible({
    timeout: 60_000,
  });
  await expect(page.getByRole("heading", { name: "Repositories" })).toBeVisible();
  await expect(page.getByText(/Connect an environment to inspect/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Rescan server environment" })).toHaveCount(0);

  await page.goto(`/settings/secrets?machine=${agentId}`);
  await expect(page.getByRole("button", { name: `Server scope: ${agentName}` })).toBeVisible({
    timeout: 60_000,
  });
  await expect(page.getByText(/Connect an environment to manage the secret providers/)).toHaveCount(
    0,
  );

  await page.goto(`/settings/worktrees?machine=${agentId}`);
  await expect(page.getByRole("textbox", { name: "Worktree location" })).toBeVisible({
    timeout: 60_000,
  });
  await expect(page.getByRole("switch", { name: "Delete merged worktrees" })).toBeVisible();
  await expect(page.getByText(/Update the selected/)).toHaveCount(0);

  await page.goto(`/settings/maintenance?machine=${agentId}`);
  await expect(page.getByRole("switch", { name: "Delete old rotated logs" })).toBeVisible({
    timeout: 60_000,
  });
  await expect(page.getByText(/Update the selected/)).toHaveCount(0);

  await page.goto(`/settings/scheduled-tasks?machine=${agentId}`);
  await expect(page.getByRole("button", { name: `Server scope: ${agentName}` })).toBeVisible({
    timeout: 60_000,
  });
  const newTask = page.getByRole("button", { name: "New task" });
  await expect(newTask).toBeEnabled({ timeout: 60_000 });
  await newTask.click();
  const editor = page.getByRole("dialog", { name: "New task" });
  await expect(editor.getByLabel("Runs on")).toHaveText(agentName);
  await page.keyboard.press("Escape");
  await expect(editor).toHaveCount(0);
});
