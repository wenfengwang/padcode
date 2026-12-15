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

async function resetModelPreferences(page: Page) {
  const reset = await page.request.patch(`${stack.apiUrl}/settings`, {
    data: { defaultModelSelection: null, favorites: [], providerModelPreferences: {} },
  });
  expect(reset.status()).toBe(200);
}

async function modelPreferences(page: Page) {
  const response = await page.request.get(`${stack.apiUrl}/settings`);
  expect(response.status()).toBe(200);
  return (await response.json()) as {
    defaultModelSelection: { instanceId: string; model: string } | null;
    favorites: { provider: string; model: string }[];
    providerModelPreferences: Record<string, { hiddenModels: string[]; modelOrder: string[] }>;
  };
}

test("the default model is saved for the user, shown after a reload and used by a new thread", async ({
  page,
  request,
}) => {
  test.setTimeout(420_000);
  await signIn(page);
  await resetModelPreferences(page);

  await page.goto("/settings/threads");
  const rowPicker = page
    .locator("#default-model")
    .locator('[data-chat-provider-model-picker="true"]');
  await expect(rowPicker).toBeVisible({ timeout: 120_000 });
  await rowPicker.click();
  await page
    .getByRole("option", { name: /claude-sonnet-5-5/ })
    .first()
    .click();
  await expect
    .poll(async () => (await modelPreferences(page)).defaultModelSelection, { timeout: 30_000 })
    .toMatchObject({ instanceId: "claude-code", model: "claude-sonnet-5-5" });

  await page.reload();
  await expect(
    page.locator("#default-model").locator('[data-chat-provider-model-picker="true"]'),
  ).toContainText("claude-sonnet-5-5", { timeout: 60_000 });

  await page.goto("/");
  await expect(page).toHaveURL(/\/draft\//, { timeout: 60_000 });
  const draftPicker = page.locator('[data-chat-provider-model-picker="true"]').first();
  await expect(draftPicker).toContainText("claude-sonnet-5-5", { timeout: 60_000 });
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await editor.pressSequentially("Reply with exactly the word DEFAULT-MODEL-OK and nothing else.");
  await editor.press("Enter");
  await expect(page).toHaveURL(/\/agt_[^/]+\/ses_/, { timeout: 60_000 });
  const sessionId = /\/(ses_[^/?#]+)/.exec(page.url())![1]!;
  const config = await paddock<{ merged: { model?: string } }>(
    request,
    "GET",
    `/sessions/${sessionId}/config`,
  );
  expect(config.merged.model).toBe("claude-sonnet-5-5");
  await resetModelPreferences(page);
});

test("a default model the agent's catalog does not list falls back to the agent's model", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signIn(page);
  const saved = await page.request.patch(`${stack.apiUrl}/settings`, {
    data: { defaultModelSelection: { instanceId: "claude-code", model: "claude-retired-1" } },
  });
  expect(saved.status()).toBe(200);
  await page.goto("/");
  await expect(page).toHaveURL(/\/draft\//, { timeout: 60_000 });
  const draftPicker = page.locator('[data-chat-provider-model-picker="true"]').first();
  await expect(draftPicker).toContainText(/claude-(opus|sonnet|haiku)-5-5/, { timeout: 60_000 });
  await expect(draftPicker).not.toContainText("claude-retired-1");
  await resetModelPreferences(page);
});

test("a model starred in the picker is saved for the user and stays starred after a reload", async ({
  page,
}) => {
  test.setTimeout(300_000);
  await signIn(page);
  await resetModelPreferences(page);
  await page.goto("/");
  await expect(page).toHaveURL(/\/draft\//, { timeout: 60_000 });
  const trigger = page.locator('[data-chat-provider-model-picker="true"]').first();
  await expect(trigger).toBeVisible({ timeout: 60_000 });
  await trigger.click();
  const opus = page.getByRole("option", { name: /claude-opus-5-5/ }).first();
  await expect(opus).toBeVisible({ timeout: 30_000 });
  await opus.hover();
  await opus.getByRole("button", { name: "Add to favorites" }).click();
  await expect
    .poll(async () => (await modelPreferences(page)).favorites, { timeout: 30_000 })
    .toEqual([{ provider: "claude-code", model: "claude-opus-5-5" }]);

  await page.reload();
  const reloaded = page.locator('[data-chat-provider-model-picker="true"]').first();
  await expect(reloaded).toBeVisible({ timeout: 60_000 });
  await reloaded.click();
  const starred = page.getByRole("option", { name: /claude-opus-5-5/ }).first();
  await starred.hover();
  await expect(starred.getByRole("button", { name: "Remove from favorites" })).toBeVisible({
    timeout: 30_000,
  });
  await page.keyboard.press("Escape");
  await resetModelPreferences(page);
});

test("favorites, hidden models and model order from the Providers page persist and reach the picker", async ({
  page,
}) => {
  test.setTimeout(300_000);
  await signIn(page);
  await resetModelPreferences(page);

  await page.goto("/settings/providers");
  const detail = page.locator("[data-provider-detail]");
  await expect(detail.getByText("claude-opus-5-5").first()).toBeVisible({ timeout: 60_000 });
  await detail.getByRole("button", { name: "Add claude-opus-5-5 to favorites" }).click();
  await detail.getByRole("switch", { name: "Show claude-haiku-5-5 in the model picker" }).click();
  await detail
    .locator('button[aria-label^="Move "][aria-label$=" down"]:not([disabled])')
    .first()
    .click();
  await expect
    .poll(async () => modelPreferences(page), { timeout: 30_000 })
    .toMatchObject({
      favorites: [{ provider: "claude-code", model: "claude-opus-5-5" }],
      providerModelPreferences: { "claude-code": { hiddenModels: ["claude-haiku-5-5"] } },
    });
  const order = (await modelPreferences(page)).providerModelPreferences["claude-code"]?.modelOrder;
  expect(order?.length ?? 0).toBeGreaterThan(0);

  await page.reload();
  const reloaded = page.locator("[data-provider-detail]");
  await expect(
    reloaded.getByRole("button", { name: "Remove claude-opus-5-5 from favorites" }),
  ).toBeVisible({ timeout: 60_000 });
  await expect(
    reloaded.getByRole("switch", { name: "Show claude-haiku-5-5 in the model picker" }),
  ).toHaveAttribute("aria-checked", "false");

  await page.goto("/");
  await expect(page).toHaveURL(/\/draft\//, { timeout: 60_000 });
  const trigger = page.locator('[data-chat-provider-model-picker="true"]').first();
  await expect(trigger).toBeVisible({ timeout: 60_000 });
  await trigger.click();
  await expect(page.getByRole("option", { name: /claude-opus-5-5/ }).first()).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByRole("option", { name: /claude-haiku-5-5/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await resetModelPreferences(page);
});
