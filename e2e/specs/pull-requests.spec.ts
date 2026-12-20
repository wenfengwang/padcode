import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack, runDir } from "./stack.ts";
import {
  githubPullRequestKey,
  linkedPullRequests,
  pullRequestMetadataKey,
} from "../../apps/api/src/contract/github.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-333-pull-requests";
const workspace = "/home/user/workspace";
const shots = NodePath.join(runDir, "shots", "pull-requests");

test.use({ baseURL: stack.webUrl, viewport: { width: 1600, height: 1000 } });

interface PaddockSession {
  readonly id: string;
  readonly metadata: Record<string, unknown>;
}

async function paddock<T>(
  request: APIRequestContext,
  method: "GET" | "POST" | "PATCH",
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await request.fetch(`${stack.paddockUrl}/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${credential}` },
    timeout: 120_000,
    ...(body === undefined ? {} : { data: body }),
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as T;
}

const linkMetadata = (url: string, linkedAt: string) => ({
  [pullRequestMetadataKey(githubPullRequestKey(url)!)]: { url, source: "manual", linkedAt },
});

const linkedUrls = (metadata: Record<string, unknown>) =>
  linkedPullRequests(metadata).map((link) => link.url);

const readSession = (request: APIRequestContext, sessionId: string) =>
  paddock<PaddockSession>(request, "GET", `/sessions/${sessionId}`);

async function signIn(page: Page): Promise<string> {
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL((url) => url.href.startsWith(stack.webUrl));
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

async function seedRepository(request: APIRequestContext, agentId: string, folder: string) {
  const result = await paddock<{ exitCode: number; stderr: string }>(
    request,
    "POST",
    `/agents/${agentId}/exec`,
    {
      command: [
        "sh",
        "-c",
        `git init --quiet -b main ${folder} && cd ${folder} && git remote add origin https://github.com/acme/widgets.git && git -c user.name=e2e -c user.email=e2e@padcode.invalid commit --quiet --allow-empty -m init && git branch rb-333-other`,
      ],
      cwd: workspace,
    },
  );
  expect(result.exitCode, result.stderr).toBe(0);
}

const actor = (login: string) => ({ __typename: "User", login, name: null, avatarUrl: null });

/** GitHub's answer to the pull request queries for an open, mergeable PR whose one check passed. */
function openPullRequestAnswer(number: number) {
  return {
    data: {
      viewer: { login: "me" },
      repository: {
        nameWithOwner: "acme/widgets",
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: false,
        autoMergeAllowed: false,
        viewerPermission: "WRITE",
        pullRequest: {
          number,
          title: "Add the widget",
          url: `https://github.com/acme/widgets/pull/${number}`,
          body: "",
          state: "OPEN",
          isDraft: false,
          mergeable: "MERGEABLE",
          additions: 3,
          deletions: 1,
          changedFiles: 1,
          createdAt: "2026-12-14T00:00:00Z",
          updatedAt: "2026-12-15T00:00:00Z",
          mergedAt: null,
          closedAt: null,
          headRefName: "feature/widget",
          baseRefName: "main",
          headRefOid: "abc123",
          maintainerCanModify: false,
          isCrossRepository: false,
          mergeStateStatus: "CLEAN",
          viewerCanUpdate: true,
          viewerDidAuthor: true,
          viewerCanUpdateBranch: false,
          headRef: { id: "REF_1" },
          headRepositoryOwner: { __typename: "Organization" },
          headRepository: { nameWithOwner: "acme/widgets", viewerPermission: "WRITE" },
          mergeCommit: null,
          mergedBy: null,
          author: actor("me"),
          autoMergeRequest: null,
          reviewRequests: { nodes: [] },
          labels: { nodes: [] },
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    contexts: {
                      nodes: [
                        {
                          __typename: "CheckRun",
                          name: "test",
                          status: "COMPLETED",
                          conclusion: "SUCCESS",
                          detailsUrl: "https://ci.example/1",
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    },
  };
}

/**
 * Answers the app's `gh api graphql` reads in the agent's sandbox as GitHub would for one open
 * pull request; every other command runs in the sandbox.
 */
async function answerGitHub(page: Page) {
  const reads: string[] = [];
  await page.route(/\/paddock\/agents\/[^/]+\/exec$/, async (route) => {
    const body = route.request().postDataJSON() as {
      command?: string[];
      stdin?: string;
    } | null;
    if (body?.command?.[0] !== "gh" || !body.command.includes("graphql")) return route.continue();
    const { variables } = JSON.parse(body.stdin ?? "{}") as {
      variables?: { number?: number };
    };
    reads.push(String(variables?.number ?? ""));
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify(openPullRequestAnswer(variables?.number ?? 1)),
        stderr: "",
        truncated: false,
        durationMs: 1,
      }),
    });
  });
  return reads;
}

const shot = (page: Page, name: string) =>
  page.screenshot({ path: NodePath.join(shots, `${name}.png`), fullPage: false });

test("an agent's pull requests open from the sidebar, the palette and the list page", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signIn(page);
  await page.goto("/");
  await expect(page.getByRole("navigation", { name: "Sessions" })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole("button", { name: "Pull requests", exact: true })).toBeVisible({
    timeout: 30_000,
  });

  await page.keyboard.press("ControlOrMeta+K");
  await page.keyboard.type("open pull requests");
  await expect(page.getByRole("option", { name: /Open pull requests/ }).first()).toBeVisible({
    timeout: 15_000,
  });
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Pull requests", exact: true }).click();
  await expect(page).toHaveURL(/\/pull-requests/);
  await expect(page.getByText("Could not load pull requests")).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText("Loading pull requests…")).toHaveCount(0);
  await shot(page, "01-list-page");
});

test("a thread's linked pull requests show on its row and in its panel, with checks and Merge, and unlink one by one", async ({
  page,
  request,
}) => {
  test.setTimeout(300_000);
  const run = NodeCrypto.randomUUID().slice(0, 8);
  const agentId = await signIn(page);
  const folder = `widgets-${run}`;
  await seedRepository(request, agentId, folder);
  const reads = await answerGitHub(page);
  const settings = await page.request.patch(`${stack.apiUrl}/settings`, {
    data: { boringSidebarEnabled: false },
  });
  expect(settings.ok(), await settings.text()).toBe(true);
  const title = `PR linked ${run}`;
  const first = "https://github.com/acme/widgets/pull/4242";
  const second = "https://github.com/acme/widgets/pull/4243";
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    {
      cwd: folder,
      metadata: {
        title,
        ...linkMetadata(first, "2026-12-15T00:00:00.000Z"),
        ...linkMetadata(second, "2026-12-15T01:00:00.000Z"),
      },
    },
  );

  await page.goto("/");
  const sidebar = page.getByRole("navigation", { name: "Sessions" });
  const row = sidebar.locator("li", { has: page.getByText(title, { exact: true }) });
  await expect(row).toBeVisible({ timeout: 60_000 });
  await expect(row.getByRole("button", { name: /^PR #4243, .*1 more linked/ })).toBeVisible({
    timeout: 30_000,
  });
  await shot(page, "02-thread-row");

  await page.goto(`/${agentId}/${session.id}`);
  const details = page.getByRole("region", { name: "Thread details" });
  await expect(details.getByRole("button", { name: /^Pull request #4243\b/ })).toBeVisible({
    timeout: 60_000,
  });
  await details.getByRole("button", { name: "Show 1 more" }).click();
  await expect(details.getByRole("button", { name: /^Pull request #4242\b/ })).toBeVisible();
  await expect(details.getByRole("button", { name: /checks/i }).first()).toBeVisible({
    timeout: 60_000,
  });
  await expect(details.getByRole("button", { name: "Merge", exact: true }).first()).toBeVisible({
    timeout: 30_000,
  });
  expect(reads).toContain("4242");
  await shot(page, "03-thread-details");

  await details.getByRole("button", { name: /^Pull request #4242\b/ }).click();
  const panel = page.getByRole("region", { name: "Workspace panel" });
  await expect(panel.getByText("Add the widget").first()).toBeVisible({ timeout: 60_000 });
  await shot(page, "04-pull-request-tab");

  await panel.getByRole("button", { name: "Add panel surface" }).click();
  await page.getByRole("menuitem", { name: /Linked items/ }).click();
  const linked = panel.getByRole("link", { name: /^#4242 Add the widget/ });
  await expect(linked).toBeVisible({ timeout: 30_000 });
  await shot(page, "05-linked-items");
  await linked.click({ button: "right" });
  await page.getByRole("menuitem", { name: /Unlink from thread/ }).click();
  await expect
    .poll(async () => linkedUrls((await readSession(request, session.id)).metadata), {
      timeout: 30_000,
    })
    .toEqual([second]);
  await page.goto("/");
  await expect(row).toBeVisible({ timeout: 60_000 });
  await expect(row.getByRole("link", { name: /PR #4243/ })).toBeVisible({ timeout: 30_000 });
  await expect(row.getByRole("link", { name: /PR #4242/ })).toHaveCount(0);
});

test("switching a started agent thread's branch records it on the thread", async ({
  page,
  request,
}) => {
  test.setTimeout(420_000);
  const run = NodeCrypto.randomUUID().slice(0, 8);
  const agentId = await signIn(page);
  const folder = `branches-${run}`;
  await seedRepository(request, agentId, folder);
  const title = `Branch switch ${run}`;
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    {
      cwd: folder,
      metadata: { title },
      message: { text: "Reply with exactly the word BRANCH-OK and nothing else." },
    },
  );
  await page.goto(`/${agentId}/${session.id}`);
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation.getByText("BRANCH-OK", { exact: true }).first()).toBeVisible({
    timeout: 240_000,
  });

  const picker = page.getByRole("combobox", { name: /^Branch: / }).first();
  await expect(picker).toHaveAccessibleName("Branch: main", { timeout: 60_000 });
  await picker.click();
  await page
    .getByRole("option", { name: /rb-333-other/ })
    .first()
    .click();
  await expect(picker).toHaveAccessibleName("Branch: rb-333-other", { timeout: 60_000 });
  await expect
    .poll(async () => (await readSession(request, session.id)).metadata.branch ?? null, {
      timeout: 30_000,
    })
    .toBe("rb-333-other");
  await shot(page, "06-branch-switched");

  const sidebar = page.getByRole("navigation", { name: "Sessions" });
  const row = sidebar.locator("li", { has: page.getByText(title, { exact: true }) });
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy" }).hover();
  await expect(page.getByRole("menuitem", { name: "Branch" })).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press("Escape");
});
