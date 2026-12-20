import * as NodeCrypto from "node:crypto";

import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";
import {
  githubPullRequestKey,
  pullRequestMetadataKey,
} from "../../apps/api/src/contract/github.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-w2a-clone";

async function paddock<T>(
  request: APIRequestContext,
  method: "POST",
  path: string,
  body: unknown,
): Promise<T> {
  const response = await request.fetch(`${stack.paddockUrl}/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${credential}` },
    timeout: 120_000,
    data: body,
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as T;
}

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

test("a prompt link without a repository opens a draft in the agent's workspace", async ({
  page,
}) => {
  test.setTimeout(300_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  await seedAgent(page);
  const prompt = `Summarize the README ${NodeCrypto.randomUUID().slice(0, 8)}`;

  await page.goto(`/new?${new URLSearchParams({ prompt }).toString()}`);
  // Another spec's agent in the same run leaves the choice to the user.
  const choice = page.getByText("Which server should open this link?");
  const editor = page.locator('[contenteditable="true"]').first();
  await expect(choice.or(editor)).toBeVisible({ timeout: 180_000 });
  if (await choice.isVisible()) {
    await page.getByRole("button", { name: agentName, exact: true }).click();
  }
  await expect(page).toHaveURL(/\/draft\//, { timeout: 180_000 });
  await expect(page.locator('[contenteditable="true"]').first()).toContainText(prompt, {
    timeout: 30_000,
  });
  await expect(page.getByText("Could not open the link")).toHaveCount(0);
});

test("a pull request link opens the thread already linked to that pull request", async ({
  page,
  request,
}) => {
  test.setTimeout(300_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const run = NodeCrypto.randomUUID().slice(0, 8);
  const number = Number.parseInt(run, 16) % 100_000;
  const folder = `widgets-${run}`;
  const made = await paddock<{ exitCode: number; stderr: string }>(
    request,
    "POST",
    `/agents/${agentId}/exec`,
    {
      command: [
        "sh",
        "-c",
        `git init --quiet -b main ${folder} && git -C ${folder} remote add origin https://github.com/acme/widgets.git`,
      ],
      cwd: "/home/user/workspace",
    },
  );
  expect(made.exitCode, made.stderr).toBe(0);
  const pullRequest = `https://github.com/acme/widgets/pull/${number}`;
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    {
      cwd: folder,
      metadata: {
        title: `Widgets ${run}`,
        [pullRequestMetadataKey(githubPullRequestKey(pullRequest)!)]: {
          url: pullRequest,
          source: "manual",
          linkedAt: "2026-12-15T00:00:00.000Z",
        },
      },
    },
  );
  const prompt = `Review the feedback ${run}`;

  await page.goto(`/new?${new URLSearchParams({ pr: pullRequest, prompt }).toString()}`);
  await expect(page).toHaveURL(new RegExp(`/${agentId}/${session.id}$`), { timeout: 180_000 });
  await expect(page.locator('[contenteditable="true"]').first()).toContainText(prompt, {
    timeout: 30_000,
  });
});
