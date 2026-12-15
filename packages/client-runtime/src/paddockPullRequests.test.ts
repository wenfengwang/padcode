import type { ExecResult } from "@paddockai/client";
import {
  ProjectId,
  PullRequestOperationError,
  PullRequestUnavailableError,
  type PullRequestRef,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { GitExec } from "./paddockGit.ts";
import { PaddockGitHubError } from "./paddockGitHub.ts";
import {
  involvedFilterOptions,
  listPullRequests,
  pullRequestSearchQuery,
  pullRequestUrlMatches,
  readPullRequestActivity,
  readPullRequestDetail,
  readPullRequestDiff,
  readInvolvedPullRequestFacets,
  readRepositoryFilterOptions,
  runPullRequestAction,
  setPullRequestFilesViewed,
  submitPullRequestReview,
  toPullRequestError,
} from "./paddockPullRequests.ts";

type Request = Parameters<GitExec>[0];

const CWD = "/home/user/workspace";
const projectId = ProjectId.make("agt_1");
const reference: PullRequestRef = { projectId, repository: "acme/web", number: 7 };

function result(stdout: string, exitCode = 0, stderr = "", truncated = false): ExecResult {
  return { exitCode, signal: null, stdout, stderr, truncated, durationMs: 1 };
}

function fakeExec(answer: (request: Request) => ExecResult | string) {
  const requests: Array<Request> = [];
  const exec: GitExec = async (request) => {
    requests.push(request);
    const reply = answer(request);
    return typeof reply === "string" ? result(reply) : reply;
  };
  return { exec, requests };
}

const graphQlBody = (request: Request) =>
  JSON.parse(request.stdin ?? "{}") as {
    readonly query: string;
    readonly variables: Record<string, unknown>;
  };

const actor = (login: string) => ({ __typename: "User", login, name: null, avatarUrl: null });
const reactions = (viewerHasReacted: boolean, ...logins: Array<string>) => [
  {
    content: "THUMBS_UP",
    viewerHasReacted,
    reactors: { totalCount: logins.length, nodes: logins.map((login) => ({ login })) },
  },
];

const detailAnswer = {
  data: {
    viewer: { login: "me" },
    repository: {
      nameWithOwner: "acme/web",
      mergeCommitAllowed: true,
      squashMergeAllowed: true,
      rebaseMergeAllowed: false,
      autoMergeAllowed: true,
      viewerPermission: "WRITE",
      pullRequest: {
        number: 7,
        title: "Add the thing",
        url: "https://github.com/acme/web/pull/7",
        body: "Body",
        state: "MERGED",
        isDraft: false,
        mergeable: "UNKNOWN",
        additions: 10,
        deletions: 2,
        changedFiles: 3,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-02T00:00:00Z",
        mergedAt: "2026-12-02T00:00:00Z",
        closedAt: "2026-12-02T00:00:00Z",
        headRefName: "feature",
        baseRefName: "main",
        headRefOid: "abc123",
        maintainerCanModify: false,
        isCrossRepository: false,
        mergeStateStatus: "UNKNOWN",
        viewerCanUpdate: true,
        viewerDidAuthor: false,
        viewerCanUpdateBranch: false,
        headRef: { id: "REF_1" },
        headRepositoryOwner: { __typename: "Organization" },
        headRepository: { nameWithOwner: "acme/web", viewerPermission: "WRITE" },
        mergeCommit: { oid: "def456" },
        mergedBy: actor("lead"),
        author: { __typename: "Bot", login: "dependabot", name: null, avatarUrl: "a.png" },
        autoMergeRequest: null,
        reviewRequests: {
          nodes: [
            {
              requestedReviewer: { __typename: "User", login: "rev", name: "Rev", avatarUrl: null },
            },
            {
              requestedReviewer: {
                __typename: "Team",
                combinedSlug: "acme/core",
                teamName: "Core",
                teamAvatarUrl: null,
              },
            },
          ],
        },
        labels: { nodes: [{ name: "bug", color: "d73a4a", description: null }] },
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
                        conclusion: "FAILURE",
                        detailsUrl: "https://ci/1",
                      },
                      {
                        __typename: "StatusContext",
                        context: "deploy",
                        state: "PENDING",
                        targetUrl: null,
                        description: "waiting",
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

describe("readPullRequestDetail", () => {
  it("maps one GraphQL read to the detail, with variables only in the body", async () => {
    const { exec, requests } = fakeExec(() => JSON.stringify(detailAnswer));
    const detail = await readPullRequestDetail(exec, CWD, reference);

    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request?.command).toEqual(["gh", "api", "--method", "POST", "--input", "-", "graphql"]);
    expect(request?.cwd).toBe(CWD);
    expect(graphQlBody(request!).variables).toEqual({ owner: "acme", name: "web", number: 7 });
    expect(graphQlBody(request!).query).not.toContain("acme");

    expect(detail).toMatchObject({
      projectId,
      repository: "acme/web",
      state: "merged",
      mergeability: "unknown",
      headSha: "abc123",
      mergeCommitSha: "def456",
      mergedBy: { login: "lead" },
      author: { login: "dependabot", isBot: true },
      mergeCapabilities: { merge: true, squash: true, rebase: false },
      viewer: "me",
      autoMergeEnabled: false,
      labels: [{ name: "bug", color: "d73a4a", description: null }],
    });
    expect(detail.reviewers.map((reviewer) => reviewer.login)).toEqual(["rev", "acme/core"]);
    expect(detail.checks).toEqual([
      { name: "test", status: "failure", description: null, url: "https://ci/1" },
      { name: "deploy", status: "pending", description: "waiting", url: null },
    ]);
    expect(detail.viewerPermissions.actions).toEqual([
      "delete-branch",
      "merge",
      "enable-auto-merge",
      "disable-auto-merge",
      "ready",
      "draft",
      "close",
      "reopen",
    ]);
    expect(detail.viewerPermissions.verdicts).toEqual(["comment", "approve", "request-changes"]);
    expect(detail.capabilities.actions).not.toContain("revert");
  });

  it("reads an enterprise host through --hostname", async () => {
    const { exec, requests } = fakeExec(() => JSON.stringify(detailAnswer));
    await readPullRequestDetail(exec, CWD, { ...reference, host: "ghe.example.com" });
    expect(requests[0]?.command.slice(0, 4)).toEqual([
      "gh",
      "api",
      "--hostname",
      "ghe.example.com",
    ]);
  });

  it("fails as not found when the repository has no such pull request", async () => {
    const { exec } = fakeExec(() =>
      JSON.stringify({ data: { viewer: { login: "me" }, repository: null } }),
    );
    const error = await readPullRequestDetail(exec, CWD, reference).catch((cause) => cause);
    expect(toPullRequestError("detail", error)).toMatchObject({
      _tag: "PullRequestOperationError",
      reason: "not-found",
    });
  });
});

function detailWith(
  repository: Record<string, unknown>,
  pullRequest: Record<string, unknown>,
): string {
  const base = detailAnswer.data.repository;
  return JSON.stringify({
    data: {
      viewer: { login: "me" },
      repository: { ...base, ...repository, pullRequest: { ...base.pullRequest, ...pullRequest } },
    },
  });
}

describe("viewer permissions", () => {
  const open = { state: "OPEN", mergedAt: null, closedAt: null };

  it("gives a reader comments only", async () => {
    const { exec } = fakeExec(() =>
      detailWith({ viewerPermission: "READ" }, { ...open, viewerCanUpdate: false }),
    );
    const { viewerPermissions } = await readPullRequestDetail(exec, CWD, reference);
    expect(viewerPermissions).toMatchObject({
      actions: [],
      comment: true,
      resolve: false,
      requestReviewers: false,
      labels: false,
      maintainerEdits: false,
    });
  });

  it("lets triage label but not merge or request reviewers", async () => {
    const { exec } = fakeExec(() =>
      detailWith({ viewerPermission: "TRIAGE" }, { ...open, viewerCanUpdate: false }),
    );
    const { viewerPermissions } = await readPullRequestDetail(exec, CWD, reference);
    expect(viewerPermissions).toMatchObject({ actions: [], labels: true, requestReviewers: false });
  });

  it("limits an author to comment reviews and offers maintainer edits on their open fork", async () => {
    const { exec } = fakeExec(() =>
      detailWith(
        { viewerPermission: "READ" },
        {
          ...open,
          viewerDidAuthor: true,
          isCrossRepository: true,
          headRepositoryOwner: { __typename: "User" },
        },
      ),
    );
    const { viewerPermissions } = await readPullRequestDetail(exec, CWD, reference);
    expect(viewerPermissions).toMatchObject({
      actions: ["ready", "draft", "close", "reopen"],
      resolve: true,
      verdicts: ["comment"],
      maintainerEdits: true,
    });
  });

  it("offers neither auto-merge on a repository without it nor branch deletion while open", async () => {
    const { exec } = fakeExec(() => detailWith({ autoMergeAllowed: false }, open));
    const { viewerPermissions } = await readPullRequestDetail(exec, CWD, reference);
    expect(viewerPermissions.actions).toEqual([
      "merge",
      "disable-auto-merge",
      "ready",
      "draft",
      "close",
      "reopen",
    ]);
  });

  it("does not offer auto-merge when the pull request can merge right away", async () => {
    const { exec } = fakeExec(() => detailWith({}, { ...open, mergeStateStatus: "CLEAN" }));
    const { viewerPermissions } = await readPullRequestDetail(exec, CWD, reference);
    expect(viewerPermissions.actions).not.toContain("enable-auto-merge");
  });
});

describe("check statuses", () => {
  it("maps check runs and statuses to one status each", async () => {
    const run = (name: string, status: string, conclusion: string | null) => ({
      __typename: "CheckRun",
      name,
      status,
      conclusion,
      detailsUrl: null,
    });
    const contexts = [
      run("running", "IN_PROGRESS", null),
      run("timed-out", "COMPLETED", "TIMED_OUT"),
      run("skipped", "COMPLETED", "SKIPPED"),
      run("cancelled", "COMPLETED", "CANCELLED"),
      run("needs-action", "COMPLETED", "ACTION_REQUIRED"),
      run("stale", "COMPLETED", "STALE"),
      {
        __typename: "StatusContext",
        context: "errored",
        state: "ERROR",
        targetUrl: null,
        description: null,
      },
      {
        __typename: "StatusContext",
        context: "ok",
        state: "SUCCESS",
        targetUrl: null,
        description: null,
      },
    ];
    const { exec } = fakeExec(() =>
      detailWith(
        {},
        {
          commits: {
            nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: contexts } } } }],
          },
        },
      ),
    );
    const { checks } = await readPullRequestDetail(exec, CWD, reference);
    expect(checks.map((check) => [check.name, check.status])).toEqual([
      ["running", "pending"],
      ["timed-out", "failure"],
      ["skipped", "skipped"],
      ["cancelled", "cancelled"],
      ["needs-action", "action-required"],
      ["stale", "neutral"],
      ["errored", "failure"],
      ["ok", "success"],
    ]);
  });
});

describe("toPullRequestError", () => {
  it("fails clearly when GitHub's answer passes the exec output limit", async () => {
    const { exec } = fakeExec(() => result('{"data":', 0, "", true));
    const error = await readPullRequestDetail(exec, CWD, reference).catch((cause) => cause);
    expect(error).toMatchObject({ _tag: "PaddockGitHubError", failure: "command_failed" });
    expect(error.detail).toContain("output limit");
  });

  it("asks to connect GitHub when gh has no credential", async () => {
    const { exec } = fakeExec(() =>
      result("", 4, "To get started with GitHub CLI, run: gh auth login"),
    );
    const error = toPullRequestError(
      "detail",
      await readPullRequestDetail(exec, CWD, reference).catch((cause) => cause),
    );
    expect(error).toBeInstanceOf(PullRequestUnavailableError);
    expect(error).toMatchObject({
      reason: "cli-unauthenticated",
      requirement: "Connect GitHub in Settings",
    });
  });

  it("reports a missing gh as cli-missing", () => {
    expect(
      toPullRequestError(
        "detail",
        new PaddockGitHubError({ operation: "detail", failure: "gh_missing", detail: "" }),
      ),
    ).toMatchObject({ _tag: "PullRequestUnavailableError", reason: "cli-missing" });
  });

  it("keeps other failures as operation errors with their detail", () => {
    const error = toPullRequestError(
      "comment",
      new PaddockGitHubError({ operation: "comment", failure: "command_failed", detail: "boom" }),
    );
    expect(error).toBeInstanceOf(PullRequestOperationError);
    expect(error).toMatchObject({ operation: "comment", detail: "boom" });
  });
});

describe("readPullRequestActivity", () => {
  it("leaves out hidden remarks and bodiless comment reviews, and maps review threads", async () => {
    const remark = {
      lastEditedAt: null,
      url: null,
      isMinimized: false,
      viewerCanUpdate: false,
      author: actor("ann"),
      reactionGroups: [],
    };
    const { exec } = fakeExec(() =>
      JSON.stringify({
        data: {
          viewer: { login: "me" },
          repository: {
            pullRequest: {
              author: actor("ann"),
              reactionGroups: reactions(true, "me", "bob"),
              reviewRequests: { nodes: [] },
              comments: {
                totalCount: 2,
                pageInfo: { hasPreviousPage: false },
                nodes: [
                  { ...remark, id: "c1", body: "first", createdAt: "2026-12-01T00:00:00Z" },
                  {
                    ...remark,
                    id: "c2",
                    body: "spam",
                    createdAt: "2026-12-01T01:00:00Z",
                    isMinimized: true,
                  },
                ],
              },
              reviews: {
                totalCount: 2,
                pageInfo: { hasPreviousPage: false },
                nodes: [
                  {
                    ...remark,
                    id: "r1",
                    body: "",
                    state: "APPROVED",
                    submittedAt: "2026-12-01T02:00:00Z",
                  },
                  {
                    ...remark,
                    id: "r2",
                    body: "",
                    state: "COMMENTED",
                    submittedAt: "2026-12-01T03:00:00Z",
                  },
                ],
              },
              reviewThreads: {
                pageInfo: { hasNextPage: false },
                nodes: [
                  {
                    id: "t1",
                    isResolved: false,
                    isOutdated: false,
                    path: "src/a.ts",
                    line: 4,
                    diffSide: "LEFT",
                    viewerCanResolve: true,
                    viewerCanUnresolve: false,
                    comments: {
                      totalCount: 30,
                      pageInfo: { hasNextPage: true, endCursor: "cur" },
                      nodes: [
                        {
                          id: "tc1",
                          author: actor("bob"),
                          body: "nit",
                          createdAt: "2026-12-01T04:00:00Z",
                          lastEditedAt: null,
                          url: null,
                          isMinimized: false,
                          viewerCanUpdate: true,
                          pullRequestReview: { url: "https://r" },
                          reactionGroups: [],
                        },
                      ],
                    },
                  },
                ],
              },
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: "abc",
                      messageHeadline: "Fix",
                      committedDate: "2026-12-01T00:00:00Z",
                      authors: {
                        nodes: [{ name: "Ann", avatarUrl: null, user: { login: "ann" } }],
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      }),
    );
    const activity = await readPullRequestActivity(exec, CWD, reference);

    expect(activity.comments.map((comment) => [comment.id, comment.kind])).toEqual([
      ["c1", "issue-comment"],
      ["r1", "review"],
    ]);
    expect(activity.commentCount).toBe(2);
    expect(activity.commentsTruncated).toBe(false);
    expect(activity.reviewThreads).toEqual([
      {
        id: "t1",
        path: "src/a.ts",
        line: 4,
        side: "left",
        isResolved: false,
        isOutdated: false,
        comments: [
          {
            id: "tc1",
            author: { login: "bob", name: null, avatarUrl: null },
            body: "nit",
            createdAt: "2026-12-01T04:00:00Z",
            editedAt: null,
            url: null,
            reviewUrl: "https://r",
            reactions: [],
            canEdit: true,
          },
        ],
        commentCount: 30,
        nextCommentsCursor: "cur",
        canResolve: true,
      },
    ]);
    expect(activity.reactions).toEqual([
      { content: "thumbs-up", count: 2, actors: ["bob"], viewerHasReacted: true },
    ]);
    expect(activity.commits[0]?.authors).toEqual([{ login: "ann", name: "Ann", avatarUrl: null }]);
  });
});

describe("readPullRequestDiff", () => {
  const patch = [
    "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
    "diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -1 +1 @@\n-c\n+d\n",
  ].join("");

  it("reads the pull request diff through the REST diff media type", async () => {
    const { exec, requests } = fakeExec(() => patch);
    const diff = await readPullRequestDiff(exec, CWD, reference);
    expect(requests[0]?.command).toEqual([
      "gh",
      "api",
      "-H",
      "Accept: application/vnd.github.diff",
      "repos/acme/web/pulls/7",
    ]);
    expect(diff).toEqual({ patch, truncated: false, nextCursor: null });
  });

  it("reads one file of a commit from the commit's file list", async () => {
    const { exec, requests } = fakeExec(() =>
      JSON.stringify({
        files: [
          {
            filename: "a.ts",
            status: "modified",
            additions: 1,
            deletions: 1,
            patch: "@@ -1 +1 @@\n-a\n+b",
          },
          {
            filename: "b.ts",
            status: "added",
            additions: 1,
            deletions: 0,
            patch: "@@ -0,0 +1 @@\n+d",
          },
        ],
      }),
    );
    const diff = await readPullRequestDiff(exec, CWD, {
      ...reference,
      commit: "abc",
      path: "b.ts",
    });
    expect(requests[0]?.command.at(-1)).toBe("repos/acme/web/commits/abc");
    expect(diff.patch).toBe(
      "diff --git a/b.ts b/b.ts\n--- /dev/null\n+++ b/b.ts\n@@ -0,0 +1 @@\n+d\n",
    );
  });

  it("drops the file cut by the exec output limit and reports the diff truncated", async () => {
    const { exec } = fakeExec(() =>
      result(`${patch}diff --git a/c.ts b/c.ts\n--- a/c`, 0, "", true),
    );
    const diff = await readPullRequestDiff(exec, CWD, reference);
    expect(diff).toEqual({ patch, truncated: true, nextCursor: null });
  });

  it("stops at a file boundary under the size limit", async () => {
    const big = `diff --git a/big.ts b/big.ts\n+${"x".repeat(950_000)}\n`;
    const { exec } = fakeExec(() => `${patch}${big}`);
    const diff = await readPullRequestDiff(exec, CWD, reference);
    expect(diff).toEqual({ patch, truncated: true, nextCursor: null });
  });

  it("pages the changed files when GitHub refuses the whole diff", async () => {
    const files = Array.from({ length: 50 }, (_, index) => ({
      filename: `f${index}.ts`,
      status: "modified",
      additions: 1,
      deletions: 1,
      ...(index === 0 ? {} : { patch: "@@ -1 +1 @@\n-a\n+b" }),
    }));
    const { exec, requests } = fakeExec((request) =>
      request.command.includes("Accept: application/vnd.github.diff")
        ? result(
            "",
            1,
            "gh: Sorry, the diff exceeded the maximum number of files (300). (HTTP 406)",
          )
        : JSON.stringify(files),
    );
    const diff = await readPullRequestDiff(exec, CWD, reference);
    expect(requests[1]?.command.at(-1)).toBe("repos/acme/web/pulls/7/files?per_page=50&page=1");
    expect(diff.nextCursor).toBe("2");
    expect(diff.truncated).toBe(true);
    expect(diff.omittedFileStats).toEqual([{ path: "f0.ts", additions: 1, deletions: 1 }]);
    expect(diff.patch.startsWith("diff --git a/f1.ts b/f1.ts\n--- a/f1.ts\n+++ b/f1.ts\n@@")).toBe(
      true,
    );

    const next = await readPullRequestDiff(exec, CWD, { ...reference, cursor: "2" });
    expect(requests.at(-1)?.command.at(-1)).toBe("repos/acme/web/pulls/7/files?per_page=50&page=2");
    expect(next.nextCursor).toBe("3");
  });
});

describe("runPullRequestAction", () => {
  it("merges with the chosen method, pinned to the head the caller saw", async () => {
    const { exec, requests } = fakeExec(() => "");
    await runPullRequestAction(exec, CWD, {
      ...reference,
      host: "github.com",
      action: "merge",
      mergeMethod: "squash",
      expectedHeadSha: "abc123",
    });
    expect(requests[0]?.command).toEqual([
      "gh",
      "pr",
      "merge",
      "--squash",
      "--match-head-commit",
      "abc123",
      "7",
      "-R",
      "acme/web",
    ]);
  });

  it("turns a pull request back into a draft with gh pr ready --undo", async () => {
    const { exec, requests } = fakeExec(() => "");
    await runPullRequestAction(exec, CWD, { ...reference, action: "draft" });
    expect(requests[0]?.command).toEqual(["gh", "pr", "ready", "--undo", "7", "-R", "acme/web"]);
  });

  it("deletes the head branch through an endpoint that answers 204 with no body", async () => {
    const { exec, requests } = fakeExec((request) =>
      request.command[1] === "pr"
        ? JSON.stringify({
            headRefName: "feature/x",
            headRepository: { name: "web" },
            headRepositoryOwner: { login: "fork" },
          })
        : "",
    );
    await runPullRequestAction(exec, CWD, { ...reference, action: "delete-branch" });
    expect(requests[1]?.command).toEqual([
      "gh",
      "api",
      "--method",
      "DELETE",
      "repos/fork/web/git/refs/heads/feature/x",
    ]);
  });

  it("refuses actions gh does not offer", async () => {
    const { exec, requests } = fakeExec(() => "");
    const error = await runPullRequestAction(exec, CWD, { ...reference, action: "revert" }).catch(
      (cause) => cause,
    );
    expect(requests).toHaveLength(0);
    expect(error).toMatchObject({ _tag: "PaddockGitHubError", failure: "unsupported" });
  });
});

describe("writes", () => {
  it("marks files viewed in one mutation with each path a variable", async () => {
    const { exec, requests } = fakeExec((request) =>
      graphQlBody(request).query.startsWith("query")
        ? JSON.stringify({ data: { repository: { pullRequest: { id: "PR_1" } } } })
        : JSON.stringify({ data: {} }),
    );
    await setPullRequestFilesViewed(exec, CWD, {
      ...reference,
      files: [
        { path: 'src/"quoted".ts', viewed: true },
        { path: "b.ts", viewed: false },
      ],
    });
    const mutation = graphQlBody(requests[1]!);
    expect(mutation.query).toContain("f0:markFileAsViewed");
    expect(mutation.query).toContain("f1:unmarkFileAsViewed");
    expect(mutation.query).not.toContain("quoted");
    expect(mutation.variables).toEqual({ id: "PR_1", p0: 'src/"quoted".ts', p1: "b.ts" });
  });

  it("submits a review with ranged inline comments on the right sides", async () => {
    const { exec, requests } = fakeExec(() => "{}");
    await submitPullRequestReview(exec, CWD, {
      ...reference,
      expectedHeadSha: "abc",
      verdict: "request-changes",
      body: "Please fix",
      comments: [
        {
          path: "a.ts",
          startPosition: { kind: "deleted", oldLine: 3 },
          position: { kind: "context", oldLine: 4, newLine: 5, side: "right" },
          body: "here",
        },
      ],
    });
    expect(requests[0]?.command).toEqual([
      "gh",
      "api",
      "--method",
      "POST",
      "--input",
      "-",
      "repos/acme/web/pulls/7/reviews",
    ]);
    expect(JSON.parse(requests[0]?.stdin ?? "")).toEqual({
      commit_id: "abc",
      event: "REQUEST_CHANGES",
      body: "Please fix",
      comments: [
        { path: "a.ts", start_line: 3, start_side: "LEFT", line: 5, side: "RIGHT", body: "here" },
      ],
    });
  });
});

describe("listing", () => {
  it("builds the search from the scope and filters", () => {
    expect(
      pullRequestSearchQuery({
        state: "closed",
        involvement: "reviewing",
        filters: { draft: "hide", labels: [["bug", "p1"]], excludedLabels: ["wip"] },
        query: "repo:acme/web",
      }),
    ).toBe(
      'is:pr archived:false sort:updated-desc is:closed is:unmerged review-requested:@me draft:false label:"bug","p1" -label:"wip" repo:acme/web',
    );
  });

  it("maps search results to list entries with the next cursor", async () => {
    const { exec, requests } = fakeExec(() =>
      JSON.stringify({
        data: {
          viewer: { login: "me" },
          search: {
            pageInfo: { hasNextPage: true, endCursor: "next" },
            nodes: [
              { __typename: "Issue" },
              {
                __typename: "PullRequest",
                number: 3,
                title: "Fix",
                url: "https://github.com/acme/web/pull/3",
                state: "OPEN",
                isDraft: true,
                mergeable: "MERGEABLE",
                reviewDecision: "APPROVED",
                additions: 1,
                deletions: 2,
                createdAt: "2026-12-01T00:00:00Z",
                updatedAt: "2026-12-02T00:00:00Z",
                mergedAt: null,
                headRefName: "fix",
                baseRefName: "main",
                author: actor("ann"),
                repository: { nameWithOwner: "acme/web", isPrivate: true },
                labels: { nodes: [] },
                reviewRequests: { nodes: [{ requestedReviewer: { login: "me" } }] },
                commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
              },
            ],
          },
        },
      }),
    );
    const answer = await listPullRequests(exec, CWD, projectId, {
      state: "open",
      limit: 20,
      cursors: { "github.com": "prev" },
    });
    expect(graphQlBody(requests[0]!).variables).toMatchObject({ first: 20, after: "prev" });
    expect(answer.viewers).toEqual({ "github.com": "me" });
    expect(answer.nextCursors).toEqual({ "github.com": "next" });
    expect(answer.entries).toHaveLength(1);
    expect(answer.entries[0]).toMatchObject({
      projectId,
      host: "github.com",
      repository: "acme/web",
      number: 3,
      isDraft: true,
      mergeability: "mergeable",
      reviewDecision: "approved",
      checksState: "passing",
      viewerReviewRequested: true,
      visibility: "private",
    });
  });
});

describe("pullRequestUrlMatches", () => {
  it("matches a pull request URL against a reference, host included", () => {
    const url = "https://github.com/Acme/Web/pull/7";
    expect(pullRequestUrlMatches(url, reference)).toBe(true);
    expect(pullRequestUrlMatches(url, { ...reference, number: 8 })).toBe(false);
    expect(pullRequestUrlMatches(url, { ...reference, host: "ghe.example.com" })).toBe(false);
    expect(pullRequestUrlMatches("https://github.com/acme/web/issues/7", reference)).toBe(false);
  });
});

describe("filter options", () => {
  const label = (name: string) => ({ name, color: "ff0000", description: null });

  it("offers the authors and labels of the pull requests the listing covers, ranked by the query", async () => {
    const { exec, requests } = fakeExec(() =>
      JSON.stringify({
        data: {
          search: {
            pageInfo: { hasNextPage: true },
            nodes: [
              {
                __typename: "PullRequest",
                author: { ...actor("alicia"), name: "Al" },
                labels: { nodes: [label("bug"), label("debug-tools")] },
              },
              { __typename: "PullRequest", author: actor("al"), labels: { nodes: [label("bug")] } },
              { __typename: "PullRequest", author: actor("bob"), labels: { nodes: [] } },
              {
                __typename: "PullRequest",
                author: { __typename: "Bot", login: "alerts", avatarUrl: null },
                labels: { nodes: [] },
              },
              { __typename: "Issue" },
            ],
          },
        },
      }),
    );
    const facets = await readInvolvedPullRequestFacets(exec, CWD);
    expect(graphQlBody(requests[0]!).variables.q).toBe(pullRequestSearchQuery({ state: "all" }));

    const authors = involvedFilterOptions(facets, { kind: "authors", query: "al" });
    expect(authors.authors.map((author) => author.login)).toEqual(["al", "alicia"]);
    expect(authors.truncated).toBe(true);
    const labels = involvedFilterOptions(facets, { kind: "labels", query: "bug" });
    expect(labels.labels.map((option) => option.name)).toEqual(["bug", "debug-tools"]);
    expect(involvedFilterOptions(facets, { kind: "references" }).references).toEqual([]);
  });

  it("reads one repository's mentionable users for @ completion", async () => {
    const { exec, requests } = fakeExec(() =>
      JSON.stringify({
        data: {
          repository: {
            mentionableUsers: {
              pageInfo: { hasNextPage: false },
              nodes: [actor("octavia"), actor("oct")],
            },
          },
        },
      }),
    );
    const options = await readRepositoryFilterOptions(exec, CWD, {
      kind: "authors",
      repository: "acme/web",
      query: "oct",
    });
    expect(graphQlBody(requests[0]!).variables).toEqual({
      owner: "acme",
      name: "web",
      query: "oct",
    });
    expect(options.authors.map((author) => author.login)).toEqual(["oct", "octavia"]);
  });

  it("looks a typed number up beside the search, and searches alone when it is missing", async () => {
    const node = (number: number) => ({
      __typename: "PullRequest",
      number,
      title: `Change ${number}`,
      pullRequestState: "MERGED",
    });
    const { exec, requests } = fakeExec((request) =>
      graphQlBody(request).variables.exact === true
        ? result("", 1, "Could not resolve to an issue or pull request with the number of 12.")
        : JSON.stringify({
            data: {
              search: {
                pageInfo: { hasNextPage: false },
                nodes: [
                  node(120),
                  { __typename: "Issue", number: 12, title: "Bug", issueState: "OPEN" },
                ],
              },
            },
          }),
    );
    const options = await readRepositoryFilterOptions(exec, CWD, {
      kind: "references",
      repository: "acme/web",
      sigil: "#",
      query: "12",
    });
    expect(requests.map((request) => graphQlBody(request).variables)).toEqual([
      { owner: "acme", name: "web", q: "repo:acme/web sort:updated-desc", number: 12, exact: true },
      { owner: "acme", name: "web", q: "repo:acme/web sort:updated-desc", number: 0, exact: false },
    ]);
    expect(options.references).toEqual([
      { reference: "#12", kind: "issue", number: 12, title: "Bug", state: "open" },
      {
        reference: "#120",
        kind: "change-request",
        number: 120,
        title: "Change 120",
        state: "merged",
      },
    ]);
  });
});

describe("reference completion", () => {
  it("searches alone only when the typed number does not exist", async () => {
    const { exec, requests } = fakeExec(() =>
      result("", 1, "HTTP 502: Bad Gateway (https://api.github.com/graphql)"),
    );
    await expect(
      readRepositoryFilterOptions(exec, CWD, {
        kind: "references",
        repository: "acme/web",
        sigil: "#",
        query: "12",
      }),
    ).rejects.toBeDefined();
    expect(requests).toHaveLength(1);
  });
});
