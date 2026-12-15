import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-model-catalog";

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

test("a model named in a message shows as a model chip, and the picker reads the catalog again on open", async ({
  page,
  request,
}) => {
  test.setTimeout(420_000);
  const agentId = await signIn(page);
  const mention = "model:claude-code/claude-haiku-5-5";
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    {
      message: {
        text: `Reply with exactly the word CATALOG-READY-OK and nothing else. ${mention}`,
      },
    },
  );
  const catalogReads: string[] = [];
  page.on("request", (sent) => {
    if (sent.url().includes(`/v1/agents/${agentId}/harnesses`)) catalogReads.push(sent.url());
  });
  await page.goto(`/${agentId}/${session.id}`);
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation.getByText("CATALOG-READY-OK", { exact: true }).first()).toBeVisible({
    timeout: 180_000,
  });

  await expect(conversation.getByText("claude-haiku-5-5").first()).toBeVisible({
    timeout: 30_000,
  });
  await expect(conversation.getByText(mention)).toHaveCount(0);

  await expect.poll(() => catalogReads.length, { timeout: 30_000 }).toBeGreaterThan(0);
  const before = catalogReads.length;
  const trigger = page.locator('[data-chat-provider-model-picker="true"]').first();
  await expect(trigger).toBeVisible({ timeout: 30_000 });
  await trigger.click();
  await expect(page.getByRole("option", { name: /claude-sonnet-5-5/ }).first()).toBeVisible({
    timeout: 30_000,
  });
  await expect.poll(() => catalogReads.length, { timeout: 30_000 }).toBeGreaterThan(before);
});
