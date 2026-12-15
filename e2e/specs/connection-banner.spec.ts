import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack, runDir } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-connection-banner";
const shots = NodePath.join(runDir, "shots", "connection-banner");

test.use({ baseURL: stack.webUrl, viewport: { width: 1600, height: 1000 } });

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

async function seedAgent(page: Page): Promise<string> {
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

async function startSession(
  request: APIRequestContext,
  agentId: string,
  title: string,
  text: string,
): Promise<string> {
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    { message: { text }, metadata: { title } },
  );
  return session.id;
}

const shot = (page: Page, name: string) =>
  page.screenshot({ path: NodePath.join(shots, `${name}.png`), fullPage: false });

test("an agent thread shows the connection banner while offline", async ({ page, request }) => {
  test.setTimeout(600_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const tag = NodeCrypto.randomBytes(3).toString("hex");
  const sessionId = await startSession(
    request,
    agentId,
    `Banner ${tag}`,
    "Reply with exactly BANNER-OK",
  );
  await page.goto(`/${agentId}/${sessionId}`);
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation.getByText("BANNER-OK", { exact: true }).first()).toBeVisible({
    timeout: 240_000,
  });
  await page.context().setOffline(true);
  await expect(page.getByText("rb-e2e-connection-banner is offline")).toBeVisible({
    timeout: 30_000,
  });
  const reconnect = page.getByRole("button", { name: "Reconnect" });
  await expect(reconnect).toBeVisible();
  await shot(page, "01-offline");
  await reconnect.click();
  await page.context().setOffline(false);
  await expect(page.getByText("rb-e2e-connection-banner is offline")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^(Reconnect|Retry now)$/ })).toHaveCount(0, {
    timeout: 90_000,
  });
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await editor.pressSequentially("Reply with exactly AFTER-OK");
  await editor.press("Enter");
  await expect(conversation.getByText("AFTER-OK", { exact: true }).first()).toBeVisible({
    timeout: 240_000,
  });
  await shot(page, "02-reconnected");
});
