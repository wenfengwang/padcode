import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-ts-sort";

test.use({ baseURL: stack.webUrl });

interface PaddockSession {
  readonly metadata: Record<string, unknown>;
  readonly summary: { readonly lastActivityAt: string };
}

async function paddock<T>(
  request: APIRequestContext,
  method: "GET" | "POST" | "PATCH",
  path: string,
  body?: unknown,
  author?: string,
): Promise<T> {
  const response = await request.fetch(`${stack.paddockUrl}/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${credential}`,
      ...(author === undefined ? {} : { "paddock-author": JSON.stringify({ id: author }) }),
    },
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

const readSession = (request: APIRequestContext, sessionId: string) =>
  paddock<PaddockSession>(request, "GET", `/sessions/${sessionId}`);

const authoredAt = async (request: APIRequestContext, sessionId: string) =>
  (await readSession(request, sessionId)).metadata.latestUserAuthoredMessageAt ?? null;

async function send(request: APIRequestContext, sessionId: string, text: string, userId: string) {
  const before = await authoredAt(request, sessionId);
  await paddock(request, "POST", `/sessions/${sessionId}/messages`, { message: { text } }, userId);
  await expect
    .poll(async () => await authoredAt(request, sessionId), { timeout: 60_000 })
    .not.toBe(before);
}

async function above(list: Locator, upper: string, lower: string): Promise<boolean> {
  const rows = await list.locator("li").allInnerTexts();
  const at = (title: string) => rows.findLastIndex((row) => row.includes(title));
  return at(upper) !== -1 && at(lower) !== -1 && at(upper) < at(lower);
}

async function setBoringSidebar(page: Page, on: boolean) {
  await page.goto("/settings/labs");
  const boring = page.getByRole("switch", { name: "Boring sidebar (group by workspace)" });
  await expect(boring).toBeVisible({ timeout: 60_000 });
  if ((await boring.getAttribute("aria-checked")) !== String(on)) await boring.click();
  await expect(boring).toHaveAttribute("aria-checked", String(on));
}

test("a config-only change leaves the thread in place; a user message moves it up", async ({
  page,
  request,
}) => {
  test.setTimeout(300_000);
  const run = NodeCrypto.randomUUID().slice(0, 8);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL((url) => url.href.startsWith(stack.webUrl));
  const me = await page.request.get(`${stack.apiUrl}/me`);
  const { userId } = (await me.json()) as { userId: string };
  const agentId = await seedAgent(page);

  const olderTitle = `TS older ${run}`;
  const newerTitle = `TS newer ${run}`;
  const create = async (title: string) =>
    (
      await paddock<{ session: { id: string } }>(request, "POST", `/agents/${agentId}/sessions`, {
        metadata: { title },
      })
    ).session.id;
  const older = await create(olderTitle);
  await send(request, older, "first message in the older thread", userId);
  const newer = await create(newerTitle);
  await send(request, newer, "first message in the newer thread", userId);

  await setBoringSidebar(page, true);
  try {
    await page.goto("/");
    const sidebar = page.getByRole("navigation", { name: "Threads" });
    const olderRow = sidebar.getByText(olderTitle, { exact: true });
    const newerRow = sidebar.getByText(newerTitle, { exact: true });
    await expect(olderRow).toBeVisible({ timeout: 60_000 });
    await expect(newerRow).toBeVisible();
    await expect.poll(() => above(sidebar, newerTitle, olderTitle), { timeout: 30_000 }).toBe(true);

    const configured = await readSession(request, older);
    await paddock(request, "PATCH", `/sessions/${older}/config`, { effort: "low" }, userId);
    await expect
      .poll(async () => (await readSession(request, older)).summary.lastActivityAt, {
        timeout: 30_000,
      })
      .not.toBe(configured.summary.lastActivityAt);
    const newerSent = Date.parse(String(await authoredAt(request, newer)));
    expect(Date.parse((await readSession(request, older)).summary.lastActivityAt)).toBeGreaterThan(
      newerSent,
    );
    for (let check = 0; check < 5; check += 1) {
      await page.waitForTimeout(2_000);
      expect(await above(sidebar, newerTitle, olderTitle)).toBe(true);
    }
    const afterConfig = await readSession(request, older);
    expect(afterConfig.metadata.latestUserMessageAt).toBe(configured.metadata.latestUserMessageAt);
    expect(afterConfig.metadata.latestUserAuthoredMessageAt).toBe(
      configured.metadata.latestUserAuthoredMessageAt,
    );

    await send(request, older, "a new message in the older thread", userId);
    await expect.poll(() => above(sidebar, olderTitle, newerTitle), { timeout: 60_000 }).toBe(true);
  } finally {
    await setBoringSidebar(page, false);
  }
});
