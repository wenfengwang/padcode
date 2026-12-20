import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack, runDir } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-330-access";
const workspace = "/home/user/workspace";
const shots = NodePath.join(runDir, "shots", "agent-access");

test.use({ baseURL: stack.webUrl, viewport: { width: 1600, height: 1000 } });

const authorization = { authorization: `Bearer ${credential}` };

async function paddock<T>(
  request: APIRequestContext,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await request.fetch(`${stack.paddockUrl}/v1${path}`, {
    method,
    headers: authorization,
    timeout: 120_000,
    ...(body === undefined ? {} : { data: body }),
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as T;
}

async function writeFile(request: APIRequestContext, agentId: string, path: string, text: string) {
  const response = await request.put(
    `${stack.paddockUrl}/v1/agents/${agentId}/files/${path.split("/").map(encodeURIComponent).join("/")}`,
    { headers: { ...authorization, "content-type": "application/octet-stream" }, data: text },
  );
  expect(response.ok(), await response.text()).toBe(true);
}

async function deleteSession(request: APIRequestContext, sessionId: string) {
  await request
    .delete(`${stack.paddockUrl}/v1/sessions/${sessionId}`, { headers: authorization })
    .catch(() => undefined);
}

async function waitForTurnEnd(request: APIRequestContext, sessionId: string) {
  await expect
    .poll(
      async () =>
        (await paddock<{ summary: { running: boolean } }>(request, "GET", `/sessions/${sessionId}`))
          .summary.running,
      { timeout: 120_000 },
    )
    .toBe(false);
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

async function settledAt(page: Page, sessionId: string) {
  const response = await page.request.get(`${stack.apiUrl}/read-state`);
  expect(response.status()).toBe(200);
  const { readState } = (await response.json()) as {
    readState: { sessionId: string; settledAt?: string }[];
  };
  return readState.find((entry) => entry.sessionId === sessionId)?.settledAt ?? null;
}

function watchConsole(page: Page) {
  const seen: string[] = [];
  page.on("console", (message) => {
    const text = message.text();
    if (message.type() === "error" || text.includes("EnvironmentNotRegisteredError")) {
      seen.push(`[console.${message.type()}] ${text}`);
    }
  });
  page.on("pageerror", (error) => seen.push(`[pageerror] ${error.name}: ${error.message}`));
  page.on("response", (response) => {
    if (response.status() >= 400) seen.push(`[http ${response.status()}] ${response.url()}`);
  });
  return seen;
}

function expectNoPageErrors(seen: ReadonlyArray<string>) {
  expect.soft(seen.filter((line) => line.includes("EnvironmentNotRegisteredError"))).toEqual([]);
  expect.soft(seen.filter((line) => line.startsWith("[pageerror]"))).toEqual([]);
}

const shot = (page: Page, name: string) =>
  page.screenshot({ path: NodePath.join(shots, `${name}.png`), fullPage: false });

async function signIn(page: Page) {
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  return seedAgent(page);
}

async function openRepliedThread(page: Page, agentId: string, sessionId: string, reply: string) {
  await page.goto(`/${agentId}/${sessionId}`);
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation.getByText(reply, { exact: true }).first()).toBeVisible({
    timeout: 240_000,
  });
  return conversation;
}

test("an agent thread opens content-search matches, settles and un-settles, and offers no fork", async ({
  page,
  request,
}) => {
  test.setTimeout(420_000);
  const seen = watchConsole(page);
  const agentId = await signIn(page);
  const marker = `access-${NodeCrypto.randomUUID().slice(0, 8)}`;
  const word = `findprobe${NodeCrypto.randomBytes(4).toString("hex")}`;
  const tail = `preview-only-${marker}`;
  await writeFile(request, agentId, `${marker}/needle.txt`, `first line\n${word}\n${tail}\n`);
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    { message: { text: "Reply with exactly the word ACCESS-OK and nothing else." } },
  );
  try {
    const conversation = await openRepliedThread(page, agentId, session.id, "ACCESS-OK");
    await waitForTurnEnd(request, session.id);

    const answer = conversation
      .locator("[data-timeline-row-id]")
      .filter({ hasText: "ACCESS-OK" })
      .filter({ hasNotText: "Reply with exactly" })
      .first();
    await answer.hover();
    await expect(answer.getByRole("button", { name: "Reply to this response" })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByRole("button", { name: "Fork from this response" })).toHaveCount(0);
    await shot(page, "01-reply-actions");

    const search = page.getByTestId("project-content-search");
    await page.keyboard.press("ControlOrMeta+Shift+F");
    await expect(search).toBeVisible({ timeout: 30_000 });
    const input = search.locator("input").first();
    await expect(input).toBeEnabled({ timeout: 30_000 });
    await input.fill(word);
    const match = search.getByRole("button").filter({ hasText: word }).first();
    await expect(match).toBeVisible({ timeout: 60_000 });
    await expect(match).toBeEnabled({ timeout: 30_000 });
    await shot(page, "02-content-search");
    await match.click();
    await expect(search).toBeHidden({ timeout: 10_000 });
    await expect(page.getByText(tail).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("needle.txt").first()).toBeVisible();
    await shot(page, "03-match-opened");

    await page.getByRole("button", { name: "Toggle right panel" }).click();
    await conversation.click({ position: { x: 20, y: 20 } });
    await page.keyboard.press("ControlOrMeta+Shift+S");
    await expect
      .poll(async () => await settledAt(page, session.id), { timeout: 30_000 })
      .not.toBeNull();
    if (!page.url().includes(session.id)) await page.goto(`/${agentId}/${session.id}`);
    const statusLine = page.locator("[data-chat-thread-status-line]");
    await expect(statusLine).toContainText("Settled", { timeout: 30_000 });
    const unsettle = statusLine.getByRole("button", { name: "Un-settle" });
    await expect(unsettle).toBeEnabled();
    await shot(page, "04-settled");
    await unsettle.click();
    await expect(statusLine).toHaveCount(0, { timeout: 30_000 });
    await expect
      .poll(async () => await settledAt(page, session.id), { timeout: 30_000 })
      .toBeNull();
    const { metadata } = await paddock<{ metadata: Record<string, unknown> }>(
      request,
      "GET",
      `/sessions/${session.id}`,
    );
    expect(Object.keys(metadata)).not.toContain("settled");
    expect(Object.keys(metadata)).not.toContain("unsettled");
  } finally {
    await deleteSession(request, session.id);
    await request.delete(
      `${stack.paddockUrl}/v1/agents/${agentId}/files/${marker}?recursive=true`,
      {
        headers: authorization,
      },
    );
  }
  expectNoPageErrors(seen);
});

test("an agent thread in a git folder offers its branches and a new branch", async ({
  page,
  request,
}) => {
  test.setTimeout(420_000);
  const seen = watchConsole(page);
  const agentId = await signIn(page);
  const folder = `rb-330-git-${NodeCrypto.randomUUID().slice(0, 8)}`;
  const sh = async (dir: string, script: string) => {
    const result = await paddock<{ exitCode: number; stderr: string }>(
      request,
      "POST",
      `/agents/${agentId}/exec`,
      { command: ["sh", "-c", script], cwd: dir },
    );
    expect(result.exitCode, result.stderr).toBe(0);
  };
  await sh(
    workspace,
    `mkdir -p ${folder} && cd ${folder} && git init --quiet -b main && git config user.name 'Padcode E2E' && git config user.email e2e@padcode.invalid && echo one > tracked.txt && git add -A && git commit --quiet -m initial && git branch rb-330-other`,
  );
  let sessionId: string | null = null;
  try {
    const { session } = await paddock<{ session: { id: string } }>(
      request,
      "POST",
      `/agents/${agentId}/sessions`,
      { cwd: folder, message: { text: "Reply with exactly the word BRANCH-OK and nothing else." } },
    );
    sessionId = session.id;
    await openRepliedThread(page, agentId, session.id, "BRANCH-OK");

    const picker = page.getByRole("combobox", { name: /^Branch: / }).first();
    await expect(picker).toBeVisible({ timeout: 60_000 });
    await expect(picker).toBeEnabled({ timeout: 60_000 });
    await expect(picker).toHaveAccessibleName("Branch: main", { timeout: 30_000 });
    await picker.click();
    const main = page.getByRole("option", { name: /^main/ }).first();
    const other = page.getByRole("option", { name: /rb-330-other/ }).first();
    await expect(main).toBeVisible({ timeout: 30_000 });
    await expect(other).toBeVisible({ timeout: 30_000 });
    await expect(other).not.toHaveAttribute("aria-disabled", "true");
    await expect(other).not.toHaveAttribute("data-disabled", /.*/);
    await page.getByPlaceholder("Search refs...").fill("rb-330-new");
    await expect(page.getByRole("option", { name: 'Create new ref "rb-330-new"' })).toBeVisible({
      timeout: 15_000,
    });
    await shot(page, "10-branch-picker");
    await page.keyboard.press("Escape");
  } finally {
    if (sessionId !== null) await deleteSession(request, sessionId);
    await sh(workspace, `rm -rf ${folder}`);
  }
  expectNoPageErrors(seen);
});

test("a background shell task of an agent thread shows its output and stops from its pane", async ({
  page,
  request,
}) => {
  test.setTimeout(480_000);
  const seen = watchConsole(page);
  const agentId = await signIn(page);
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    {
      message: {
        text: [
          "Use your Bash tool with run_in_background set to true to run the command",
          "`for i in $(seq 1 600); do echo tick-$i; sleep 1; done`.",
          "Do not wait for it and do not check on it. Then reply with exactly the word BG-STARTED",
          "and nothing else.",
        ].join(" "),
      },
    },
  );
  try {
    await openRepliedThread(page, agentId, session.id, "BG-STARTED");

    const details = page.locator("[data-thread-details-card]");
    await expect(details).toBeVisible({ timeout: 30_000 });
    const shells = details.locator('[data-background-category="shells"]');
    await expect(shells).toBeVisible({ timeout: 60_000 });
    await shells.click();
    const row = details.locator('[data-background-row="shell"]').first();
    await expect(row).toBeVisible();
    await row.getByRole("button").first().click();
    const pane = page.getByTestId("background-task-pane");
    await expect(pane).toBeVisible({ timeout: 30_000 });
    await expect(pane.getByText(/tick-\d+/).first()).toBeVisible({ timeout: 120_000 });
    const stop = pane.getByRole("button", { name: "Stop" });
    await expect(stop).toBeVisible({ timeout: 15_000 });
    await shot(page, "20-background-task");
    await stop.click();
    await expect(pane.getByRole("button", { name: "Stop" })).toHaveCount(0, { timeout: 60_000 });
    await expect(pane.getByText(/Stopped/)).toBeVisible();
    await expect(page.getByText("Could not stop the task")).toHaveCount(0);
    await shot(page, "21-background-stopped");
  } finally {
    await deleteSession(request, session.id);
    await request
      .post(`${stack.paddockUrl}/v1/agents/${agentId}/exec`, {
        headers: authorization,
        data: { command: ["sh", "-c", "pkill -f 'tick-' || true"] },
      })
      .catch(() => undefined);
  }
  expectNoPageErrors(seen);
});
