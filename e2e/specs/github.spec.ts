import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, type Page, test } from "@playwright/test";

import type { GitExec } from "../../packages/client-runtime/src/paddockGit.ts";
import {
  readBranchPullRequest,
  resolvePullRequest,
} from "../../packages/client-runtime/src/paddockGitHub.ts";
import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-f8-github";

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

test("settings shows the GitHub account card from the Padcode API", async ({ page }) => {
  test.setTimeout(240_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const status = await page.request.get(`${stack.apiUrl}/github`);
  expect(status.status()).toBe(200);
  const github = (await status.json()) as { enabled: boolean; connected: boolean };
  await page.goto("/settings/source-control");
  const button = page.getByRole("button", {
    name: github.connected ? "Sign out" : "Sign in with GitHub",
  });
  await expect(button).toBeVisible({ timeout: 180_000 });
  if (!github.connected) await expect(button).toBeEnabled({ enabled: github.enabled });
});

test("runs gh in the agent sandbox and reports a missing GitHub connection", async ({ page }) => {
  test.setTimeout(300_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);

  const exec: GitExec = async (request) => {
    const response = await page.request.post(`${stack.paddockUrl}/v1/agents/${agentId}/exec`, {
      headers: { authorization: `Bearer ${credential}`, accept: "application/json" },
      data: request,
      timeout: 120_000,
    });
    expect(response.ok(), await response.text()).toBe(true);
    return await response.json();
  };

  const parent = (await exec({ command: ["mktemp", "-d", "rb-f8-github-XXXXXX"] })).stdout.trim();
  const cwd = `${parent}/repo`;
  const setup = await exec({
    command: [
      "sh",
      "-c",
      "git init --quiet -b rb/f7 repo && cd repo && git remote add origin https://github.com/wenfengwang/padcode.git",
    ],
    cwd: parent,
  });
  expect(setup.exitCode, setup.stderr).toBe(0);

  const lookup = await readBranchPullRequest(exec, cwd, "rb/f7").catch((cause: unknown) => cause);
  expect(lookup).toMatchObject({ _tag: "PaddockGitHubError", failure: "unauthenticated" });
  const resolved = await resolvePullRequest(exec, cwd, "215").catch((cause: unknown) => cause);
  expect(resolved).toMatchObject({ _tag: "PaddockGitHubError", failure: "unauthenticated" });

  await exec({ command: ["rm", "-rf", parent] });
});
