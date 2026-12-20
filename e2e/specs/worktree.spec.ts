import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-g2-worktree";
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
    timeout: 120_000,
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
  readonly metadata: Record<string, unknown>;
}

async function sessionsOf(request: APIRequestContext, agentId: string) {
  const { data } = await paddock<{ data: ListedSession[] }>(
    request,
    "GET",
    `/agents/${agentId}/sessions?limit=100`,
  );
  return data;
}

async function sh(request: APIRequestContext, agentId: string, script: string) {
  const result = await paddock<{ exitCode: number; stdout: string; stderr: string }>(
    request,
    "POST",
    `/agents/${agentId}/exec`,
    { command: ["sh", "-c", script], cwd: workspace },
  );
  expect(result.exitCode, result.stderr).toBe(0);
  return result.stdout.trim();
}

async function seedRepository(request: APIRequestContext, agentId: string, repo: string) {
  await sh(
    request,
    agentId,
    `git init --quiet -b main ${repo} && cd ${repo} && git config user.name 'Padcode E2E' && git config user.email e2e@padcode.invalid && echo one > a.txt && git add a.txt && git commit --quiet -m initial`,
  );
}

test("starts a session in a new worktree of the folder's repository", async ({ page, request }) => {
  test.setTimeout(420_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const run = NodeCrypto.randomUUID().slice(0, 8);
  const repo = `rb-g2-repo-${run}`;
  await seedRepository(request, agentId, repo);
  await paddock(request, "POST", `/agents/${agentId}/sessions`, {
    cwd: repo,
    metadata: { title: `G2 seed ${run}` },
  });

  await page.goto("/settings/connections");
  const settingsContent = page.getByRole("region", { name: "Settings content", exact: true });
  await settingsContent
    .getByRole("button", { name: agentName, exact: true })
    .click({ timeout: 60_000 });
  await settingsContent.getByRole("button", { name: "New session", exact: true }).click();
  await expect(page).toHaveURL(/\/draft\//, { timeout: 60_000 });
  await page
    .getByRole("button", { name: `Working directory: ${workspace}`, exact: true })
    .click({ timeout: 60_000 });
  const folder = page.getByRole("dialog").getByRole("option", { name: new RegExp(repo) });
  await expect(folder).toHaveCount(1, { timeout: 60_000 });
  const before = new Set((await sessionsOf(request, agentId)).map((session) => session.id));
  await folder.click();
  await expect(
    page.getByRole("button", { name: `Working directory: ${workspace}/${repo}`, exact: true }),
  ).toBeVisible({ timeout: 30_000 });

  await page.getByRole("combobox", { name: "Folder", exact: true }).first().click();
  await page.getByRole("option", { name: "New worktree" }).click();
  await expect(page.getByRole("combobox", { name: "Folder", exact: true }).first()).toContainText(
    "New worktree",
  );
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await editor.pressSequentially(
    "Run the shell command pwd and reply with only its output, nothing else.",
  );
  await editor.press("Enter");

  await expect
    .poll(
      async () =>
        (await sessionsOf(request, agentId)).filter((session) => !before.has(session.id)).length,
      { timeout: 90_000 },
    )
    .toBe(1);
  const created = (await sessionsOf(request, agentId)).find((session) => !before.has(session.id));
  expect(created?.cwd).toMatch(new RegExp(`^\\.worktrees/${repo}/t3-[0-9a-f]{8}-[0-9a-f]{16}$`));
  const branch = String(created?.metadata.branch);
  expect(branch).toMatch(/^t3\/[0-9a-f]{8}$/);
  expect(created?.metadata.worktreeOf).toBe(`${workspace}/${repo}`);
  const worktree = String(created?.cwd);
  expect(await sh(request, agentId, `git -C ${worktree} symbolic-ref --short HEAD`)).toBe(branch);
  expect(await sh(request, agentId, `git -C ${repo} config branch.${branch}.t3-merge-base`)).toBe(
    "main",
  );

  await expect(page).toHaveURL(new RegExp(`/${agentId}/${created?.id}`), { timeout: 30_000 });
  await expect(
    page
      .getByRole("region", { name: "Conversation" })
      .getByText(new RegExp(`/home/user/(.*/)?workspace/${worktree.replaceAll(".", "\\.")}$`))
      .first(),
  ).toBeVisible({ timeout: 240_000 });
});

test("deleting the only session in a worktree offers to remove the worktree", async ({
  page,
  request,
}) => {
  test.setTimeout(300_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const run = NodeCrypto.randomUUID().slice(0, 8);
  const repo = `rb-g2-orphan-${run}`;
  const worktree = `.worktrees/${repo}/t3-${run}`;
  await seedRepository(request, agentId, repo);
  await sh(request, agentId, `git -C ${repo} worktree add --quiet -b t3/${run} ../${worktree}`);
  const title = `G2 orphan ${run}`;
  await paddock(request, "POST", `/agents/${agentId}/sessions`, {
    cwd: repo,
    metadata: { title: `G2 repo ${run}` },
  });
  await paddock(request, "POST", `/agents/${agentId}/sessions`, {
    cwd: worktree,
    metadata: { title, branch: `t3/${run}`, worktreeOf: `${workspace}/${repo}` },
  });

  await page.goto("/");
  const row = page.getByRole("button", { name: new RegExp(`^${title}`) });
  await expect(row).toBeVisible({ timeout: 60_000 });
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete" }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toContainText(`Delete session "${title}"?`);
  await confirm.getByRole("button", { name: "Confirm" }).click();
  await expect(confirm).toContainText("This session is the only one linked to this worktree:");
  await confirm.getByRole("button", { name: "Confirm" }).click();
  await expect
    .poll(async () => sh(request, agentId, `test -e ${worktree} && echo kept || echo removed`), {
      timeout: 60_000,
    })
    .toBe("removed");
  expect(await sh(request, agentId, `git -C ${repo} worktree list --porcelain`)).not.toContain(
    worktree,
  );
});
