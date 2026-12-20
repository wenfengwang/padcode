import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack, runDir } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const authorization = { authorization: `Bearer ${credential}` };
const agentName = "rb-e2e-draft-files";
const shots = NodePath.join(runDir, "shots", "draft-files");

test.use({ baseURL: stack.webUrl, viewport: { width: 1600, height: 1000 } });

async function writeFile(request: APIRequestContext, agentId: string, path: string, text: string) {
  const response = await request.put(
    `${stack.paddockUrl}/v1/agents/${agentId}/files/${path.split("/").map(encodeURIComponent).join("/")}`,
    { headers: { ...authorization, "content-type": "application/octet-stream" }, data: text },
  );
  expect(response.ok(), await response.text()).toBe(true);
}

async function seedAgent(page: Page): Promise<string> {
  const listed = await page.request.get(`${stack.apiUrl}/paddock/agents`);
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

test("a file picked from the command palette in a draft opens with its contents", async ({
  page,
  request,
}) => {
  test.setTimeout(400_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const marker = `draftfile${NodeCrypto.randomBytes(3).toString("hex")}`;
  await writeFile(request, agentId, `${marker}.md`, `# ${marker}\n\ndraft-file-contents\n`);
  const created = await request.post(`${stack.paddockUrl}/v1/agents/${agentId}/sessions`, {
    headers: authorization,
    data: {
      message: { text: "Reply with exactly DRAFT-OK" },
      metadata: { title: `Draft ${marker}` },
    },
  });
  const sessionId = ((await created.json()) as { session: { id: string } }).session.id;
  await page.goto(`/${agentId}/${sessionId}`);
  await expect(
    page
      .getByRole("region", { name: "Conversation" })
      .getByText("DRAFT-OK", { exact: true })
      .first(),
  ).toBeVisible({ timeout: 240_000 });
  await page.getByRole("button", { name: `New session on ${agentName}` }).click();
  await expect(page).toHaveURL(/\/draft\//, { timeout: 30_000 });
  await page.keyboard.press("ControlOrMeta+p");
  const palette = page.getByRole("dialog");
  await expect(palette).toBeVisible({ timeout: 10_000 });
  await palette.locator("input").first().fill(marker);
  const option = palette.getByRole("option", { name: new RegExp(marker) }).first();
  await expect(option).toBeVisible({ timeout: 60_000 });
  await option.click();
  await page.screenshot({ path: NodePath.join(shots, "01-picked.png") });
  await expect(page.getByText("draft-file-contents").first()).toBeVisible({ timeout: 60_000 });
  await page.screenshot({ path: NodePath.join(shots, "02-opened.png") });
});
