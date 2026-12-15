import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack, runDir } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-subagent";
const shots = NodePath.join(runDir, "shots", "subagent-side-thread");

test.use({ baseURL: stack.webUrl, viewport: { width: 1600, height: 1000 } });

async function createSession(request: APIRequestContext, agentId: string, text: string) {
  const response = await request.fetch(`${stack.paddockUrl}/v1/agents/${agentId}/sessions`, {
    method: "POST",
    headers: { authorization: `Bearer ${credential}` },
    data: { message: { text } },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return ((await response.json()) as { session: { id: string } }).session.id;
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
  return ((await created.json()) as { id: string }).id;
}

const shot = (page: Page, name: string) =>
  page.screenshot({ path: NodePath.join(shots, `${name}.png`), fullPage: false });

test("a subagent opens as a side thread: a right panel tab, live, and its own route", async ({
  page,
  request,
}) => {
  test.setTimeout(900_000);
  // Nothing on the way may name a child thread to the Padcode API or to Paddock as a session.
  const childAsSession: string[] = [];
  page.on("request", (sent) => {
    const url = decodeURIComponent(sent.url());
    if (!url.startsWith(stack.apiUrl) && !url.startsWith(stack.paddockUrl)) return;
    if (url.includes("~") || (url.endsWith("/paddock/token") && sent.postData()?.includes("~"))) {
      childAsSession.push(`${sent.method()} ${url} ${sent.postData() ?? ""}`);
    }
  });
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const sessionId = await createSession(
    request,
    agentId,
    [
      "Use the Agent tool with run_in_background set to true to start one general-purpose subagent",
      'with the description "BG sleeper". Its prompt: "Run the bash command `sleep 90`.',
      'Then run `echo AFTER-SLEEP`. Then reply with exactly BG-DONE." Right after starting it,',
      "reply with exactly LAUNCHED-BG and end your turn without waiting for the subagent.",
    ].join(" "),
  );

  await page.goto(`/${agentId}/${sessionId}`);
  const conversation = page.getByRole("region", { name: "Conversation" }).first();
  await expect(conversation.getByText("LAUNCHED-BG", { exact: true }).first()).toBeVisible({
    timeout: 400_000,
  });
  const card = conversation.locator('button[data-v2-item-type="subagent"]').first();
  await expect(card).toContainText("BG sleeper", { timeout: 60_000 });

  // The modifier opens it in the main view, on a route of its own that a reload keeps.
  await card.click({ modifiers: ["ControlOrMeta"], timeout: 30_000 });
  await expect(page).toHaveURL(new RegExp(`/${agentId}/${sessionId}~[^/]+$`));
  await page.reload();
  const main = page.getByRole("region", { name: "Conversation" });
  await expect(main).toContainText("Subagent of", { timeout: 60_000 });
  const mainBar = page.locator('[data-chat-composer-overlay="true"]');
  await expect(mainBar).toContainText(/Working/, { timeout: 60_000 });
  await expect(mainBar).toContainText("Runs on its own");
  await expect(page.getByTestId("composer-editor")).toHaveCount(0);
  await expect(page.locator("[data-chat-header]")).toContainText("BG sleeper");
  await shot(page, "01-main-view-running");

  // Its bar leads back to the parent thread.
  await mainBar.getByRole("button", { name: "Open parent" }).click({ timeout: 30_000 });
  await expect(page).toHaveURL(new RegExp(`/${agentId}/${sessionId}$`));
  await expect(conversation.getByText("LAUNCHED-BG", { exact: true }).first()).toBeVisible({
    timeout: 60_000,
  });

  // Lineage opens it as a tab of this thread's right panel.
  const details = page.locator("[data-thread-details-card]");
  const lineageRow = details.locator("[data-paddock-lineage-row]").first();
  await expect(lineageRow).toContainText("BG sleeper", { timeout: 60_000 });
  await lineageRow.click({ timeout: 30_000 });
  const pane = page.getByTestId("side-thread-pane");
  await expect(pane).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/${agentId}/${sessionId}$`));
  const tab = page.locator("[data-active-tab]").filter({ hasText: "BG sleeper" });
  await expect(tab).toHaveCount(1);
  const header = pane.getByTestId("subagent-pane-header");
  await expect(header).toContainText("general-purpose › BG sleeper");
  await expect(header).toContainText("Running");
  await expect(header.getByRole("button", { name: "Stop" })).toBeVisible();
  await expect(pane).toContainText("Subagent of");
  const bar = pane.locator('[data-chat-composer-overlay="true"]');
  await expect(bar).toContainText(/Working/);
  await expect(pane).toContainText("sleep", { timeout: 120_000 });
  await shot(page, "02-tab-running");

  // The timeline card opens the same tab, not a second one.
  await card.click({ timeout: 30_000 });
  await expect(page.locator("[data-active-tab]").filter({ hasText: "BG sleeper" })).toHaveCount(1);
  await expect(pane).toHaveCount(1);

  // The open tab follows the subagent live to its end.
  await expect(pane).toContainText("BG-DONE", { timeout: 480_000 });
  await expect(bar).toContainText(/Completed in/, { timeout: 60_000 });
  await expect(header).toContainText("Done");
  await expect(header.getByRole("button", { name: "Stop" })).toHaveCount(0);
  await shot(page, "03-tab-done");

  expect(childAsSession).toEqual([]);
});
