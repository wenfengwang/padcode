import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-s6-search";

test.use({ baseURL: stack.webUrl });

interface SearchResult {
  readonly sessions: ReadonlyArray<{
    readonly agentId: string;
    readonly sessionId: string;
    readonly hits: ReadonlyArray<{ readonly kind: string; readonly snippet: string }>;
  }>;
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

async function startSession(
  request: APIRequestContext,
  agentId: string,
  text: string,
  metadata: Record<string, unknown> = {},
) {
  const response = await request.post(`${stack.paddockUrl}/v1/agents/${agentId}/sessions`, {
    headers: { authorization: `Bearer ${credential}` },
    data: { message: { text, metadata } },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return ((await response.json()) as { session: { id: string } }).session.id;
}

async function search(page: Page, query: string): Promise<SearchResult> {
  const response = await page.request.get(
    `${stack.apiUrl}/search?${new URLSearchParams({ q: query }).toString()}`,
  );
  expect(response.status()).toBe(200);
  return (await response.json()) as SearchResult;
}

test("search finds a seeded thread by its message and the reply, also from the sidebar", async ({
  page,
  request,
}) => {
  test.setTimeout(420_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const word = `probe${NodeCrypto.randomBytes(4).toString("hex")}`;
  const reply = `REPLY${word.toUpperCase()}`;
  const sessionId = await startSession(
    request,
    agentId,
    `Search ${word}: reply with exactly the word ${reply} and nothing else.`,
  );

  const kinds = async (query: string) =>
    (await search(page, query)).sessions
      .filter((session) => session.sessionId === sessionId && session.agentId === agentId)
      .flatMap((session) => session.hits.map((hit) => hit.kind));
  await expect.poll(() => kinds(word), { timeout: 120_000, intervals: [1000] }).toContain("user");
  await expect
    .poll(async () => (await kinds(reply)).includes("assistant"), {
      timeout: 240_000,
      intervals: [2000],
    })
    .toBe(true);
  expect((await search(page, `${word}zz`)).sessions).toHaveLength(0);

  await page.goto("/");
  await page.getByRole("combobox", { name: "Search sessions" }).fill(reply);
  await expect(
    page.locator("#sidebar-thread-search-results").getByText(`Search ${word}`).first(),
  ).toBeVisible({ timeout: 60_000 });
});

test("search finds a thread by the written text in its metadata and leaves it out once archived", async ({
  page,
  request,
}) => {
  test.setTimeout(240_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const word = `probe${NodeCrypto.randomBytes(4).toString("hex")}`;
  const quote = `[Assistant quote](t3-citation://v1/${agentId}/ses_x/msg_x?${new URLSearchParams({
    text: `quoted ${word}`,
    start: "0",
    end: "10",
    prefix: "",
    suffix: "",
  })})`;
  const sessionId = await startSession(
    request,
    agentId,
    `[assistant-quote-1] asked\n\n<assistant_citations>\nPROVIDER${word}\n</assistant_citations>`,
    { app: "paddock-code", text: `${quote} asked` },
  );
  const snippets = async (query: string) =>
    (await search(page, query)).sessions
      .filter((session) => session.sessionId === sessionId)
      .flatMap((session) => session.hits.filter((hit) => hit.kind === "user"))
      .map((hit) => hit.snippet);

  await expect
    .poll(() => snippets(word), { timeout: 120_000, intervals: [1000] })
    .toContain(`quoted ${word} asked`);
  expect(await snippets(`PROVIDER${word}`)).toEqual([]);

  const archived = await request.patch(`${stack.paddockUrl}/v1/sessions/${sessionId}`, {
    headers: { authorization: `Bearer ${credential}` },
    data: { metadata: { archived: "true" } },
  });
  expect(archived.ok(), await archived.text()).toBe(true);
  await expect.poll(() => snippets(word), { timeout: 60_000, intervals: [1000] }).toEqual([]);
});
