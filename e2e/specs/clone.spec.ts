import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-w2a-clone";
const workspace = "/home/user/workspace";

test.use({ baseURL: stack.webUrl });

async function exec(request: APIRequestContext, agentId: string, script: string) {
  const response = await request.post(`${stack.paddockUrl}/v1/agents/${agentId}/exec`, {
    headers: { authorization: `Bearer ${credential}` },
    data: { command: ["sh", "-c", script], cwd: workspace },
    timeout: 120_000,
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as { exitCode: number; stdout: string; stderr: string };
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

test("clones a Git URL into the agent from Add workspace and opens it", async ({
  page,
  request,
}) => {
  test.setTimeout(600_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const name = `rb-clone-${NodeCrypto.randomUUID().slice(0, 8)}`;
  const source = `/home/user/rb-clone-sources/${name}`;
  const made = await exec(
    request,
    agentId,
    `set -e
git init --quiet -b main "${source}-work"
cd "${source}-work"
git -c user.name=E2E -c user.email=e2e@padcode.invalid commit --quiet --allow-empty -m initial
echo hello > README.md
git add README.md
git -c user.name=E2E -c user.email=e2e@padcode.invalid commit --quiet -m readme
git clone --quiet --bare "${source}-work" "${source}.git"`,
  );
  expect(made.exitCode, made.stderr).toBe(0);
  const settings = await page.request.patch(`${stack.apiUrl}/settings`, {
    data: { boringSidebarEnabled: true },
  });
  expect(settings.ok(), await settings.text()).toBe(true);

  await page.goto("/");
  await expect(page.getByRole("navigation", { name: "Threads" })).toBeVisible({ timeout: 180_000 });
  const palette = page.getByRole("dialog");
  await expect(async () => {
    await page.keyboard.press("ControlOrMeta+k");
    await expect(palette).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  const input = palette.locator("input").first();
  await input.fill("Add workspace");
  await palette
    .getByRole("option", { name: /Add workspace/ })
    .first()
    .click();
  await palette.getByRole("option", { name: new RegExp(agentName) }).click();
  await palette.getByRole("option", { name: /Git URL/ }).click();
  await input.fill(`${source}.git`);
  await input.press("Enter");
  await expect(input).toHaveValue(`${workspace}/${name}`, { timeout: 30_000 });
  await input.press("Enter");

  await expect(page).toHaveURL(/\/draft\//, { timeout: 180_000 });
  const folders = page.getByTestId("sidebar-project-folder");
  await expect(folders.filter({ hasText: name })).toHaveCount(1, { timeout: 60_000 });
  const cloned = await exec(
    request,
    agentId,
    `cat "${workspace}/${name}/README.md" && git -C "${workspace}/${name}" remote get-url origin`,
  );
  expect(cloned.stdout.split("\n").slice(0, 2)).toEqual(["hello", `${source}.git`]);
  const listed = await page.request.get(`${stack.apiUrl}/paddock/agents`);
  const agent = (
    (await listed.json()) as { data: { id: string; metadata: Record<string, unknown> }[] }
  ).data.find((candidate) => candidate.id === agentId);
  expect(JSON.parse(String(agent?.metadata.projects))).toContain(`${workspace}/${name}`);

  const removed = await page.request.patch(`${stack.apiUrl}/paddock/agents/${agentId}/projects`, {
    data: { remove: [`${workspace}/${name}`] },
  });
  expect(removed.ok(), await removed.text()).toBe(true);
  await exec(request, agentId, `rm -rf "${workspace}/${name}" "${source}-work" "${source}.git"`);
});

test("creates a new workspace as a Git repository in the agent", async ({ page, request }) => {
  test.setTimeout(600_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const name = `rb-new-${NodeCrypto.randomUUID().slice(0, 8)}`;

  await page.goto("/");
  await expect(page.getByRole("navigation", { name: "Threads" })).toBeVisible({ timeout: 180_000 });
  const palette = page.getByRole("dialog");
  await expect(async () => {
    await page.keyboard.press("ControlOrMeta+k");
    await expect(palette).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  const input = palette.locator("input").first();
  await input.fill("Add workspace");
  await palette
    .getByRole("option", { name: /Add workspace/ })
    .first()
    .click();
  await palette.getByRole("option", { name: new RegExp(agentName) }).click();
  await palette.getByRole("option", { name: /New workspace/ }).click();
  await input.fill(name);
  await input.press("Enter");

  await expect(page).toHaveURL(/\/draft\//, { timeout: 120_000 });
  const folders = page.getByTestId("sidebar-project-folder");
  await expect(folders.filter({ hasText: name })).toHaveCount(1, { timeout: 60_000 });
  const created = await exec(
    request,
    agentId,
    `git -C "${workspace}/${name}" log --format=%s main && git -C "${workspace}/${name}" status --porcelain`,
  );
  expect(created.exitCode, created.stderr).toBe(0);
  expect(created.stdout.trim()).toBe("Initial commit");

  const removed = await page.request.patch(`${stack.apiUrl}/paddock/agents/${agentId}/projects`, {
    data: { remove: [`${workspace}/${name}`] },
  });
  expect(removed.ok(), await removed.text()).toBe(true);
  await exec(request, agentId, `rm -rf "${workspace}/${name}"`);
});
