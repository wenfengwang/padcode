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

async function authoredAt(request: APIRequestContext, sessionId: string) {
  const response = await request.get(`${stack.apiUrl}/read-state`);
  expect(response.status()).toBe(200);
  const { readState } = (await response.json()) as {
    readState: { sessionId: string; latestUserAuthoredMessageAt?: string }[];
  };
  return (
    readState.find((entry) => entry.sessionId === sessionId)?.latestUserAuthoredMessageAt ?? null
  );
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
  const send = async (sessionId: string, text: string) => {
    const before = await authoredAt(page.request, sessionId);
    await paddock(
      request,
      "POST",
      `/sessions/${sessionId}/messages`,
      { message: { text } },
      userId,
    );
    await expect
      .poll(async () => await authoredAt(page.request, sessionId), { timeout: 60_000 })
      .not.toBe(before);
  };
  const older = await create(olderTitle);
  await send(older, "first message in the older thread");
  const newer = await create(newerTitle);
  await send(newer, "first message in the newer thread");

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
    const beforeConfig = await authoredAt(page.request, older);
    await paddock(request, "PATCH", `/sessions/${older}/config`, { effort: "low" }, userId);
    await expect
      .poll(async () => (await readSession(request, older)).summary.lastActivityAt, {
        timeout: 30_000,
      })
      .not.toBe(configured.summary.lastActivityAt);
    const newerSent = Date.parse(String(await authoredAt(page.request, newer)));
    expect(Date.parse((await readSession(request, older)).summary.lastActivityAt)).toBeGreaterThan(
      newerSent,
    );
    for (let check = 0; check < 5; check += 1) {
      await page.waitForTimeout(2_000);
      expect(await above(sidebar, newerTitle, olderTitle)).toBe(true);
    }
    const afterConfig = await readSession(request, older);
    expect(afterConfig.metadata.latestUserMessageAt).toBe(configured.metadata.latestUserMessageAt);
    expect(await authoredAt(page.request, older)).toBe(beforeConfig);

    await send(older, "a new message in the older thread");
    await expect.poll(() => above(sidebar, olderTitle, newerTitle), { timeout: 60_000 }).toBe(true);
  } finally {
    await setBoringSidebar(page, false);
  }
});
