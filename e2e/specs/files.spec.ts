import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-files";

test.use({ baseURL: stack.webUrl });

const authorization = { authorization: `Bearer ${credential}` };

async function paddock<T>(request: APIRequestContext, path: string, body: unknown): Promise<T> {
  const response = await request.post(`${stack.paddockUrl}/v1${path}`, {
    headers: authorization,
    data: body,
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

async function readFile(request: APIRequestContext, agentId: string, path: string) {
  const response = await request.get(
    `${stack.paddockUrl}/v1/agents/${agentId}/files/${path.split("/").map(encodeURIComponent).join("/")}`,
    { headers: authorization },
  );
  return response.ok() ? await response.text() : null;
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

test("browses, reads, edits, watches and searches the agent's files", async ({ page, request }) => {
  test.setTimeout(150_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const marker = `files-${NodeCrypto.randomUUID().slice(0, 8)}`;
  await writeFile(request, agentId, `${marker}/notes.md`, "# Notes\n\nneedle-in-haystack\n");
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    `/agents/${agentId}/sessions`,
    { message: { text: "Reply with exactly the word FILES-OK and nothing else." } },
  );

  await page.goto(`/${agentId}/${session.id}`);
  await expect(page.getByRole("region", { name: "Conversation" })).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Toggle right panel" }).click();
  await page.getByRole("button", { name: "Add panel surface" }).click();
  await page.getByRole("menuitem", { name: /^Files/ }).click();
  const tree = page.getByRole("tree");
  await expect(tree.getByRole("treeitem", { name: marker })).toBeVisible({ timeout: 60_000 });
  await tree.getByRole("treeitem", { name: marker }).click();
  await expect(tree.getByRole("treeitem", { name: "notes.md" })).toBeVisible({ timeout: 30_000 });
  await tree.getByRole("treeitem", { name: "notes.md" }).click();
  await expect(page.getByText("needle-in-haystack").first()).toBeVisible({ timeout: 30_000 });

  const editor = page.locator('[contenteditable="true"]').filter({ hasText: "needle-in-haystack" });
  await editor.first().click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("edited-in-padcode");
  await expect
    .poll(() => readFile(request, agentId, `${marker}/notes.md`), { timeout: 30_000 })
    .toContain("edited-in-padcode");

  await writeFile(request, agentId, `${marker}/added.txt`, "added by the agent\n");
  await expect(tree.getByRole("treeitem", { name: "added.txt" })).toBeVisible({ timeout: 30_000 });

  const target = `target-${NodeCrypto.randomUUID().slice(0, 8)}.txt`;
  await writeFile(request, agentId, `${marker}-closed/inner/${target}`, "found by search\n");
  await expect(tree.getByRole("treeitem", { name: target })).toHaveCount(0);
  await page.getByRole("searchbox", { name: "Search workspace files" }).fill(target.slice(0, 12));
  await expect(tree.getByRole("treeitem", { name: target })).toBeVisible({ timeout: 30_000 });

  const composer = page.getByRole("textbox", { name: /^Message/ });
  await composer.click();
  await page.keyboard.type("@notes");
  await expect(page.getByRole("option", { name: /notes\.md/ }).first()).toBeVisible({
    timeout: 30_000,
  });

  for (const folder of [marker, `${marker}-closed`])
    await request.delete(
      `${stack.paddockUrl}/v1/agents/${agentId}/files/${folder}?recursive=true`,
      {
        headers: authorization,
      },
    );
});
