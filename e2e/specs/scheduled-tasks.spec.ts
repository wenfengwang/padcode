import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-scheduled-tasks";
const title = `E2E scheduled ${NodeCrypto.randomBytes(4).toString("hex")}`;

test.use({ baseURL: stack.webUrl });

async function signIn(page: Page): Promise<string> {
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const listed = await page.request.get(`${stack.apiUrl}/paddock/agents`);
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

/** The agent's sessions a run of the task started, by their title. */
async function taskSessions(request: APIRequestContext, agentId: string) {
  const response = await request.get(
    `${stack.paddockUrl}/v1/agents/${agentId}/sessions?limit=200`,
    {
      headers: { authorization: `Bearer ${credential}` },
    },
  );
  expect(response.ok(), await response.text()).toBe(true);
  const { data } = (await response.json()) as {
    data: { id: string; metadata: Record<string, unknown> }[];
  };
  return data.filter((session) => session.metadata.title === title);
}

test("a scheduled task starts a thread as the user on time, and runs once more on demand", async ({
  page,
  request,
}) => {
  test.setTimeout(480_000);
  const agentId = await signIn(page);
  const created = await page.request.post(`${stack.apiUrl}/scheduled-tasks`, {
    data: {
      agentId,
      cwd: null,
      sessionId: null,
      title,
      prompt: "Reply with exactly the word SCHEDULED-OK and nothing else.",
      enabled: true,
      schedule: { type: "interval", everyMs: 60_000 },
      newSession: { config: {} },
      timeZone: "UTC",
    },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const task = (await created.json()) as { id: string };

  await page.goto("/settings/scheduled-tasks");
  await expect(page.getByText(title).first()).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "New task" }).click();
  const dialog = page.getByRole("dialog", { name: "New task" });
  await expect(dialog.getByRole("button", { name: "On webhook" })).toBeDisabled();
  await expect(dialog.getByText("Padcode does not run webhook tasks yet.")).toBeVisible();
  await expect(dialog.getByLabel("Checkout")).toHaveText("Use the workspace checkout");
  await page.keyboard.press("Escape");

  await expect
    .poll(async () => (await taskSessions(request, agentId)).length, { timeout: 150_000 })
    .toBeGreaterThan(0);
  const paused = await page.request.patch(`${stack.apiUrl}/scheduled-tasks/${task.id}`, {
    data: { enabled: false },
  });
  expect(((await paused.json()) as { nextRunAt: string | null }).nextRunAt).toBeNull();

  const [session] = await taskSessions(request, agentId);
  await page.goto(`/${agentId}/${session!.id}`);
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation.getByText("SCHEDULED-OK", { exact: true }).first()).toBeVisible({
    timeout: 180_000,
  });
  await expect(page.locator('[data-user-message-attribution="automation"]')).toHaveCount(1);

  const before = new Set((await taskSessions(request, agentId)).map((each) => each.id));
  const ran = await page.request.post(`${stack.apiUrl}/scheduled-tasks/${task.id}/run`);
  expect(((await ran.json()) as { lastRunStatus: string }).lastRunStatus).toBe("succeeded");
  await expect
    .poll(async () => (await taskSessions(request, agentId)).some((each) => !before.has(each.id)))
    .toBe(true);

  const removed = await page.request.delete(`${stack.apiUrl}/scheduled-tasks/${task.id}`);
  expect(removed.status()).toBe(204);
});
