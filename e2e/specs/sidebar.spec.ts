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
  const secondId = await createThread(request, agentId, {
    title: second,
    pinned: "2026-12-09T10:00:00.000Z",
  });
  await createThread(request, agentId, { title: archived, archived: "true" });

  await page.goto("/");
  const sidebar = page.getByRole("navigation", { name: "Threads" });
  await expect(sidebar.getByText(first, { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(sidebar.getByText(second, { exact: true })).toBeVisible();
  const firstRow = sidebar.locator("li", { has: page.getByText(first, { exact: true }) });
  await expect(firstRow.getByText(machineName, { exact: true })).toBeVisible();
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
  await secondRow.getByRole("button", { name: "Unpin thread" }).click();
  await expect
    .poll(
      async () =>
        (
          await paddock<{ metadata: Record<string, unknown> }>(
            request,
            "GET",
            `/sessions/${secondId}`,
            undefined,
          )
        ).metadata.pinned ?? null,
      { timeout: 30_000 },
    )
    .toBeNull();
  await expect(secondRow.getByRole("button", { name: "Unpin thread" })).toHaveCount(0);

  const renamedRow = sidebar.locator("li", { has: page.getByText(renamed, { exact: true }) });
  const regenerated = page.waitForResponse((response) =>
    response.url().endsWith(`/paddock/sessions/${firstId}/title`),
  );
  await renamedRow.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Regenerate title" }).click();
  expect((await regenerated).status()).toBe(409);
  await expect(page.getByText("Failed to regenerate thread title")).toBeVisible();
  await expect(page.getByText("The thread has no message to title yet")).toBeVisible();

  await sidebar.getByText(renamed, { exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/${agentId}/${firstId}$`));
});

test("shows a thread's linked pull request and branch from its session metadata", async ({
  page,
  request,
}) => {
  test.setTimeout(180_000);
  const run = NodeCrypto.randomUUID().slice(0, 8);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL((url) => url.href.startsWith(stack.webUrl));
  const agentId = await seedAgent(page);
  const title = `G1 linked ${run}`;
  const threadId = await createThread(request, agentId, {
    title,
    prUrl: "https://github.com/acme/widgets/pull/4242",
    branch: `feature/g1-${run}`,
  });

  await page.goto("/");
  const sidebar = page.getByRole("navigation", { name: "Threads" });
  const row = sidebar.locator("li", { has: page.getByText(title, { exact: true }) });
  await expect(row).toBeVisible({ timeout: 60_000 });
  const badge = row.getByRole("link", { name: /PR #4242/ });
  await expect(badge).toBeVisible({ timeout: 30_000 });

  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy" }).hover();
  await expect(page.getByRole("menuitem", { name: "Branch" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  await sidebar.getByText(title, { exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/${agentId}/${threadId}$`));
  const details = page.getByRole("region", { name: "Thread details" });
  await expect(details.getByRole("button", { name: "Pull request #4242" })).toBeVisible({
    timeout: 30_000,
  });
  await page.getByRole("button", { name: "Toggle right panel" }).click();
  const panel = page.getByRole("region", { name: "Workspace panel" });
  await panel.getByRole("button", { name: /Linked items/ }).click();
  await expect(panel.getByText(/4242/).first()).toBeVisible({ timeout: 30_000 });

  await paddock(request, "PATCH", `/sessions/${threadId}`, { metadata: { prUrl: null } });
  await expect(badge).toHaveCount(0, { timeout: 30_000 });
});
