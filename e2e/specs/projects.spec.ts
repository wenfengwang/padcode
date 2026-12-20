import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-pf-projects";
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

test("lists each folder a server's sessions work in, one per repository, and starts a session there", async ({
  page,
  request,
}) => {
  test.setTimeout(420_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const run = NodeCrypto.randomUUID().slice(0, 8);
  const alpha = `rb-pf-alpha-${run}`;
  const beta = `rb-pf-beta-${run}`;
  const one = `rb-pf-one-${run}`;
  const two = `rb-pf-two-${run}`;
  const repository = `acme/rb-pf-shared-${run}`;
  const made = await paddock<{ exitCode: number; stderr: string }>(
    request,
    "POST",
    `/agents/${agentId}/exec`,
    {
      command: [
        "sh",
        "-c",
        `mkdir -p ${alpha} ${beta} ${one} ${two} && for d in ${one} ${two}; do git -C $d init --quiet && git -C $d remote add origin https://github.com/${repository}.git || exit 1; done`,
      ],
      cwd: workspace,
    },
  );
  expect(made.exitCode, made.stderr).toBe(0);
  for (const folder of [alpha, beta, one, two]) {
    await paddock(request, "POST", `/agents/${agentId}/sessions`, {
      cwd: folder,
      metadata: { title: `PF ${folder}` },
    });
  }
  const settings = await page.request.patch(`${stack.apiUrl}/settings`, {
    data: { boringSidebarEnabled: true },
  });
  expect(settings.ok(), await settings.text()).toBe(true);

  await page.goto("/");
  const sidebar = page.getByRole("navigation", { name: "Sessions" });
  await expect(sidebar.getByText(`PF ${alpha}`, { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(sidebar.getByText(`PF ${beta}`, { exact: true })).toBeVisible();

  await page.goto(`/settings/projects?machine=${agentId}`);
  await page.getByRole("button", { name: /^Folder scope:/ }).click();
  const folderChoice = (name: string) =>
    page
      .getByRole("option", { name: new RegExp(`^${name}`) })
      .or(page.getByRole("menuitemradio", { name: new RegExp(`^${name}`) }));
  await expect(folderChoice(alpha)).toHaveCount(1, { timeout: 60_000 });
  await expect(folderChoice(beta)).toHaveCount(1);
  await expect(folderChoice(repository)).toHaveCount(1, { timeout: 60_000 });
  await expect(folderChoice(one)).toHaveCount(0);
  await expect(folderChoice(two)).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.goto("/settings/connections");
  const settingsContent = page.getByRole("region", { name: "Settings content", exact: true });
  await settingsContent.getByRole("button", { name: agentName, exact: true }).click();
  await settingsContent.getByRole("button", { name: "New session", exact: true }).click();
  await expect(page).toHaveURL(/\/draft\//, { timeout: 60_000 });
  await page
    .getByRole("button", { name: `Working directory: ${workspace}`, exact: true })
    .click({ timeout: 60_000 });
  const before = new Set((await sessionsOf(request, agentId)).map((session) => session.id));
  await page
    .getByRole("dialog")
    .getByRole("option", { name: new RegExp(beta) })
    .click();
  await expect(
    page.getByRole("button", { name: `Working directory: ${workspace}/${beta}`, exact: true }),
  ).toBeVisible({ timeout: 30_000 });
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await editor.pressSequentially(`Reply with exactly the word PF-${run} and nothing else.`);
  await editor.press("Enter");

  await expect
    .poll(
      async () =>
        (await sessionsOf(request, agentId))
          .filter((session) => !before.has(session.id))
          .map((session) => session.cwd),
      { timeout: 60_000 },
    )
    .toEqual([beta]);
  await expect(page).toHaveURL(new RegExp(`/${agentId}/ses_`), { timeout: 30_000 });
  await expect(
    page
      .getByRole("region", { name: "Conversation" })
      .getByText(`PF-${run}`, { exact: true })
      .first(),
  ).toBeVisible({ timeout: 240_000 });
});
