import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-w2c-thread-commands";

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

async function createThread(
  request: APIRequestContext,
  agentId: string,
  body: Record<string, unknown>,
): Promise<string> {
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    body,
  );
  return session.id;
}

async function readStateOf(page: Page, sessionId: string) {
  const response = await page.request.get(`${stack.apiUrl}/read-state`);
  expect(response.status()).toBe(200);
  const { readState } = (await response.json()) as {
    readState: { sessionId: string; autoSettleDisabledAt?: string }[];
  };
  return readState.find((entry) => entry.sessionId === sessionId) ?? null;
}

async function signIn(page: Page): Promise<string> {
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  return seedAgent(page);
}

test("turning auto-settle off for a thread is kept in the user's own list and survives a reload", async ({
  page,
  request,
}) => {
  test.setTimeout(180_000);
  const agentId = await signIn(page);
  const title = `W2C opt-out ${NodeCrypto.randomUUID().slice(0, 8)}`;
  const id = await createThread(request, agentId, { metadata: { title } });
  await page.goto(`/${agentId}/${id}`);
  const row = page
    .getByRole("navigation", { name: "Threads" })
    .locator("li", { has: page.getByText(title, { exact: true }) });

  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Auto-settle behavior" }).click();
  await page.getByRole("menuitemradio", { name: "Never" }).click();
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Auto-settle behavior" }).click();
  await expect(page.getByRole("menuitemradio", { name: "Never" })).toBeChecked();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect
    .poll(async () => (await readStateOf(page, id))?.autoSettleDisabledAt ?? null, {
      timeout: 30_000,
    })
    .not.toBeNull();

  await page.reload();
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Auto-settle behavior" }).click();
  await expect(page.getByRole("menuitemradio", { name: "Never" })).toBeChecked();
  await page.getByRole("menuitemradio", { name: "Follow settings" }).click();
  await expect
    .poll(async () => (await readStateOf(page, id))?.autoSettleDisabledAt ?? null, {
      timeout: 30_000,
    })
    .toBeNull();
  const { metadata } = await paddock<{ metadata: Record<string, unknown> }>(
    request,
    "GET",
    `/sessions/${id}`,
  );
  expect(Object.keys(metadata)).not.toContain("autoSettleDisabled");
});

test("the command palette does not offer Restart agent session on an agent thread", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const agentId = await signIn(page);
  const title = `W2C restart ${NodeCrypto.randomUUID().slice(0, 8)}`;
  const id = await createThread(request, agentId, { metadata: { title } });
  await page.goto(`/${agentId}/${id}`);
  await expect(page.getByText(title).first()).toBeVisible({ timeout: 60_000 });
  await page.keyboard.press("ControlOrMeta+k");
  const search = page.getByRole("combobox", {
    name: "Search commands, workspaces, and threads...",
  });
  await expect(search).toBeFocused();
  await page.keyboard.type("Restart agent session");
  await expect(search).toHaveValue("Restart agent session");
  await expect(page.getByRole("option", { name: /Restart agent session/ })).toHaveCount(0);
  await expect(page.getByText("Agent session will restart")).toHaveCount(0);
});

test("a thread dropped on another thread's composer comes in as its transcript, which the agent reads", async ({
  page,
  request,
}) => {
  test.setTimeout(420_000);
  const agentId = await signIn(page);
  const run = NodeCrypto.randomUUID().slice(0, 8);
  const word = `DROPPED-${run.toUpperCase()}`;
  const sourceId = await createThread(request, agentId, {
    metadata: { title: `W2C source ${run}` },
    message: { text: `Reply with exactly the word ${word} and nothing else.` },
  });
  await expect
    .poll(
      async () =>
        (
          await paddock<{ summary: { running: boolean; turns: number } }>(
            request,
            "GET",
            `/sessions/${sourceId}`,
          )
        ).summary,
      { timeout: 180_000, intervals: [2000] },
    )
    .toMatchObject({ running: false, turns: 1 });
  const targetId = await createThread(request, agentId, {
    metadata: { title: `W2C target ${run}` },
  });

  await page.goto(`/${agentId}/${targetId}`);
  const dropTarget = page.locator('[data-thread-context-drop="true"]').first();
  await expect(dropTarget).toBeVisible({ timeout: 60_000 });
  const history = page.waitForResponse(
    (response) => response.url().includes(`/sessions/${sourceId}/`) && response.status() === 200,
  );
  await dropTarget.evaluate(
    (node, detail) =>
      node.dispatchEvent(new CustomEvent("t3-thread-context-drop", { detail: [detail] })),
    { environmentId: agentId, threadId: sourceId },
  );
  await history;
  await expect(page.getByText(new RegExp(`W2C source ${run}.*\\.jsonl`))).toBeVisible({
    timeout: 30_000,
  });

  const composer = page.getByRole("textbox").last();
  await composer.click();
  await page.keyboard.type(
    "The attached file is another thread's transcript. Reply with only the single word that thread's assistant replied with.",
  );
  await page.keyboard.press("Enter");
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation.getByText(word, { exact: true }).first()).toBeVisible({
    timeout: 180_000,
  });
});
