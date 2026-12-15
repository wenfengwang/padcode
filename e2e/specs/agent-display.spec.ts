import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack, runDir } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-display";
const machineName = "Machine 1";
const shots = NodePath.join(runDir, "shots", "agent-display");

test.use({ baseURL: stack.webUrl, viewport: { width: 1600, height: 1000 } });

async function paddock<T>(
  request: APIRequestContext,
  method: "POST" | "PATCH",
  path: string,
  body: unknown,
): Promise<T> {
  const response = await request.fetch(`${stack.paddockUrl}/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${credential}` },
    data: body,
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as T;
}

async function seedAgent(page: Page, request: APIRequestContext): Promise<string> {
  const listed = await page.request.get(`${stack.apiUrl}/paddock/agents`);
  expect(listed.status()).toBe(200);
  const { data } = (await listed.json()) as {
    data: { id: string; metadata: Record<string, unknown> }[];
  };
  const existing = data.find((agent) => agent.metadata.name === agentName);
  const id =
    existing?.id ??
    (
      (await (
        await page.request.post(`${stack.apiUrl}/paddock/agents`, { data: { name: agentName } })
      ).json()) as { id: string }
    ).id;
  await paddock(request, "PATCH", `/agents/${id}`, { metadata: { machineName } });
  return id;
}

const shot = (page: Page, name: string) =>
  page.screenshot({ path: NodePath.join(shots, `${name}.png`), fullPage: false });

test("an agent thread shows its machine, lineage, background and a live background subagent", async ({
  page,
  request,
}) => {
  test.setTimeout(900_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page, request);
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    {
      message: {
        text: [
          "Use the Agent tool with run_in_background set to true to start one general-purpose subagent",
          'with the description "BG sleeper". Its prompt: "Run the bash command `sleep 240`.',
          "Then run `echo AFTER-SLEEP-ONE`. Then run `sleep 20`. Then run `echo AFTER-SLEEP-TWO`.",
          'Then reply with exactly BG-DONE." Right after starting it, reply with exactly LAUNCHED-BG',
          "and end your turn without waiting for the subagent.",
        ].join(" "),
      },
    },
  );

  await page.goto(`/${agentId}/${session.id}`);
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation.getByText("LAUNCHED-BG", { exact: true }).first()).toBeVisible({
    timeout: 240_000,
  });
  await shot(page, "01-launched");

  const details = page.locator("[data-thread-details-card]");
  await expect(details).toBeVisible({ timeout: 30_000 });
  await expect(details).toContainText(machineName);
  await expect(details).not.toContainText(agentId);

  const lineage = details.locator("[data-thread-relationships-panel]");
  await expect(lineage).toContainText("1 running", { timeout: 60_000 });
  await expect(lineage).toContainText("BG sleeper");
  await expect(details.locator('[data-background-category="agents"]')).toContainText("1");
  await shot(page, "02-details");

  await expect(conversation).not.toContainText("Async agent launched");
  const card = conversation.locator("[data-timeline-row-id]").filter({ hasText: "BG sleeper" });
  await expect(card.first()).toBeVisible();

  await lineage.locator("[data-paddock-lineage-row]").first().click();
  const child = page.getByTestId("side-thread-pane");
  await expect(child).toBeVisible();
  await expect(child).toContainText(/Working for/, { timeout: 120_000 });
  await expect(child).toContainText("sleep", { timeout: 120_000 });
  await shot(page, "03-child-sleeping");
  await expect(child).toContainText("BG-DONE", { timeout: 480_000 });
  await expect(child).not.toContainText(/Working for/, { timeout: 60_000 });
  await shot(page, "04-child-done");
  await page.getByRole("button", { name: "Close BG sleeper" }).click();

  await expect(lineage).toContainText("Previous agents", { timeout: 180_000 });
  await expect(conversation).not.toContainText("Async agent launched");
  await shot(page, "05-ended");
});
