import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack, runDir } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-subagent-stop";
const shots = NodePath.join(runDir, "shots", "subagent-stop");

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

test("a running subagent stops from its Lineage row, through the session", async ({
  page,
  request,
}) => {
  test.setTimeout(900_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const sessionId = await createSession(
    request,
    agentId,
    [
      "Use the Agent tool with run_in_background set to true to start one general-purpose subagent",
      'with the description "Long sleeper". Its prompt: "Run the bash command `sleep 600`.',
      'Then reply with exactly SLEEP-DONE." Right after starting it,',
      "reply with exactly LAUNCHED-LONG and end your turn without waiting for the subagent.",
    ].join(" "),
  );

  await page.goto(`/${agentId}/${sessionId}`);
  const conversation = page.getByRole("region", { name: "Conversation" }).first();
  await expect(conversation.getByText("LAUNCHED-LONG", { exact: true }).first()).toBeVisible({
    timeout: 400_000,
  });

  const details = page.locator("[data-thread-details-card]");
  const lineageRow = details.locator("li").filter({
    has: page.locator("[data-paddock-lineage-row]", { hasText: "Long sleeper" }),
  });
  await expect(lineageRow).toBeVisible({ timeout: 60_000 });
  await lineageRow.hover();
  const stop = lineageRow.getByRole("button", { name: "Stop subagent Long sleeper" });
  await expect(stop).toBeVisible();
  await shot(page, "01-lineage-stop");
  await stop.click();

  await expect(details).toContainText("Previous agents", { timeout: 120_000 });
  await expect(lineageRow.getByRole("button", { name: /^Stop subagent/ })).toHaveCount(0);
  await shot(page, "02-lineage-stopped");
});
