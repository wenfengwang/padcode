import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-f2-sidebar";
const machineName = "rb-sbar-machine";

test.use({ baseURL: stack.webUrl });

async function paddock<T>(
  request: APIRequestContext,
  method: "GET" | "POST" | "PATCH",
  path: string,
  body: unknown,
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

async function readStateOf(page: Page, sessionId: string) {
  const response = await page.request.get(`${stack.apiUrl}/read-state`);
  expect(response.status()).toBe(200);
  const { readState } = (await response.json()) as {
    readState: { sessionId: string; pinnedAt?: string; pinOrder?: string }[];
  };
  return readState.find((entry) => entry.sessionId === sessionId) ?? null;
}

async function createThread(
  request: APIRequestContext,
  agentId: string,
  metadata: Record<string, string>,
): Promise<string> {
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    { metadata },
  );
  return session.id;
}

test("lists the agent's threads from Paddock and follows metadata changes", async ({
  page,
  request,
}) => {
  test.setTimeout(180_000);
  const run = NodeCrypto.randomUUID().slice(0, 8);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL((url) => url.href.startsWith(stack.webUrl));
  const agentId = await seedAgent(page);
  await paddock(request, "PATCH", `/agents/${agentId}`, { metadata: { machineName } });
  const first = `F2 first ${run}`;
  const second = `F2 second ${run}`;
  const archived = `F2 archived ${run}`;
  const firstId = await createThread(request, agentId, { title: first });
  const secondId = await createThread(request, agentId, { title: second });
  const pinned = await page.request.put(`${stack.apiUrl}/read-state/${secondId}`, {
    data: { pinned: true, pinOrder: "n" },
  });
  expect(pinned.status(), await pinned.text()).toBe(200);
  await createThread(request, agentId, { title: archived, archived: "true" });

  await page.goto("/");
  const sidebar = page.getByRole("navigation", { name: "Sessions" });
  await expect(sidebar.getByText(first, { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(sidebar.getByText(second, { exact: true })).toBeVisible();
  const firstRow = sidebar.locator("li", { has: page.getByText(first, { exact: true }) });
  await expect(firstRow.getByText(agentName, { exact: true })).toBeVisible();
  await expect(firstRow.getByText(machineName, { exact: true })).toHaveCount(0);
  await expect(page.getByText(archived, { exact: true })).toHaveCount(0);

  const before = await paddock<{ summary: { lastActivityAt: string } }>(
    request,
    "GET",
    `/sessions/${firstId}`,
    undefined,
  );
  const renamed = `F2 renamed ${run}`;
  const after = await paddock<{
    metadata: Record<string, unknown>;
    summary: { lastActivityAt: string };
  }>(request, "PATCH", `/sessions/${firstId}`, { metadata: { title: renamed } });
  expect(after.metadata.title).toBe(renamed);
  expect(after.summary.lastActivityAt).toBe(before.summary.lastActivityAt);
  await expect(sidebar.getByText(renamed, { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(first, { exact: true })).toHaveCount(0);

  page.on("dialog", (dialog) => void dialog.accept());
  const secondRow = sidebar.locator("li", { has: page.getByText(second, { exact: true }) });
  await secondRow.hover();
  await secondRow.getByRole("button", { name: "Unpin session" }).click();
  await expect
    .poll(async () => (await readStateOf(page, secondId))?.pinnedAt ?? null, { timeout: 30_000 })
    .toBeNull();
  await expect(secondRow.getByRole("button", { name: "Unpin session" })).toHaveCount(0);
  const shared = await paddock<{ metadata: Record<string, unknown> }>(
    request,
    "GET",
    `/sessions/${secondId}`,
    undefined,
  );
  expect(Object.keys(shared.metadata)).not.toContain("pinned");
  expect(Object.keys(shared.metadata)).not.toContain("pinOrder");
  expect(Object.keys(shared.metadata)).not.toContain("unsettled");

  const renamedRow = sidebar.locator("li", { has: page.getByText(renamed, { exact: true }) });
  const regenerated = page.waitForResponse((response) =>
    response.url().endsWith(`/paddock/sessions/${firstId}/title`),
  );
  await renamedRow.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Regenerate title" }).click();
  expect((await regenerated).status()).toBe(409);
  await expect(page.getByText("Failed to regenerate session title")).toBeVisible();
  await expect(page.getByText("The thread has no message to title yet")).toBeVisible();

  await sidebar.getByText(renamed, { exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/${agentId}/${firstId}$`));
});
