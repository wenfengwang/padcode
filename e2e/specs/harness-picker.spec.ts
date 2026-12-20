import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-harness-picker";

test.use({ baseURL: stack.webUrl });

async function paddock<T>(request: APIRequestContext, path: string): Promise<T> {
  const response = await request.get(`${stack.paddockUrl}/v1${path}`, {
    headers: { authorization: `Bearer ${credential}` },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as T;
}

async function signIn(page: Page): Promise<void> {
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const reset = await page.request.patch(`${stack.apiUrl}/settings`, {
    data: { defaultModelSelection: null, favorites: [], providerModelPreferences: {} },
  });
  expect(reset.status()).toBe(200);
  const listed = await page.request.get(`${stack.apiUrl}/paddock/agents`);
  expect(listed.status()).toBe(200);
  const { data } = (await listed.json()) as { data: { metadata: Record<string, unknown> }[] };
  if (data.some((agent) => agent.metadata.name === agentName)) return;
  const created = await page.request.post(`${stack.apiUrl}/paddock/agents`, {
    data: { name: agentName },
  });
  expect(created.status()).toBe(200);
}

/** Opens a new thread's picker, picks `model` on `harness` and sends `text`; returns the session. */
async function startThread(
  page: Page,
  input: { readonly harness: string; readonly model: string; readonly text: string },
): Promise<string> {
  await page.goto("/");
  await expect(page).toHaveURL(/\/draft\//, { timeout: 60_000 });
  const picker = page.locator('[data-chat-provider-model-picker="true"]').first();
  await expect(picker).toContainText(/claude-(opus|sonnet|haiku)-5-5/, { timeout: 60_000 });
  await picker.click();
  for (const name of ["Claude Code", "Codex", "Pi"]) {
    await expect(page.getByRole("button", { name, exact: true })).toBeEnabled({ timeout: 30_000 });
  }
  await page.getByRole("button", { name: input.harness, exact: true }).click();
  await page
    .getByRole("option", { name: new RegExp(input.model.replaceAll(".", "\\.")) })
    .first()
    .click();
  await expect(picker).toContainText(input.model);
  await page.keyboard.press("Escape");
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await editor.pressSequentially(input.text);
  await editor.press("Enter");
  await expect(page).toHaveURL(/\/agt_[^/]+\/ses_/, { timeout: 60_000 });
  return /\/(ses_[^/?#]+)/.exec(page.url())![1]!;
}

/** A new thread picked on `harness` runs there, replies, and its picker keeps to that harness. */
async function runsOnHarness(
  page: Page,
  request: APIRequestContext,
  run: { readonly harness: string; readonly id: string; readonly model: string },
) {
  const word = `${run.id.toUpperCase()}-HARNESS-OK`;
  const text = `Reply with exactly the word ${word} and nothing else.`;
  await signIn(page);
  const sessionId = await startThread(page, { harness: run.harness, model: run.model, text });

  const session = await paddock<{ harness: string }>(request, `/sessions/${sessionId}`);
  expect(session.harness).toBe(run.id);
  const config = await paddock<{ merged: { model?: string } }>(
    request,
    `/sessions/${sessionId}/config`,
  );
  expect(config.merged.model).toBe(run.model);

  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation.getByText(text).first()).toBeVisible({ timeout: 60_000 });
  await expect(conversation.getByText(word, { exact: true }).first()).toBeVisible({
    timeout: 240_000,
  });
  await page.screenshot({ path: test.info().outputPath(`${run.id}-thread.png`) });

  const picker = page.locator('[data-chat-provider-model-picker="true"]').first();
  await expect(picker).toContainText(run.model);
  await picker.click();
  await expect(page.getByRole("button", { name: run.harness, exact: true })).toBeEnabled();
  await expect(
    page.getByRole("button", {
      name: "Claude Code is unavailable in this session. Start a new session to switch providers.",
    }),
  ).toBeDisabled();
  await page.screenshot({ path: test.info().outputPath(`${run.id}-picker.png`) });
  await page.keyboard.press("Escape");
}

test("a new thread picked on Codex runs there and keeps to it", async ({ page, request }) => {
  test.setTimeout(480_000);
  await runsOnHarness(page, request, { harness: "Codex", id: "codex", model: "gpt-5.5" });
});

test("a new thread picked on Pi runs there and keeps to it", async ({ page, request }) => {
  test.setTimeout(480_000);
  await runsOnHarness(page, request, { harness: "Pi", id: "pi", model: "claude-haiku-5-5" });
});
