import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const authorization = { authorization: `Bearer ${credential}` };
const agentName = "rb-e2e-signed-urls";

test.use({ baseURL: stack.webUrl });

async function signIn(page: Page): Promise<string> {
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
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

async function writeFile(request: APIRequestContext, agentId: string, path: string, data: string) {
  const response = await request.put(
    `${stack.paddockUrl}/v1/agents/${agentId}/files/${path.split("/").map(encodeURIComponent).join("/")}`,
    { headers: { ...authorization, "content-type": "application/octet-stream" }, data },
  );
  expect(response.ok(), await response.text()).toBe(true);
}

test("previews an agent's HTML file with a URL that reads nothing beside it", async ({
  page,
  request,
}) => {
  test.setTimeout(300_000);
  await signIn(page);
  const marker = `signed-${NodeCrypto.randomUUID().slice(0, 8)}`;
  await page.goto("/");
  await expect(page).toHaveURL(/\/draft\//, { timeout: 60_000 });
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await editor.pressSequentially("Reply with exactly the word SIGNED-OK and nothing else.");
  await editor.press("Enter");
  await expect(page).toHaveURL(/\/agt_[^/]+\/ses_/, { timeout: 60_000 });
  const agentId = /\/(agt_[^/]+)\//.exec(page.url())?.[1] ?? "";
  await writeFile(
    request,
    agentId,
    `${marker}/report/index.html`,
    '<!doctype html><link rel="stylesheet" href="css/style.css"><h1 id="title">Signed report</h1>',
  );
  await writeFile(
    request,
    agentId,
    `${marker}/report/css/style.css`,
    "#title { color: rgb(255, 0, 0); }",
  );

  await page.getByRole("button", { name: "Toggle right panel" }).click();
  await page.getByRole("button", { name: "Add panel surface" }).click();
  await page.getByRole("menuitem", { name: /^Files/ }).click();
  await page.getByRole("button", { name: "Refresh workspace files" }).click();
  const tree = page.getByRole("tree");
  for (const name of [new RegExp(`^${marker}`), "index.html"]) {
    await expect(tree.getByRole("treeitem", { name })).toBeVisible({ timeout: 60_000 });
    await tree.getByRole("treeitem", { name }).click();
  }

  await expect(page.locator(`iframe[src^="${stack.apiUrl}/paddock/files/"]`).first()).toBeAttached({
    timeout: 60_000,
  });
  const title = page
    .frameLocator(`iframe[src^="${stack.apiUrl}/paddock/files/"]`)
    .locator("#title");
  await expect(title).toHaveText("Signed report", { timeout: 30_000 });
  const src =
    (await page
      .locator(`iframe[src^="${stack.apiUrl}/paddock/files/"]`)
      .first()
      .getAttribute("src")) ?? "";
  const stylesheet = await request.get(new URL("css/style.css", src).toString());
  expect(stylesheet.status()).toBe(403);
  await expect
    .poll(() => title.evaluate((node) => node.ownerDocument.readyState), { timeout: 30_000 })
    .toBe("complete");
  expect(await title.evaluate((node) => getComputedStyle(node).color)).not.toBe("rgb(255, 0, 0)");

  await request.delete(`${stack.paddockUrl}/v1/agents/${agentId}/files/${marker}?recursive=true`, {
    headers: authorization,
  });
});
