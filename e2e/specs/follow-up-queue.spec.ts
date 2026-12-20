import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-q1";

test.use({ baseURL: stack.webUrl });

interface InputItem {
  readonly kind: "input";
  readonly state: "queued" | "accepted" | "cancelled" | "refused";
  readonly message: { readonly text?: string | null };
}

interface SessionView {
  readonly summary: { readonly running: boolean };
  readonly turns: ReadonlyArray<{
    readonly id: string;
    readonly items: ReadonlyArray<{ readonly kind: string; readonly state?: string }>;
  }>;
  readonly queue: ReadonlyArray<InputItem>;
  readonly items: ReadonlyArray<unknown>;
}

interface PadcodeQueue {
  readonly held: boolean;
  readonly messages: ReadonlyArray<{ readonly text: string }>;
}

async function view(request: APIRequestContext, sessionId: string): Promise<SessionView> {
  const response = await request.get(`${stack.paddockUrl}/v1/sessions/${sessionId}/view`, {
    headers: { authorization: `Bearer ${credential}` },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as SessionView;
}

/** The inputs Paddock has for the session, in the order it took them. */
function inputs(session: SessionView): ReadonlyArray<InputItem> {
  return [
    ...session.turns.flatMap((turn) => turn.items),
    ...session.items,
    ...session.queue,
  ].filter((item): item is InputItem => (item as { kind?: string }).kind === "input");
}

function inputIndex(session: SessionView, marker: string): number {
  return inputs(session).findIndex((input) => (input.message.text ?? "").includes(marker));
}

async function padcodeQueue(page: Page, sessionId: string): Promise<PadcodeQueue> {
  const response = await page.request.get(`${stack.apiUrl}/queue/${sessionId}`);
  expect(response.status()).toBe(200);
  return (await response.json()) as PadcodeQueue;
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

async function startSleepingTurn(
  page: Page,
  request: APIRequestContext,
  agentId: string,
  seconds: number,
): Promise<string> {
  const created = await request.post(`${stack.paddockUrl}/v1/agents/${agentId}/sessions`, {
    headers: { authorization: `Bearer ${credential}` },
    data: {
      message: {
        text: `Use the Bash tool to run exactly \`sleep ${seconds}\`. When it finishes, reply with exactly SLEEP-DONE.`,
      },
    },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { session } = (await created.json()) as { session: { id: string } };
  await page.goto(`/${agentId}/${session.id}`);
  await expect
    .poll(
      async () =>
        (await view(request, session.id)).turns.some((turn) =>
          turn.items.some((item) => item.kind === "tool_call" && item.state === "running"),
        ),
      { timeout: 180_000 },
    )
    .toBe(true);
  return session.id;
}

function editor(page: Page) {
  return page.locator('[contenteditable="true"]').first();
}

/** Ctrl+Enter sends with the opposite of the follow-up setting; the default is steer. */
async function queueMessage(page: Page, text: string) {
  await editor(page).click();
  await editor(page).pressSequentially(text);
  await editor(page).press("Control+Enter");
}

test("queued follow-ups wait on the server and run in order after the turn; edits stick", async ({
  page,
  request,
}) => {
  test.setTimeout(600_000);
  const agentId = await signIn(page);
  const sessionId = await startSleepingTurn(page, request, agentId, 45);

  await queueMessage(page, "Q1-FIRST reply with exactly FIRST-OK.");
  await queueMessage(page, "Q1-SECOND reply with exactly SECOND-OK.");
  const queue = page.getByRole("region", { name: "2 queued messages" });
  await expect(queue).toBeVisible({ timeout: 30_000 });
  await expect(queue.getByText("Q1-FIRST reply with exactly FIRST-OK.")).toBeVisible();
  expect((await padcodeQueue(page, sessionId)).messages.map((message) => message.text)).toEqual([
    "Q1-FIRST reply with exactly FIRST-OK.",
    "Q1-SECOND reply with exactly SECOND-OK.",
  ]);
  expect(inputIndex(await view(request, sessionId), "Q1-FIRST")).toBe(-1);

  await queue
    .getByRole("listitem")
    .nth(1)
    .getByRole("button", { name: "Edit queued message" })
    .click();
  await editor(page).press("Control+A");
  await editor(page).pressSequentially("Q1-EDITED reply with exactly EDITED-OK.");
  await editor(page).press("Enter");
  await expect
    .poll(async () => (await padcodeQueue(page, sessionId)).messages.map((message) => message.text))
    .toEqual(["Q1-FIRST reply with exactly FIRST-OK.", "Q1-EDITED reply with exactly EDITED-OK."]);
  await expect(queue.getByText("Q1-EDITED reply with exactly EDITED-OK.")).toBeVisible();

  await expect
    .poll(async () => inputIndex(await view(request, sessionId), "Q1-EDITED"), {
      timeout: 300_000,
    })
    .toBeGreaterThan(-1);
  const after = await view(request, sessionId);
  expect(inputIndex(after, "Q1-FIRST")).toBeGreaterThan(-1);
  expect(inputIndex(after, "Q1-FIRST")).toBeLessThan(inputIndex(after, "Q1-EDITED"));
  expect(inputIndex(after, "Q1-SECOND")).toBe(-1);
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation.getByText("FIRST-OK", { exact: true })).toBeVisible({
    timeout: 120_000,
  });
  await expect(conversation.getByText("EDITED-OK", { exact: true })).toBeVisible({
    timeout: 180_000,
  });
  expect((await padcodeQueue(page, sessionId)).messages).toEqual([]);
});

test("stop holds the queue without sending it; resume sends it", async ({ page, request }) => {
  test.setTimeout(600_000);
  const agentId = await signIn(page);
  const sessionId = await startSleepingTurn(page, request, agentId, 120);

  await queueMessage(page, "Q1-HELD reply with exactly HELD-OK.");
  await expect(page.getByRole("region", { name: "1 queued message" })).toBeVisible({
    timeout: 30_000,
  });

  await page.getByRole("button", { name: "Stop generation", exact: true }).click();
  await expect
    .poll(async () => (await view(request, sessionId)).summary.running, { timeout: 180_000 })
    .toBe(false);
  await expect.poll(async () => (await padcodeQueue(page, sessionId)).held).toBe(true);
  await page.waitForTimeout(10_000);
  const stopped = await view(request, sessionId);
  expect(stopped.summary.running).toBe(false);
  expect(inputIndex(stopped, "Q1-HELD")).toBe(-1);
  expect((await padcodeQueue(page, sessionId)).messages.map((message) => message.text)).toEqual([
    "Q1-HELD reply with exactly HELD-OK.",
  ]);

  await page.getByRole("button", { name: "Resume session" }).click();
  await expect
    .poll(async () => inputIndex(await view(request, sessionId), "Q1-HELD"), { timeout: 60_000 })
    .toBeGreaterThan(-1);
  await expect(
    page.getByRole("region", { name: "Conversation" }).getByText("HELD-OK", { exact: true }),
  ).toBeVisible({ timeout: 180_000 });
  expect(await padcodeQueue(page, sessionId)).toMatchObject({
    sessionId,
    held: false,
    messages: [],
  });
});

test("remove drops a queued message; send now steers one into the running turn", async ({
  page,
  request,
}) => {
  test.setTimeout(600_000);
  const agentId = await signIn(page);
  const sessionId = await startSleepingTurn(page, request, agentId, 60);

  await queueMessage(page, "Q1-REMOVE reply with exactly REMOVE-OK.");
  await queueMessage(page, "Q1-NOW reply with exactly NOW-OK.");
  const queue = page.getByRole("region", { name: "2 queued messages" });
  await expect(queue).toBeVisible({ timeout: 30_000 });

  await queue
    .getByRole("listitem")
    .nth(0)
    .getByRole("button", { name: "Remove queued message" })
    .click();
  await expect
    .poll(async () => (await padcodeQueue(page, sessionId)).messages.map((message) => message.text))
    .toEqual(["Q1-NOW reply with exactly NOW-OK."]);

  await page
    .getByRole("region", { name: "1 queued message" })
    .getByRole("button", { name: "Send now" })
    .click();
  await expect
    .poll(async () => inputIndex(await view(request, sessionId), "Q1-NOW"), { timeout: 30_000 })
    .toBeGreaterThan(-1);
  expect((await view(request, sessionId)).summary.running).toBe(true);
  expect((await padcodeQueue(page, sessionId)).messages).toEqual([]);
  expect(inputIndex(await view(request, sessionId), "Q1-REMOVE")).toBe(-1);
});
