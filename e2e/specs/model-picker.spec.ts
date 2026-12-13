import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-model-picker";
const claudeModels = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
const effortLevels = ["Low", "Medium", "High", "Extra high", "Max"];

test.use({ baseURL: stack.webUrl });

async function paddock<T>(
  request: APIRequestContext,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await request.fetch(`${stack.paddockUrl}/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${credential}` },
    ...(body === undefined ? {} : { data: body }),
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as T;
}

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

test("the model picker offers the deployment's Claude models and their effort levels", async ({
  page,
  request,
}) => {
  test.setTimeout(420_000);
  const agentId = await signIn(page);
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    { message: { text: "Reply with exactly the word PICKER-READY-OK and nothing else." } },
  );
  await page.goto(`/${agentId}/${session.id}`);
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation.getByText("PICKER-READY-OK", { exact: true }).first()).toBeVisible({
    timeout: 180_000,
  });

  const trigger = page.locator('[data-chat-provider-model-picker="true"]').first();
  await expect(trigger).toBeVisible({ timeout: 30_000 });
  await trigger.click();
  for (const model of claudeModels) {
    await expect(page.getByRole("option", { name: new RegExp(model) }).first()).toBeVisible({
      timeout: 30_000,
    });
  }

  const effort = page.locator("[data-model-picker-effort]");
  await expect(effort.getByRole("radiogroup")).toBeVisible({ timeout: 30_000 });
  await expect(effort.locator("[data-effort-level]")).toHaveCount(effortLevels.length);
  for (const level of effortLevels) {
    await expect(effort.locator(`[data-effort-level="${level}"]`)).toBeVisible();
  }
  await expect(effort).not.toContainText("No effort levels");

  await expect(page.locator("body")).not.toContainText(/gpt-6-astra/i);
  expect(await page.content()).not.toMatch(/gpt-6-astra/i);
});
