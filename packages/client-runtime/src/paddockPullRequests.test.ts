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
  listPullRequests,
  pullRequestSearchQuery,
  pullRequestUrlMatches,
  readPullRequestActivity,
  readPullRequestDetail,
  readPullRequestDiff,
  runPullRequestAction,
  setPullRequestFilesViewed,
  submitPullRequestReview,
  toPullRequestError,
} from "./paddockPullRequests.ts";

type Request = Parameters<GitExec>[0];

const CWD = "/home/user/workspace";
const projectId = ProjectId.make("agt_1");
const reference: PullRequestRef = { projectId, repository: "acme/web", number: 7 };

function result(stdout: string, exitCode = 0, stderr = ""): ExecResult {
  return { exitCode, signal: null, stdout, stderr, truncated: false, durationMs: 1 };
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
        viewerCanUpdate: true,
        viewerDidAuthor: false,
        viewerCanUpdateBranch: false,
        viewerCanDeleteHeadRef: true,
        headRepository: { nameWithOwner: "acme/web" },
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

describe("toPullRequestError", () => {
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

  it("keeps one file of a commit's diff", async () => {
    const { exec, requests } = fakeExec(() => patch);
    const diff = await readPullRequestDiff(exec, CWD, {
      ...reference,
      commit: "abc",
      path: "b.ts",
    });
    expect(requests[0]?.command.at(-1)).toBe("repos/acme/web/commits/abc");
    expect(diff.patch.startsWith("diff --git a/b.ts b/b.ts")).toBe(true);
    expect(diff.patch).not.toContain("a/a.ts");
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
