import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-pf-add-project";
const workspace = "/home/user/workspace";

test.use({ baseURL: stack.webUrl });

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

interface ListedSession {
  readonly id: string;
  readonly cwd: string | null;
}

async function sessionsOf(request: APIRequestContext, agentId: string) {
  const { data } = await paddock<{ data: ListedSession[] }>(
    request,
    "GET",
    `/agents/${agentId}/sessions?limit=100`,
  );
  return data;
}

test("saves a folder with no sessions, keeps it after a reload, and starts a session in it", async ({
  page,
  request,
}) => {
  test.setTimeout(600_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const folder = `rb-pf-added-${NodeCrypto.randomUUID().slice(0, 8)}`;
  const made = await paddock<{ exitCode: number; stderr: string }>(
    request,
    "POST",
    `/agents/${agentId}/exec`,
    { command: ["mkdir", "-p", folder], cwd: workspace },
  );
  expect(made.exitCode, made.stderr).toBe(0);
  await paddock(request, "POST", `/agents/${agentId}/sessions`, {
    metadata: { title: `PF root ${folder}` },
  });

  await page.goto("/");
  await expect(page.getByRole("navigation", { name: "Sessions" })).toBeVisible({
    timeout: 180_000,
  });
  const palette = page.getByRole("dialog");
  await expect(async () => {
    await page.keyboard.press("ControlOrMeta+k");
    await expect(palette).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  const input = palette.locator("input").first();
  await input.fill("Save folder");
  await palette
    .getByRole("option", { name: /Save folder/ })
    .first()
    .click();
  await palette.getByRole("option", { name: new RegExp(`^${agentName}`) }).click();
  await palette.getByRole("option", { name: /Browse folder/ }).click();
  await expect(input).toHaveValue(`${workspace}/`, { timeout: 30_000 });
  await expect(palette.getByRole("option", { name: new RegExp(folder) })).toBeVisible({
    timeout: 120_000,
  });
  await input.fill(`${workspace}/${folder}`);
  await palette.getByRole("button", { name: /^Add \(/ }).click();

  await expect(page).toHaveURL(/\/draft\//, { timeout: 60_000 });
  const savedFolder = page.getByRole("button", {
    name: `Working directory: ${workspace}/${folder}`,
    exact: true,
  });
  await expect(savedFolder).toBeVisible({ timeout: 60_000 });
  const listed = await page.request.get(`${stack.apiUrl}/paddock/agents`);
  const agent = (
    (await listed.json()) as {
      data: { id: string; metadata: Record<string, unknown> }[];
    }
  ).data.find((candidate) => candidate.id === agentId);
  expect(JSON.parse(String(agent?.metadata.projects))).toContain(`${workspace}/${folder}`);

  // A draft lists its own folder, so this one moves off it before the reload checks what was saved.
  await page.getByRole("button", { name: "Use default folder" }).click();
  const defaultFolder = page.getByRole("button", {
    name: `Working directory: ${workspace}`,
    exact: true,
  });
  await expect(defaultFolder).toBeVisible({ timeout: 30_000 });
  await page.reload();
  await expect(defaultFolder).toBeVisible({ timeout: 60_000 });
  await defaultFolder.click();
  const added = palette.getByRole("option", { name: new RegExp(`${workspace}/${folder}`) });
  await expect(added).toHaveCount(1, { timeout: 60_000 });

  const before = new Set((await sessionsOf(request, agentId)).map((session) => session.id));
  await added.click();
  await expect(savedFolder).toBeVisible({ timeout: 30_000 });
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await editor.pressSequentially(`Reply with exactly the word ADDED-${folder} and nothing else.`);
  await editor.press("Enter");

  await expect
    .poll(
      async () =>
        (await sessionsOf(request, agentId))
          .filter((session) => !before.has(session.id))
          .map((session) => session.cwd),
      { timeout: 60_000 },
    )
    .toEqual([folder]);
  const removed = await page.request.patch(`${stack.apiUrl}/paddock/agents/${agentId}/projects`, {
    data: { remove: [`${workspace}/${folder}`] },
  });
  expect(removed.ok(), await removed.text()).toBe(true);
});
