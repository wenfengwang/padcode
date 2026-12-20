import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-terminal";
const authorization = { authorization: `Bearer ${credential}` };

test.use({ baseURL: stack.webUrl });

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

async function createSession(request: APIRequestContext, agentId: string): Promise<string> {
  const response = await request.post(`${stack.paddockUrl}/v1/agents/${agentId}/sessions`, {
    headers: authorization,
    data: {},
  });
  expect(response.ok(), await response.text()).toBe(true);
  return ((await response.json()) as { session: { id: string } }).session.id;
}

async function readFile(request: APIRequestContext, agentId: string, path: string) {
  const response = await request.get(`${stack.paddockUrl}/v1/agents/${agentId}/files/${path}`, {
    headers: authorization,
  });
  return response.ok() ? (await response.text()).trim() : null;
}

test("opens a thread terminal on the agent and runs a command in it", async ({ page, request }) => {
  test.setTimeout(240_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const sessionId = await createSession(request, agentId);
  const output = `f6-terminal-${sessionId}.txt`;

  await page.goto(`/${agentId}/${sessionId}`);
  await expect(page.getByRole("combobox", { name: "Search sessions" })).toBeVisible({
    timeout: 60_000,
  });
  await page.keyboard.press("ControlOrMeta+j");
  const input = page.getByRole("textbox", { name: "Terminal input" });
  await expect(input).toBeVisible({ timeout: 60_000 });

  await expect
    .poll(
      async () => {
        const response = await request.get(
          `${stack.paddockUrl}/v1/agents/${agentId}/terminals/${sessionId}--term-1`,
          { headers: authorization },
        );
        return response.ok() ? ((await response.json()) as { state: string }).state : null;
      },
      { timeout: 120_000 },
    )
    .toBe("running");

  await input.focus();
  await page.keyboard.type(`echo F6-$((6*7)) > ${output}\n`);
  await expect
    .poll(async () => await readFile(request, agentId, output), { timeout: 60_000 })
    .toBe("F6-42");
});
