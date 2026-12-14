import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const workspace = "/home/user/workspace";
const IDLE_SLEEP_SECONDS = 300;
const QUIET_WINDOW_MS = 30_000;

test.use({ baseURL: stack.webUrl });

async function paddock<T>(
  request: APIRequestContext,
  method: "GET" | "POST" | "PATCH",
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

const sandboxState = async (request: APIRequestContext, agentId: string) =>
  (await paddock<{ sandbox: { state: string } }>(request, "GET", `/agents/${agentId}`)).sandbox
    .state;

test("opening a thread while its sandbox sleeps runs nothing in the sandbox and leaves it asleep", async ({
  page,
  request,
}) => {
  test.setTimeout(900_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const run = NodeCrypto.randomUUID().slice(0, 8);
  const created = await page.request.post(`${stack.apiUrl}/paddock/agents`, {
    data: { name: `rb-pfw-sleep-${run}` },
  });
  expect(created.status()).toBe(200);
  const agentId = ((await created.json()) as { id: string }).id;
  const made = await paddock<{ exitCode: number; stderr: string }>(
    request,
    "POST",
    `/agents/${agentId}/exec`,
    {
      command: [
        "sh",
        "-c",
        `mkdir -p repo-${run} plain-${run} && git -C repo-${run} init -q && git -C repo-${run} remote add origin https://github.com/acme/sleep-${run}.git`,
      ],
      cwd: workspace,
    },
  );
  expect(made.exitCode, made.stderr).toBe(0);
  const opened = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    {
      cwd: `repo-${run}`,
      metadata: {
        title: `Sleep repo ${run}`,
        prUrl: `https://github.com/acme/sleep-${run}/pull/77`,
        branch: "main",
      },
    },
  );
  await paddock(request, "POST", `/agents/${agentId}/sessions`, {
    cwd: `plain-${run}`,
    metadata: { title: `Sleep plain ${run}` },
  });
  await paddock(request, "PATCH", `/agents/${agentId}`, { idleSleepSeconds: IDLE_SLEEP_SECONDS });
  await page.goto("about:blank");
  await expect
    .poll(() => sandboxState(request, agentId), {
      timeout: (IDLE_SLEEP_SECONDS + 240) * 1000,
      intervals: [10_000],
    })
    .toBe("sleeping");

  const sandboxRequests: string[] = [];
  page.on("request", (sent) => {
    const url = sent.url();
    if (url.includes(agentId) && /\/(exec|files)(\/|\?|$)/.test(url)) {
      sandboxRequests.push(`${sent.method()} ${url} ${sent.postData()?.slice(0, 120) ?? ""}`);
    }
  });
  await page.goto(`/${agentId}/${opened.session.id}`);
  const sidebar = page.getByRole("navigation", { name: "Threads" });
  await expect(sidebar).toBeVisible({ timeout: 60_000 });
  const linkedRow = sidebar.locator("li", {
    has: page.getByText(`Sleep repo ${run}`, { exact: true }),
  });
  await expect(linkedRow.getByRole("link", { name: /PR #77/ })).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(QUIET_WINDOW_MS);

  expect(sandboxRequests).toEqual([]);
  expect(await sandboxState(request, agentId)).toBe("sleeping");
  const deleted = await page.request.delete(`${stack.apiUrl}/paddock/agents/${agentId}`);
  expect(deleted.ok(), await deleted.text()).toBe(true);
});
