import type { ExecRequest, ExecResult } from "@paddockai/client";
import { IssueTrackerKind, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { GitExec } from "./paddockGit.ts";
import {
  githubRepositoriesOf,
  listGitHubIssues,
  reactToGitHubIssue,
  readGitHubIssue,
  readGitHubIssueCandidates,
  setGitHubIssueState,
  toIssueError,
  updateGitHubIssue,
} from "./paddockIssues.ts";

const projectId = ProjectId.make("agt_test");
const tracker = IssueTrackerKind.make("github");
const ref = { projectId, tracker, scope: "acme/widgets", key: "7" };

interface Call {
  readonly command: ReadonlyArray<string>;
  readonly body: { readonly query?: string; readonly variables?: Record<string, unknown> } | null;
}

function fakeExec(answer: (call: Call) => unknown, exitCode = 0) {
  const calls: Call[] = [];
  const exec: GitExec = async (request: ExecRequest): Promise<ExecResult> => {
    const call = {
      command: request.command,
      body:
        request.stdin === undefined || request.stdin === null ? null : JSON.parse(request.stdin),
    };
    calls.push(call);
    const value = answer(call);
    return {
      exitCode,
      signal: null,
      stdout: typeof value === "string" ? value : JSON.stringify(value),
      stderr: exitCode === 0 ? "" : "gh: To use GitHub CLI, please run: gh auth login",
      truncated: false,
      durationMs: 0,
    };
  };
  return { exec, calls };
}

const issueRow = (number: number, updatedAt: string) => ({
  __typename: "Issue",
  number,
  title: `Issue ${number}`,
  url: `https://github.com/acme/widgets/issues/${number}`,
  state: "OPEN",
  stateReason: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt,
  closedAt: null,
  author: { login: "octo", avatarUrl: "https://avatars/octo", name: "Octo Cat" },
  assignees: { nodes: [{ login: "hubot", name: null, avatarUrl: null }] },
  labels: { nodes: [{ name: "bug", color: "d73a4a" }] },
  comments: { totalCount: 3 },
});

describe("githubRepositoriesOf", () => {
  it("keeps github.com remotes once, in https and ssh form", () => {
    expect(
      githubRepositoriesOf(
        [
          "https://github.com/acme/widgets.git",
          "git@github.com:acme/Widgets.git",
          "ssh://git@github.com/acme/gadgets",
          "https://gitlab.com/acme/other.git",
          "",
        ].join("\n"),
      ),
    ).toEqual(["acme/widgets", "acme/gadgets"]);
  });
});

describe("listGitHubIssues", () => {
  it("searches each checked-out repository and merges newest first", async () => {
    const { exec, calls } = fakeExec((call) => {
      if (call.command[0] === "sh") {
        return "https://github.com/acme/widgets.git\nhttps://github.com/acme/gadgets.git\n";
      }
      const q = String(call.body?.variables?.q);
      return {
        data: {
          viewer: { login: "octo" },
          search: q.includes("repo:acme/widgets")
            ? {
                pageInfo: { hasNextPage: true, endCursor: "c1" },
                nodes: [issueRow(7, "2026-02-01T00:00:00Z"), { __typename: "PullRequest" }],
              }
            : {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [issueRow(9, "2026-03-01T00:00:00Z")],
              },
        },
      };
    });
    const result = await listGitHubIssues(exec, {
      cwd: "/workspace",
      projectId,
      listing: { state: "open", involvement: "assigned", labels: ["bug"], limit: 50 },
    });
    expect(result.entries.map((entry) => [entry.scope, entry.key])).toEqual([
      ["acme/gadgets", "9"],
      ["acme/widgets", "7"],
    ]);
    expect(result.entries[1]).toMatchObject({
      tracker: "github",
      host: "github.com",
      displayKey: "#7",
      projectId,
      projectTitle: "acme/widgets",
      state: { category: "open", name: "Open" },
      labels: [{ name: "bug", color: "d73a4a" }],
      commentCount: 3,
    });
    expect(result.nextCursors).toEqual({ "github.com acme/widgets": "c1" });
    expect(result.viewers).toEqual({ "github.com": "octo" });
    expect(result.trackers).toMatchObject([{ host: "github.com", projectCount: 2 }]);
    const searchQuery = String(calls[1]?.body?.variables?.q);
    expect(searchQuery).toContain("is:open");
    expect(searchQuery).toContain("assignee:@me");
    expect(searchQuery).toContain('label:"bug"');
    expect(calls[1]?.command).toEqual(["gh", "api", "--method", "POST", "--input", "-", "graphql"]);
  });

  it("continues only the scopes named in the cursors", async () => {
    const { exec, calls } = fakeExec((call) =>
      call.command[0] === "sh"
        ? "https://github.com/acme/widgets.git\nhttps://github.com/acme/gadgets.git\n"
        : {
            data: {
              viewer: { login: "octo" },
              search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            },
          },
    );
    await listGitHubIssues(exec, {
      cwd: "/workspace",
      projectId,
      listing: { state: "all", cursors: { "github.com acme/widgets": "c1" } },
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.body?.variables).toMatchObject({ cursor: "c1" });
  });

  it("fails as a whole when no repository could be read", async () => {
    const { exec } = fakeExec(() => "https://github.com/acme/widgets.git\n");
    const failing: GitExec = async (request) =>
      request.command[0] === "sh"
        ? exec(request)
        : {
            exitCode: 4,
            signal: null,
            stdout: "",
            stderr: "gh auth login required",
            truncated: false,
            durationMs: 0,
          };
    const error = await listGitHubIssues(failing, {
      cwd: "/workspace",
      projectId,
      listing: { state: "open" },
    }).catch((cause: unknown) => cause);
    expect(toIssueError("listIssues", error).message).toContain("Connect GitHub in Settings");
  });
});

describe("readGitHubIssue", () => {
  it("maps the issue, comments, events and linked pull requests", async () => {
    const { exec } = fakeExec(() => ({
      data: {
        viewer: { login: "octo" },
        repository: {
          viewerPermission: "WRITE",
          issue: {
            ...issueRow(7, "2026-02-01T00:00:00Z"),
            state: "CLOSED",
            stateReason: "NOT_PLANNED",
            closedAt: "2026-02-02T00:00:00Z",
            body: "Body",
            viewerCanUpdate: true,
            viewerCanClose: true,
            viewerCanReopen: false,
            reactionGroups: [
              {
                content: "THUMBS_UP",
                viewerHasReacted: true,
                reactors: { totalCount: 2, nodes: [{ login: "octo" }, { login: "hubot" }] },
              },
            ],
            comments: {
              totalCount: 101,
              pageInfo: { hasPreviousPage: true, startCursor: "older" },
              nodes: [
                {
                  id: "IC_1",
                  author: { login: "hubot", avatarUrl: null },
                  body: "Hi",
                  createdAt: "2026-02-01T01:00:00Z",
                  url: "https://github.com/acme/widgets/issues/7#issuecomment-1",
                  reactionGroups: [],
                },
              ],
            },
            closedByPullRequestsReferences: {
              nodes: [
                {
                  number: 8,
                  title: "Fix",
                  url: "https://github.com/acme/widgets/pull/8",
                  state: "MERGED",
                  isDraft: false,
                  repository: { nameWithOwner: "acme/widgets" },
                },
              ],
            },
            timelineItems: {
              nodes: [
                {
                  __typename: "LabeledEvent",
                  id: "LE_1",
                  createdAt: "2026-02-01T02:00:00Z",
                  actor: { login: "octo", avatarUrl: null },
                  label: { name: "bug" },
                },
                {
                  __typename: "CrossReferencedEvent",
                  id: "CR_1",
                  createdAt: "2026-02-01T03:00:00Z",
                  actor: { login: "octo", avatarUrl: null },
                  source: {
                    __typename: "PullRequest",
                    number: 10,
                    title: "Related",
                    url: "https://github.com/acme/widgets/pull/10",
                    state: "OPEN",
                    isDraft: true,
                    repository: { nameWithOwner: "acme/widgets" },
                  },
                },
              ],
            },
          },
        },
      },
    }));
    const detail = await readGitHubIssue(exec, "/workspace", ref);
    expect(detail).toMatchObject({
      key: "7",
      state: { category: "closed", name: "Not planned", closeReason: "not-planned" },
      viewer: "octo",
      body: "Body",
      commentCount: 101,
      commentsCursor: "older",
      writable: true,
      viewerPermissions: { setState: false, edit: true, labels: true, assignees: true },
      reactions: [{ content: "thumbs-up", count: 2, actors: ["hubot"], viewerHasReacted: true }],
      comments: [{ id: "IC_1", body: "Hi", author: { login: "hubot" } }],
    });
    expect(detail.states.map((state) => state.name)).toEqual([
      "Open",
      "Completed",
      "Not planned",
      "Duplicate",
    ]);
    expect(detail.events.map((event) => [event.kind, event.detail])).toEqual([
      ["labeled", "bug"],
      ["referenced", "acme/widgets#10"],
    ]);
    expect(
      detail.linkedPullRequests.map((pull) => [pull.number, pull.state, pull.closesIssue]),
    ).toEqual([
      [8, "merged", true],
      [10, "open", false],
    ]);
  });

  it("refuses a key that is not an issue number without running gh", async () => {
    const { exec, calls } = fakeExec(() => ({}));
    const error = await readGitHubIssue(exec, "/workspace", { ...ref, key: "abc" }).catch(
      (cause: unknown) => cause,
    );
    expect(toIssueError("getIssue", error).reason).toBe("not-found");
    expect(calls).toHaveLength(0);
  });
});

describe("writes", () => {
  it("reports labels GitHub dropped for want of triage access", async () => {
    const { exec, calls } = fakeExec(() => ({ labels: [], assignees: [] }));
    const error = await updateGitHubIssue(exec, "/workspace", {
      ...ref,
      labels: ["bug"],
    }).catch((cause: unknown) => cause);
    expect(calls[0]?.command).toContain("repos/acme/widgets/issues/7");
    expect(calls[0]?.body).toEqual({ labels: ["bug"] });
    expect(toIssueError("update", error).message).toContain("triage access");
  });

  it("closes with the state reason GitHub records", async () => {
    const { exec, calls } = fakeExec(() => ({}));
    await setGitHubIssueState(exec, "/workspace", { ...ref, state: "Not planned" });
    expect(calls[0]?.command).toEqual([
      "gh",
      "api",
      "--method",
      "PATCH",
      "--input",
      "-",
      "repos/acme/widgets/issues/7",
    ]);
    expect(calls[0]?.body).toEqual({ state: "closed", state_reason: "not_planned" });
  });

  it("reacts to a comment only once it is proven to belong to the issue", async () => {
    const { exec, calls } = fakeExec((call) =>
      call.body?.query?.startsWith("query")
        ? { data: { repository: { issue: { id: "I_7" } }, node: { issue: { id: "I_7" } } } }
        : { data: { addReaction: { clientMutationId: null } } },
    );
    await reactToGitHubIssue(exec, "/workspace", {
      ...ref,
      subjectId: "IC_1",
      content: "heart",
      reacted: true,
    });
    expect(calls[1]?.body?.variables).toEqual({ subjectId: "IC_1", content: "HEART" });
    expect(calls[1]?.body?.query).toContain("addReaction");

    const foreign = fakeExec(() => ({
      data: { repository: { issue: { id: "I_7" } }, node: { issue: { id: "I_99" } } },
    }));
    const error = await reactToGitHubIssue(foreign.exec, "/workspace", {
      ...ref,
      subjectId: "IC_2",
      content: "heart",
      reacted: true,
    }).catch((cause: unknown) => cause);
    expect(toIssueError("setReaction", error).message).toContain("does not belong");
    expect(foreign.calls).toHaveLength(1);
  });
});

describe("readGitHubIssueCandidates", () => {
  it("offers labels and people, searching people past the first page", async () => {
    const { exec, calls } = fakeExec(() => ({
      data: {
        repository: {
          labels: {
            pageInfo: { hasNextPage: false },
            nodes: [{ name: "bug", color: "d73a4a", description: null }],
          },
          assignableUsers: {
            pageInfo: { hasNextPage: true },
            nodes: [{ login: "octo", name: "Octo", avatarUrl: null }],
          },
        },
      },
    }));
    const candidates = await readGitHubIssueCandidates(exec, "/workspace", {
      projectId,
      tracker,
      scope: "acme/widgets",
      query: "oc",
    });
    expect(calls[0]?.body?.variables).toEqual({ owner: "acme", name: "widgets", query: "oc" });
    expect(candidates).toEqual({
      labels: [{ name: "bug", color: "d73a4a", description: null }],
      assignees: [{ login: "octo", name: "Octo", avatarUrl: null, id: "octo" }],
      assigneeSearch: true,
      truncated: true,
    });
  });
});
