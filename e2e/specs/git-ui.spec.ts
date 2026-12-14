import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-f7-git-ui";
const workspace = "/home/user/workspace";

test.use({ baseURL: stack.webUrl });

const authorization = { authorization: `Bearer ${credential}` };

async function paddock<T>(request: APIRequestContext, path: string, body: unknown): Promise<T> {
  const response = await request.post(`${stack.paddockUrl}/v1${path}`, {
    headers: authorization,
    data: body,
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

test("shows a turn's changed files and the workspace's git changes in the thread", async ({
  page,
  request,
}) => {
  test.setTimeout(420_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const sh = async (script: string) => {
    const result = await paddock<{ exitCode: number; stderr: string }>(
      request,
      `/agents/${agentId}/exec`,
      { command: ["sh", "-c", script], cwd: workspace },
    );
    expect(result.exitCode, result.stderr).toBe(0);
  };
  const file = `rb-f7-${NodeCrypto.randomUUID().slice(0, 8)}.txt`;
  try {
    await sh(
      "rm -rf .git && git init --quiet -b main && git config user.name 'Padcode E2E' && git config user.email e2e@padcode.invalid && git add -A && git commit --quiet --allow-empty -m initial",
    );

    const { session } = await paddock<{ session: { id: string } }>(
      request,
      `/agents/${agentId}/sessions`,
      {
        message: {
          text: `Use your file write tool to create the file ${file} in your current working directory, containing exactly the line GIT-UI-OK. Then reply with exactly DONE.`,
        },
      },
    );

    await page.goto(`/${agentId}/${session.id}`);
    const conversation = page.getByRole("region", { name: "Conversation" });
    await expect(conversation.getByText("DONE", { exact: true }).first()).toBeVisible({
      timeout: 240_000,
    });
    await sh(`grep -qx GIT-UI-OK ${file} && git status --porcelain | grep -q ${file}`);
    const top = await paddock<{ exitCode: number; stdout: string; stderr: string }>(
      request,
      `/agents/${agentId}/exec`,
      { command: ["git", "rev-parse", "--show-toplevel"], cwd: workspace },
    );
    expect(top.exitCode, top.stderr).toBe(0);
    const fromTop = await paddock<{ exitCode: number; stdout: string; stderr: string }>(
      request,
      `/agents/${agentId}/exec`,
      { command: ["git", "status", "--porcelain"], cwd: top.stdout.trim() },
    );
    expect(fromTop.exitCode, fromTop.stderr).toBe(0);
    expect(fromTop.stdout).toContain(file);

    await page.getByRole("button", { name: "Toggle right panel" }).click();
    await page.getByRole("button", { name: "Add panel surface" }).click();
    await page.getByRole("menuitem", { name: /^Diff/ }).click();
    const fileRow = page.getByRole("button", {
      name: new RegExp(`^(Collapse|Expand) (.*/)?${file}$`),
    });
    await expect(fileRow).toBeVisible({ timeout: 60_000 });

    const scope = page.getByRole("button", { name: /^Diff scope:/ });
    await scope.click();
    await expect(page.getByRole("menuitem", { name: "Turn", exact: true })).toBeVisible();
    await page.getByRole("menuitemradio", { name: "Latest turn", exact: true }).click();
    await expect(scope).toHaveAccessibleName("Diff scope: Latest turn");
    await expect(fileRow).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("group", { name: "1 additions, 0 deletions" })).toBeVisible();
  } finally {
    await sh(`rm -rf .git ${file}`);
  }
});
