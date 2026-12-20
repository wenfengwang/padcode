import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentNames = ["rb-330-dir-a", "rb-330-dir-b"];

test.use({ baseURL: stack.webUrl });

async function seedAgent(page: Page, name: string): Promise<string> {
  const listed = await page.request.get(`${stack.apiUrl}/paddock/agents`);
  expect(listed.status()).toBe(200);
  const { data } = (await listed.json()) as {
    data: { id: string; metadata: Record<string, unknown> }[];
  };
  const existing = data.find((agent) => agent.metadata.name === name);
  if (existing) return existing.id;
  const created = await page.request.post(`${stack.apiUrl}/paddock/agents`, { data: { name } });
  expect(created.status()).toBe(200);
  return ((await created.json()) as { id: string }).id;
}

async function openPalette(page: Page) {
  const palette = page.getByRole("dialog");
  await expect(async () => {
    await page.keyboard.press("ControlOrMeta+k");
    await expect(palette).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  return palette;
}

test("the palette finds a thread by its message text and names the agent's machine", async ({
  page,
  request,
}) => {
  test.setTimeout(420_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const [agentId] = await Promise.all(agentNames.map((name) => seedAgent(page, name)));
  const word = `dirprobe${NodeCrypto.randomBytes(4).toString("hex")}`;
  const title = `Directory ${NodeCrypto.randomBytes(3).toString("hex")}`;
  const created = await request.post(`${stack.paddockUrl}/v1/agents/${agentId}/sessions`, {
    headers: { authorization: `Bearer ${credential}` },
    data: { message: { text: `Palette ${word}` }, metadata: { title } },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const sessionId = ((await created.json()) as { session: { id: string } }).session.id;
  await expect
    .poll(
      async () => {
        const response = await page.request.get(
          `${stack.apiUrl}/search?${new URLSearchParams({ q: word }).toString()}`,
        );
        const body = (await response.json()) as {
          sessions: ReadonlyArray<{ sessionId: string }>;
        };
        return body.sessions.some((session) => session.sessionId === sessionId);
      },
      { timeout: 120_000, intervals: [1000] },
    )
    .toBe(true);

  await page.goto("/");
  await expect(page.getByRole("navigation", { name: "Sessions" })).toBeVisible({
    timeout: 180_000,
  });
  const palette = await openPalette(page);
  const input = palette.locator("input").first();
  await input.fill(word);
  await expect(palette.getByRole("option", { name: new RegExp(title) })).toBeVisible({
    timeout: 60_000,
  });

  await input.fill(title);
  const row = palette.getByRole("option", { name: new RegExp(title) }).first();
  await expect(row).toBeVisible({ timeout: 60_000 });
  await expect(row).toContainText(agentNames[0]!);
  await expect(row).not.toContainText("Remote");
});
