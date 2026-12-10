import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-thread";

test.use({ baseURL: stack.webUrl });

async function paddock<T>(request: APIRequestContext, path: string, body: unknown): Promise<T> {
  const response = await request.post(`${stack.paddockUrl}/v1${path}`, {
    headers: { authorization: `Bearer ${credential}` },
    data: body,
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

test("opens an existing thread and shows a reply streaming in", async ({ page, request }) => {
  test.setTimeout(420_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    `/agents/${agentId}/sessions`,
    { message: { text: "Reply with exactly the word FIRST-REPLY-OK and nothing else." } },
  );

  await page.goto(`/${agentId}/${session.id}`);
  const conversation = page.getByRole("region", { name: "Conversation" });

  await expect(
    conversation.getByText("Reply with exactly the word FIRST-REPLY-OK").first(),
  ).toBeVisible({
    timeout: 60_000,
  });
  await expect(conversation.getByText("FIRST-REPLY-OK", { exact: true }).first()).toBeVisible({
    timeout: 120_000,
  });

  await paddock(request, `/sessions/${session.id}/messages`, {
    message: { text: "Count from 1 to 150 in words, one per line, then write SECOND-REPLY-DONE." },
  });
  await expect(conversation.getByText("Count from 1 to 150 in words").first()).toBeVisible({
    timeout: 60_000,
  });
  await expect(conversation).toContainText(/\btwenty\b/i, { timeout: 120_000 });
  await expect(conversation).not.toContainText(/one hundred fifty/i);
  await expect(conversation).toContainText(/one hundred fifty/i, { timeout: 120_000 });
});

test("a reply sent from the composer shows as a reply, and the agent reads its context", async ({
  page,
  request,
}) => {
  test.setTimeout(420_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    `/agents/${agentId}/sessions`,
    { message: { text: "Reply with exactly R4-ANSWER." } },
  );
  await page.goto(`/${agentId}/${session.id}`);
  const conversation = page.getByRole("region", { name: "Conversation" });
  const answer = conversation
    .locator("[data-timeline-row-id]")
    .filter({ hasText: "R4-ANSWER" })
    .filter({ hasNotText: "Reply with exactly" });
  await expect(answer.first()).toBeVisible({ timeout: 240_000 });
  await answer.first().hover();
  await answer.first().getByRole("button", { name: "Reply to this response" }).click();
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await editor.pressSequentially("R4-FOLLOW reply with exactly OK.");
  await editor.press("Enter");

  const row = conversation.locator("[data-timeline-row-id]").filter({ hasText: "R4-FOLLOW" });
  await expect(row).toHaveCount(1, { timeout: 60_000 });
  await expect(
    row.getByRole("link", { name: "Go to the response this replies to: R4-ANSWER" }),
  ).toHaveCount(1);
  await expect(row).not.toContainText("t3_context");

  const view = await (
    await request.get(`${stack.paddockUrl}/v1/sessions/${session.id}/view`, {
      headers: { authorization: `Bearer ${credential}` },
    })
  ).json();
  const inputs = [
    ...(view.queue ?? []),
    ...(view.items ?? []),
    ...(view.turns ?? []).flatMap((turn: { items: unknown[] }) => turn.items),
  ] as Array<{ kind: string; message?: { text?: string; metadata?: Record<string, unknown> } }>;
  const sent = inputs.find(
    (item) => item.kind === "input" && (item.message?.text ?? "").includes("R4-FOLLOW"),
  );
  expect(sent?.message?.text).toContain("<t3_context");
  expect(sent?.message?.metadata?.context).toBeTruthy();
});
