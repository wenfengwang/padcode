import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack, runDir } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-thread-facts";
const shots = NodePath.join(runDir, "shots", "thread-facts");

test.use({ baseURL: stack.webUrl, viewport: { width: 1600, height: 1000 } });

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

const composer = (page: Page) => page.locator('[contenteditable="true"]').first();

const reply = (marker: string) => new RegExp(`^\\s*${marker}\\W*$`);

test("ArrowUp recalls the agent thread's prompts, newest first, and a reply's quote opens its response", async ({
  page,
  request,
}) => {
  test.setTimeout(900_000);
  const seen = watchConsole(page);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const first = "FACTS-ONE reply with exactly ONE-OK";
  const second = "FACTS-TWO reply with exactly TWO-OK";
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    { message: { text: first } },
  );

  await page.goto(`/${agentId}/${session.id}`);
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation.getByText(reply("ONE-OK")).first()).toBeVisible({
    timeout: 240_000,
  });

  const editor = composer(page);
  await editor.click();
  await editor.pressSequentially(second);
  await editor.press("Enter");
  await expect(conversation.getByText(reply("TWO-OK")).first()).toBeVisible({
    timeout: 240_000,
  });
  await expect(editor).toHaveText("");
  await shot(page, "01-two-replies");

  await editor.click();
  await editor.press("ArrowUp");
  await expect(editor).toHaveText(second, { timeout: 10_000 });
  await editor.press("ArrowUp");
  await expect(editor).toHaveText(first, { timeout: 10_000 });
  await editor.press("ArrowDown");
  await expect(editor).toHaveText(second, { timeout: 10_000 });
  await shot(page, "02-recalled");
  await editor.press("ControlOrMeta+a");
  await editor.press("Backspace");
  await expect(editor).toHaveText("");

  const answer = conversation
    .locator("[data-timeline-row-id]")
    .filter({ hasText: "TWO-OK" })
    .filter({ hasNotText: "FACTS-TWO" });
  await answer.first().hover();
  await answer.first().getByRole("button", { name: "Reply to this response" }).click();
  await editor.click();
  await editor.pressSequentially("FACTS-THREE reply with exactly THREE-OK");
  await editor.press("Enter");
  const replyRow = conversation
    .locator("[data-timeline-row-id]")
    .filter({ hasText: "FACTS-THREE" });
  const quoteLink = replyRow.getByRole("link", {
    name: "Go to the response this replies to: TWO-OK",
  });
  await expect(quoteLink).toHaveCount(1, { timeout: 60_000 });
  await expect(conversation.getByText(reply("THREE-OK")).first()).toBeVisible({
    timeout: 240_000,
  });

  await page.evaluate(() => {
    const state = window as unknown as { __citationHighlighted?: string[] };
    state.__citationHighlighted = [];
    new MutationObserver((records) => {
      for (const record of records) {
        const target = record.target as HTMLElement;
        if (target.dataset.citationHighlighted === "true") {
          state.__citationHighlighted?.push(target.dataset.assistantCitationSource ?? "?");
        }
      }
    }).observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ["data-citation-highlighted"],
    });
  });
  await quoteLink.click();
  await expect(page).toHaveURL(/citation/i, { timeout: 10_000 });
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            (window as unknown as { __citationHighlighted?: string[] }).__citationHighlighted
              ?.length ?? 0,
        ),
      { timeout: 30_000 },
    )
    .toBeGreaterThan(0);
  await shot(page, "03-quote-opened");
  await expect(page.getByText("The cited response is unavailable")).toHaveCount(0);
  await expect(page.getByText("Could not load the cited response")).toHaveCount(0);
  await expect(page.getByText("The citation does not refer to an assistant response")).toHaveCount(
    0,
  );

  expectNoPageErrors(seen);
});

test("the agent's todo list shows in Thread Details under Tasks", async ({ page, request }) => {
  test.setTimeout(600_000);
  const seen = watchConsole(page);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    {
      message: {
        text: [
          "Use your todo tool (TodoWrite) to create a todo list with exactly two items,",
          "'alpha' and 'beta', both with status pending. Do not mark either item in progress",
          "or completed. Then reply with exactly TODO-DONE and nothing else.",
        ].join(" "),
      },
    },
  );

  await page.goto(`/${agentId}/${session.id}`);
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation.getByText(reply("TODO-DONE")).first()).toBeVisible({
    timeout: 300_000,
  });
  await shot(page, "10-todo-reply");

  const view = await paddock<{
    items?: unknown[];
    turns?: { items: unknown[] }[];
  }>(request, "GET", `/sessions/${session.id}/view`);
  const viewItems = [
    ...(view.items ?? []),
    ...(view.turns ?? []).flatMap((turn) => turn.items),
  ] as Array<{ kind: string; entries?: { text: string; status: string }[] }>;
  const planItems = viewItems.filter((item) => item.kind === "plan");
  expect(planItems.length, "the harness emitted no plan item for the todo list").toBeGreaterThan(0);

  const details = page.locator("[data-thread-details-card]");
  await expect(details).toBeVisible({ timeout: 30_000 });
  await details.click({ button: "right", position: { x: 8, y: 8 } });
  const tasksItem = page.getByRole("menuitemcheckbox", { name: "Agent tasks" });
  await expect(tasksItem).toBeVisible();
  if ((await tasksItem.getAttribute("aria-checked")) !== "true") await tasksItem.click();
  await page.keyboard.press("Escape");

  await expect(details).toContainText("Tasks", { timeout: 30_000 });
  const expand = details.getByRole("button", { name: /^Expand tasks, \d of 2 completed$/ });
  await expect(expand).toBeVisible({ timeout: 30_000 });
  await expand.click();
  const list = details.locator("[data-thread-details-task-list]");
  await expect(list).toContainText("alpha");
  await expect(list).toContainText("beta");
  await expect(list.locator("li")).toHaveCount(2);
  await shot(page, "11-details-tasks");

  expectNoPageErrors(seen);
});
