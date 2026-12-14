import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-composer";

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

function composer(page: Page) {
  return page.locator('[contenteditable="true"]').first();
}

async function send(page: Page, text: string) {
  const editor = composer(page);
  await editor.click();
  await editor.pressSequentially(text);
  await editor.press("Enter");
}

test("sends a message in an existing thread and shows the reply", async ({ page, request }) => {
  test.setTimeout(420_000);
  const agentId = await signIn(page);
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    { message: { text: "Reply with exactly the word READY-OK and nothing else." } },
  );
  await page.goto(`/${agentId}/${session.id}`);
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation.getByText("READY-OK", { exact: true }).first()).toBeVisible({
    timeout: 180_000,
  });

  await send(page, "Reply with exactly the word COMPOSER-SEND-OK and nothing else.");
  await expect(
    conversation.getByText("Reply with exactly the word COMPOSER-SEND-OK").first(),
  ).toBeVisible({ timeout: 30_000 });
  await expect(conversation.getByText("COMPOSER-SEND-OK", { exact: true }).first()).toBeVisible({
    timeout: 180_000,
  });
});

test("sends a file picked into the composer", async ({ page, request }) => {
  test.setTimeout(420_000);
  const agentId = await signIn(page);
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    { message: { text: "Reply with exactly the word READY-OK and nothing else." } },
  );
  await page.goto(`/${agentId}/${session.id}`);
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation.getByText("READY-OK", { exact: true }).first()).toBeVisible({
    timeout: 180_000,
  });

  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({
      name: "picked-note.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("a note picked into the composer"),
    });
  await expect(page.getByText("picked-note.txt").first()).toBeVisible({ timeout: 30_000 });
  await send(page, "Reply with exactly the word ATTACHED-OK and nothing else.");
  await expect
    .poll(
      async () =>
        JSON.stringify(
          await paddock<unknown>(request, "GET", `/sessions/${session.id}/view?turns=20`),
        ),
      { timeout: 60_000 },
    )
    .toContain('"picked-note.txt"');
  const sent = conversation.getByText("Reply with exactly the word ATTACHED-OK").first();
  await expect(sent).toBeVisible({ timeout: 60_000 });
  await expect(conversation.getByText("picked-note.txt").first()).toBeVisible();
  await expect(conversation.locator('[data-context-unresolved="true"]')).toHaveCount(0);
});

test("starts a new thread with its first message", async ({ page }) => {
  test.setTimeout(420_000);
  const agentId = await signIn(page);
  await page.goto("/");
  await expect(page).toHaveURL(/\/draft\//, { timeout: 60_000 });
  await send(page, "Reply with exactly the word NEW-THREAD-OK and nothing else.");
  await expect(page).toHaveURL(new RegExp(`/${agentId}/ses_`), { timeout: 60_000 });
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(
    conversation.getByText("Reply with exactly the word NEW-THREAD-OK").first(),
  ).toBeVisible({ timeout: 60_000 });
  await expect(conversation.getByText("NEW-THREAD-OK", { exact: true }).first()).toBeVisible({
    timeout: 180_000,
  });
});

test("keeps a draft across a reload", async ({ page, request }) => {
  test.setTimeout(240_000);
  const agentId = await signIn(page);
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    { message: { text: "Reply with exactly the word DRAFT-SEED-OK and nothing else." } },
  );
  await page.goto(`/${agentId}/${session.id}`);
  const editor = composer(page);
  await editor.click();
  await editor.pressSequentially("unsent draft text");
  await page.waitForTimeout(1_000);
  await page.reload();
  await expect(composer(page)).toContainText("unsent draft text", { timeout: 60_000 });
});

test("stops a running turn", async ({ page, request }) => {
  test.setTimeout(420_000);
  const agentId = await signIn(page);
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    {
      message: {
        text: "Count from 1 to 400 in words, one number per line, slowly. Do not use tools.",
      },
    },
  );
  await page.goto(`/${agentId}/${session.id}`);
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation).toContainText(/\bthree\b/i, { timeout: 180_000 });
  await page.getByRole("button", { name: /^Stop/ }).first().click();
  await expect
    .poll(
      async () =>
        (
          await paddock<{ summary: { running: boolean } }>(
            request,
            "GET",
            `/sessions/${session.id}`,
          )
        ).summary.running,
      { timeout: 60_000 },
    )
    .toBe(false);
  await expect(conversation).not.toContainText(/four hundred/i);
});

test("answers a question the agent asks", async ({ page, request }) => {
  test.setTimeout(420_000);
  const agentId = await signIn(page);
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    {
      message: {
        text: "Before doing anything, use the AskUserQuestion tool to ask me which color I prefer: red or blue. Do not do anything else. After I answer, reply with exactly COLOR-<my answer in uppercase>.",
      },
    },
  );
  await page.goto(`/${agentId}/${session.id}`);
  await expect(page.getByText("Blue", { exact: true }).first()).toBeVisible({ timeout: 180_000 });
  await page.getByText("Blue", { exact: true }).first().click();
  await expect
    .poll(
      async () =>
        (
          await paddock<{ summary: { pendingQuestions: unknown[] } }>(
            request,
            "GET",
            `/sessions/${session.id}`,
          )
        ).summary.pendingQuestions.length,
      { timeout: 60_000 },
    )
    .toBe(0);
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation.getByText("COLOR-BLUE").first()).toBeVisible({ timeout: 180_000 });
});
