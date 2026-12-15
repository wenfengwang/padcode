import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-clear";
const workspace = "/home/user/workspace";
const rejectCreate = /\/v1\/agents\/[^/]+\/sessions$/;

test.use({ baseURL: stack.webUrl });

interface ConfigLayers {
  readonly agent: { readonly askUserTimeout: number | null };
  readonly session: {
    readonly model: string | null;
    readonly effort: string | null;
    readonly permissionMode: string | null;
    readonly askUserTimeout: number | null;
    readonly env: Record<string, string>;
    readonly mcpServers: ReadonlyArray<Record<string, unknown>>;
  } | null;
  readonly merged: { readonly askUserTimeout: number | null };
}

interface PaddockSession {
  readonly id: string;
  readonly agentId: string;
  readonly harness: string;
  readonly cwd: string | null;
  readonly deleted: boolean;
  readonly metadata: Record<string, unknown>;
  readonly config: {
    readonly model: string | null;
    readonly effort: string | null;
    readonly permissionMode: string | null;
  };
}

async function paddock<T>(
  request: APIRequestContext,
  method: "GET" | "POST" | "PATCH",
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

function userTexts(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(userTexts);
  if (value === null || typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  const own = record.kind === "user.text" && typeof record.text === "string" ? [record.text] : [];
  return [...own, ...Object.values(record).flatMap(userTexts)];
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

let agentWithLayerValue: string | null = null;

test.afterEach(async ({ request }) => {
  if (agentWithLayerValue === null) return;
  await paddock(request, "PATCH", `/agents/${agentWithLayerValue}/config`, {
    askUserTimeout: null,
  });
  agentWithLayerValue = null;
});

test("/clear starts the next message in a new linked session and opens it", async ({
  page,
  request,
}) => {
  test.setTimeout(480_000);
  const agentId = await signIn(page);
  const folder = `rb-clear-${NodeCrypto.randomUUID().slice(0, 8)}`;
  const made = await paddock<{ exitCode: number; stderr: string }>(
    request,
    "POST",
    `/agents/${agentId}/exec`,
    { command: ["mkdir", "-p", folder], cwd: workspace },
  );
  expect(made.exitCode, made.stderr).toBe(0);
  agentWithLayerValue = agentId;
  await paddock(request, "PATCH", `/agents/${agentId}/config`, { askUserTimeout: 321 });
  const { session: old } = await paddock<{ session: PaddockSession }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    {
      cwd: folder,
      config: {
        model: "claude-haiku-5-5",
        effort: "low",
        permissionMode: "auto",
        env: { CLEAR_E2E: "kept" },
        mcpServers: { "clear-e2e": { kind: "http", url: "http://127.0.0.1:9/mcp" } },
      },
      message: { text: "Remember the word PELICAN. Reply with exactly READY-OK and nothing else." },
    },
  );
  expect(old.config).toMatchObject({
    model: "claude-haiku-5-5",
    effort: "low",
    permissionMode: "auto",
  });
  await page.goto(`/${agentId}/${old.id}`);
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation.getByText("READY-OK", { exact: true }).first()).toBeVisible({
    timeout: 180_000,
  });

  const editor = composer(page);
  await editor.click();
  await editor.pressSequentially("/clear");
  await editor.press("Enter");
  await expect(page.getByText("Your next message starts a fresh session")).toBeVisible({
    timeout: 30_000,
  });

  await send(
    page,
    "If you were told a word to remember earlier, reply with it; otherwise reply with exactly NO-WORD.",
  );
  const openedId = () => /\/(ses_[^/?#]+)/.exec(page.url())?.[1];
  await expect.poll(openedId, { timeout: 60_000 }).not.toBe(old.id);
  const freshId = openedId();
  expect(freshId).toMatch(/^ses_/);
  expect(page.url()).toContain(`/${agentId}/`);
  await expect(page.getByText("Your next message starts a fresh session")).toHaveCount(0);

  const fresh = await paddock<PaddockSession>(request, "GET", `/sessions/${freshId}`);
  expect(fresh.agentId).toBe(agentId);
  expect(fresh.harness).toBe(old.harness);
  expect(fresh.cwd).toBe(old.cwd);
  expect(fresh.config).toMatchObject({
    model: old.config.model,
    effort: old.config.effort,
    permissionMode: old.config.permissionMode,
  });
  expect(fresh.metadata.clearedFrom).toBe(old.id);
  const oldLayers = await paddock<ConfigLayers>(request, "GET", `/sessions/${old.id}/config`);
  const freshLayers = await paddock<ConfigLayers>(request, "GET", `/sessions/${freshId}/config`);
  expect(freshLayers.session).toMatchObject({
    model: oldLayers.session?.model,
    effort: oldLayers.session?.effort,
    permissionMode: oldLayers.session?.permissionMode,
    askUserTimeout: null,
  });
  expect(oldLayers.session?.env).toMatchObject({ CLEAR_E2E: "kept" });
  expect(oldLayers.session?.mcpServers).toContainEqual(
    expect.objectContaining({ name: "clear-e2e", kind: "http", url: "http://127.0.0.1:9/mcp" }),
  );
  expect(freshLayers.session?.env).toEqual(oldLayers.session?.env);
  expect(freshLayers.session?.mcpServers).toEqual(oldLayers.session?.mcpServers);
  expect(freshLayers.agent.askUserTimeout).toBe(321);
  expect(freshLayers.merged.askUserTimeout).toBe(321);
  const kept = await paddock<PaddockSession>(request, "GET", `/sessions/${old.id}`);
  expect(kept.deleted).toBe(false);

  await expect
    .poll(
      async () =>
        JSON.stringify(
          await paddock<unknown>(request, "GET", `/sessions/${freshId}/view?turns=20`),
        ),
      { timeout: 60_000 },
    )
    .toContain("If you were told a word to remember earlier");
  const freshConversation = page.getByRole("region", { name: "Conversation" });
  await expect(freshConversation.getByText("NO-WORD", { exact: true }).first()).toBeVisible({
    timeout: 180_000,
  });
  await expect(freshConversation.getByText("READY-OK", { exact: true })).toHaveCount(0);
  expect(
    JSON.stringify(await paddock<unknown>(request, "GET", `/sessions/${old.id}/view?turns=20`)),
  ).not.toContain("If you were told a word to remember earlier");
});

test("a new thread that fails to start puts its text and file back in the draft", async ({
  page,
  request,
}) => {
  test.setTimeout(420_000);
  const agentId = await signIn(page);
  await page.goto("/");
  await expect(page).toHaveURL(/\/draft\//, { timeout: 60_000 });
  const draftUrl = page.url();

  let rejected = 0;
  await page.route(rejectCreate, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    rejected += 1;
    return route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "invalid_request", message: "rejected by the test" } }),
    });
  });

  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({
      name: "restored-note.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("a note that must come back to the draft"),
    });
  await expect(page.getByText("restored-note.txt").first()).toBeVisible({ timeout: 30_000 });
  const text = "Reply with exactly the word RESTORED-OK and nothing else.";
  await send(page, text);

  await expect.poll(() => rejected, { timeout: 60_000 }).toBeGreaterThan(0);
  await expect(page.getByText("Message not sent").first()).toBeVisible({ timeout: 30_000 });
  expect(page.url()).toBe(draftUrl);
  await expect(composer(page)).toContainText(text, { timeout: 30_000 });
  await expect(page.getByText("restored-note.txt").first()).toBeVisible();
  await expect(page.getByRole("region", { name: "Conversation" }).getByText(text)).toHaveCount(0);

  await page.unroute(rejectCreate);
  await composer(page).click();
  await composer(page).press("End");
  await composer(page).press("Enter");
  await expect(page).toHaveURL(new RegExp(`/${agentId}/ses_`), { timeout: 60_000 });
  const sessionId = /\/(ses_[^/?#]+)/.exec(page.url())?.[1];
  await expect
    .poll(
      async () =>
        JSON.stringify(
          await paddock<unknown>(request, "GET", `/sessions/${sessionId}/view?turns=20`),
        ),
      { timeout: 60_000 },
    )
    .toContain('"restored-note.txt"');
  const view = await paddock<unknown>(request, "GET", `/sessions/${sessionId}/view?turns=20`);
  expect(userTexts(view).filter((sent) => sent.includes("RESTORED-OK"))).toHaveLength(1);
});

test("a rejected /clear send keeps the arm and the thread and puts the text back", async ({
  page,
  request,
}) => {
  test.setTimeout(420_000);
  const agentId = await signIn(page);
  const { session: old } = await paddock<{ session: PaddockSession }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    { message: { text: "Reply with exactly the word READY-OK and nothing else." } },
  );
  await page.goto(`/${agentId}/${old.id}`);
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation.getByText("READY-OK", { exact: true }).first()).toBeVisible({
    timeout: 180_000,
  });
  const editor = composer(page);
  await editor.click();
  await editor.pressSequentially("/clear");
  await editor.press("Enter");
  const banner = page.getByText("Your next message starts a fresh session");
  await expect(banner).toBeVisible({ timeout: 30_000 });
  const threadUrl = page.url();

  let rejected = 0;
  await page.route(rejectCreate, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    rejected += 1;
    return route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "invalid_request", message: "rejected by the test" } }),
    });
  });
  const text = "Reply with exactly the word CLEAR-RETRY-OK and nothing else.";
  await send(page, text);
  await expect.poll(() => rejected, { timeout: 60_000 }).toBeGreaterThan(0);
  await expect(page.getByText("Message not sent").first()).toBeVisible({ timeout: 30_000 });
  expect(page.url()).toBe(threadUrl);
  await expect(banner).toBeVisible();
  await expect(composer(page)).toContainText(text, { timeout: 30_000 });
  const oldView = await paddock<unknown>(request, "GET", `/sessions/${old.id}/view?turns=20`);
  expect(userTexts(oldView).filter((sent) => sent.includes("CLEAR-RETRY-OK"))).toHaveLength(0);

  await page.unroute(rejectCreate);
  await composer(page).click();
  await composer(page).press("End");
  await composer(page).press("Enter");
  const openedId = () => /\/(ses_[^/?#]+)/.exec(page.url())?.[1];
  await expect.poll(openedId, { timeout: 60_000 }).not.toBe(old.id);
  const fresh = await paddock<PaddockSession>(request, "GET", `/sessions/${openedId()}`);
  expect(fresh.metadata.clearedFrom).toBe(old.id);
});
