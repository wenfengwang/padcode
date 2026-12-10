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

test("shows a message's context chips from its metadata, not the text the agent reads", async ({
  page,
  request,
}) => {
  test.setTimeout(180_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const label = "Terminal 1 lines 1-2";
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    `/agents/${agentId}/sessions`,
    {
      message: {
        text: "R4-AGENT-TEXT reply with exactly OK.",
        metadata: {
          text: `R4-CHIP see [${label}](t3-context://v1/terminal/ctx_r4) and reply with exactly OK.`,
          context: {
            version: 1,
            records: [
              {
                version: 1,
                contextId: "ctx_r4",
                kind: "terminal",
                label,
                terminalId: "term-1",
                terminalLabel: "Terminal 1",
                lineStart: 1,
                lineEnd: 2,
                text: "npm ERR! missing script",
              },
            ],
          },
        },
      },
    },
  );
  await page.goto(`/${agentId}/${session.id}`);
  const conversation = page.getByRole("region", { name: "Conversation" });
  const row = conversation.locator("[data-timeline-row-id]").filter({ hasText: "R4-CHIP see" });
  await expect(row).toHaveCount(1, { timeout: 60_000 });
  await expect(row).toContainText(label);
  await expect(conversation.getByText("R4-AGENT-TEXT", { exact: false })).toHaveCount(0);
});
