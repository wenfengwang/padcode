import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const workspace = "/home/user/workspace";
const names = ["rb-w2a-g05-a", "rb-w2a-g05-b"] as const;

test.use({ baseURL: stack.webUrl });

async function exec(request: APIRequestContext, agentId: string, script: string) {
  const response = await request.post(`${stack.paddockUrl}/v1/agents/${agentId}/exec`, {
    headers: { authorization: `Bearer ${credential}` },
    data: { command: ["sh", "-c", script], cwd: workspace },
    timeout: 180_000,
  });
  expect(response.ok(), await response.text()).toBe(true);
  const result = (await response.json()) as { exitCode: number; stderr: string };
  expect(result.exitCode, result.stderr).toBe(0);
}

async function seedAgent(page: Page, name: string): Promise<string> {
  const listed = await page.request.get(`${stack.apiUrl}/paddock/agents`);
  expect(listed.status()).toBe(200);
  const { data } = (await listed.json()) as {
    data: { id: string; metadata: Record<string, unknown> }[];
  };
  const existing = data.find((agent) => agent.metadata.name === name);
  if (existing) return existing.id;
  const created = await page.request.post(`${stack.apiUrl}/paddock/agents`, { data: { name } });
  expect(created.status()).toBe(200);
  return ((await created.json()) as { id: string }).id;
}

async function openLink(page: Page, prompt: string) {
  await page.goto(`/new?${new URLSearchParams({ prompt }).toString()}`);
  const choice = page.getByText("Which server should open this link?");
  const editor = page.locator('[contenteditable="true"]').first();
  await expect(choice.or(editor)).toBeVisible({ timeout: 180_000 });
  return choice;
}

test("a draft in a workspace on two agents stays on the agent the user picked, with automatic machine choice turned on", async ({
  page,
  request,
}) => {
  test.setTimeout(480_000);
  await page.addInitScript(() => {
    localStorage.setItem(
      "t3code:client-settings:v1",
      JSON.stringify({
        ...JSON.parse(localStorage.getItem("t3code:client-settings:v1") ?? "{}"),
        loadBalancingEnabled: true,
      }),
    );
  });
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentIds = [await seedAgent(page, names[0]), await seedAgent(page, names[1])];
  const remote = `https://github.com/acme/rb-g05-${NodeCrypto.randomUUID().slice(0, 8)}.git`;
  try {
    for (const agentId of agentIds) {
      await exec(
        request,
        agentId,
        `rm -rf .git && git init --quiet -b main && git remote add origin ${remote} && git -c user.name=E2E -c user.email=e2e@padcode.invalid commit --quiet --allow-empty -m initial`,
      );
    }

    const prompt = `Reply with exactly the word G05-OK ${NodeCrypto.randomUUID().slice(0, 8)}`;
    const choice = await openLink(page, prompt);
    await expect(choice).toBeVisible();
    await page.getByRole("button", { name: names[0], exact: true }).click();
    await expect(page).toHaveURL(/\/draft\//, { timeout: 180_000 });

    const runOn = page.getByRole("combobox", { name: "Run on" });
    await expect(runOn).toBeVisible({ timeout: 120_000 });
    await runOn.click();
    const options = page.getByRole("option");
    await expect(options.filter({ hasText: names[1] })).toBeVisible({ timeout: 120_000 });
    await expect(options.filter({ hasText: "Auto balance" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(runOn).toHaveText(names[0]);

    const editor = page.locator('[contenteditable="true"]').first();
    await expect(editor).toContainText(prompt, { timeout: 30_000 });
    await editor.click();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/${agentIds[0]}/`), { timeout: 120_000 });

    const again = await openLink(page, `Second ${NodeCrypto.randomUUID().slice(0, 8)}`);
    await expect(again).toHaveCount(0);
    await expect(page).toHaveURL(/\/draft\//, { timeout: 180_000 });
    await expect(page.getByRole("combobox", { name: "Run on" })).toHaveText(names[0], {
      timeout: 60_000,
    });
  } finally {
    for (const agentId of agentIds) await exec(request, agentId, "rm -rf .git");
  }
});
