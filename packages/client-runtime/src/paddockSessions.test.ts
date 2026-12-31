import {
  type LayerConfig,
  type PaddockClient,
  PaddockConnectionError,
  PaddockError,
  PaddockTimeoutError,
  type Session,
} from "@paddockai/client";
import * as DateTime from "effect/DateTime";
import { AtomRegistry } from "effect/reactivity";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { mFallback, type M } from "gt-i18n";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  clearedSessionRequest,
  clearedSessionCreate,
  createPaddockQuestionTimes,
  paddockArchivedShellSnapshot,
  paddockSendRefused,
  paddockBackgroundWork,
  paddockModelIsDefault,
  newSessionCheckout,
  paddockOrphanedWorktree,
  paddockSessionFolder,
  type PaddockPullRequestStatus,
  paddockQuestionAskedAt,
  paddockSessionTakesModel,
  paddockShellSnapshot,
  paddockThreadShell,
  sessionListPatch,
  sessionMetadataPatch,
  paddockUntimedQuestions,
  sessionsRetryDelayMs,
  stopPaddockSession,
} from "./paddockSessions.ts";
import { resolveFollowUpDispatch } from "./padcodeFollowUpQueue.ts";
import {
  presentThreadShell,
  threadRuntimeCanArchive,
  threadRuntimeIsActive,
} from "./state/models.ts";
import { githubPullRequestKey, pullRequestMetadataKey } from "@t3tools/padcode-api/contract/github";
import { sourceControlClients } from "./sourceControlClients.ts";
import { threadPullRequestMetadataKey } from "./threadPullRequests.ts";

const keyOf = (url: string) =>
  threadPullRequestMetadataKey({ ...sourceControlClients.parseChangeRequestUrl(url)!.link, url });

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: "ses_1",
    agentId: "agt_1",
    externalId: null,
    harness: "claude-code",
    cwd: null,
    metadata: {},
    config: {
      model: null,
      smallModel: null,
      effort: null,
      speed: null,
      permissionMode: null,
      rules: null,
      env: {},
      mcpServers: [],
      plugins: [],
      marketplaces: [],
      skills: [],
      askUserTimeout: null,
    },
    createdAt: "2026-12-09T10:00:00.000Z",
    deleted: false,
    summary: {
      running: false,
      lastTurn: null,
      queued: 0,
      pendingQuestions: [],
      background: [],
      turns: 0,
      turnsDurationMs: 0,
      lastActivityAt: "2026-12-09T11:00:00.000Z",
    },
    ...overrides,
  };
}

const iso = (value: DateTime.Utc | null | undefined) =>
  value == null ? null : DateTime.formatIso(value);

describe("paddockBackgroundWork", () => {
  const withBackground = (background: Session["summary"]["background"]) =>
    session({
      summary: { ...session().summary, background },
    });

  it("counts the running child threads the main thread spawned and preserves task kinds", () => {
    const work = withBackground([
      { kind: "subagent", direct: true, running: 1, total: 4 },
      { kind: "workflow", direct: true, running: 1, total: 1 },
      { kind: "workflow_agent", direct: false, running: 1, total: 1 },
      { kind: "shell", direct: true, running: 1, total: 2 },
      { kind: "monitor", direct: true, running: 1, total: 1 },
      { kind: "other", direct: true, running: 1, total: 1 },
    ]);
    expect(paddockBackgroundWork(work)).toEqual([
      { taskId: "ses_1:subagent:0", kind: "subagent" },
      { taskId: "ses_1:workflow:0", kind: "subagent" },
      { taskId: "ses_1:shell:0", kind: "command" },
      { taskId: "ses_1:monitor:0", kind: "monitor" },
      { taskId: "ses_1:other:0", kind: "background_task" },
    ]);
    // Nobody can tell what still runs while the sandbox is not there.
    const unknown = withBackground([{ kind: "subagent", direct: true, running: null, total: 2 }]);
    expect(paddockBackgroundWork(unknown)).toEqual([]);
  });

  it("holds an idle thread while subagents run, as Waiting with their count", () => {
    const shell = paddockThreadShell(
      withBackground([{ kind: "subagent", direct: true, running: 2, total: 2 }]),
    );
    expect(shell.status).toBe("idle");
    expect(shell.pendingBackgroundTasks?.filter((task) => task.kind === "subagent")).toHaveLength(
      2,
    );
    expect(backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])).toBe(true);
  });

  it("keeps Queue and the archive guard active until the main turn ends, even with a direct child", () => {
    const work = withBackground([
      { kind: "subagent", direct: true, running: 1, total: 1 },
      { kind: "shell", direct: true, running: 2, total: 2 },
    ]);
    const show = () =>
      presentThreadShell(EnvironmentId.make(work.agentId), paddockThreadShell(work));
    const at = { occurredAt: work.createdAt, recordedAt: null };
    const turn = { id: "trn_1", reason: null, startedAt: at };
    work.summary.running = true;
    expect(show().runtime?.status).toBe("running");
    work.summary.lastTurn = { ...turn, state: "running", endedAt: null };
    const busy = show();
    expect(busy.pendingBackgroundTasks).toHaveLength(3);
    const dispatch = {
      defaultBehavior: "queue",
      running: threadRuntimeIsActive(busy.runtime),
      queued: 0,
    } as const;
    expect(resolveFollowUpDispatch({ ...dispatch, invert: false })).toBe("queue");
    expect(resolveFollowUpDispatch({ ...dispatch, invert: true })).toBe("steer");
    expect(threadRuntimeCanArchive(busy.runtime)).toBe(false);
    expect(busy.runtime).toMatchObject({ status: "running", activeRunId: "trn_1" });

    work.summary.running = false;
    work.summary.lastTurn = { ...turn, state: "completed", endedAt: at };
    const waiting = show();
    expect(waiting.runtime).toMatchObject({ status: "idle", activeRunId: null });
    expect(waiting.pendingBackgroundTasks).toEqual(busy.pendingBackgroundTasks);
  });

  it("does not hold a thread for background commands alone", () => {
    const shell = paddockThreadShell(
      withBackground([{ kind: "shell", direct: true, running: 3, total: 3 }]),
    );
    expect(shell.pendingBackgroundTasks).toHaveLength(3);
    expect(backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])).toBe(false);
  });
});

describe("paddockThreadShell", () => {
  it("reads the shared thread attributes from metadata", () => {
    const shell = paddockThreadShell(
      session({
        metadata: { title: "Fix the build", tags: JSON.stringify(["infra", "ci"]) },
      }),
    );
    expect(shell.title).toBe("Fix the build");
    expect(shell.tags).toEqual(["infra", "ci"]);
    expect(shell.archivedAt).toBeNull();
    expect(paddockThreadShell(session({ metadata: { title: "New thread" } })).title).toBe(
      "New thread",
    );
  });

  it("uses only shared activity from metadata, never a shared author timestamp", () => {
    const shell = paddockThreadShell(
      session({
        metadata: {
          latestUserMessageAt: "2026-12-09T10:00:00.000Z",
          latestUserAuthoredMessageAt: "2026-12-09T09:00:00.000Z",
        },
        summary: { ...session().summary, lastActivityAt: "2026-12-09T12:00:00.000Z" },
      }),
    );
    expect(iso(shell.latestUserMessageAt)).toBe("2026-12-09T10:00:00.000Z");
    expect(shell.latestUserAuthoredMessageAt).toBeNull();
    expect(iso(shell.updatedAt)).toBe("2026-12-09T12:00:00.000Z");
    const unset = paddockThreadShell(session());
    expect(unset.latestUserMessageAt).toBeNull();
    expect(unset.latestUserAuthoredMessageAt).toBeNull();
  });

  it("leaves unset or unreadable attributes empty", () => {
    const shell = paddockThreadShell(
      session({ metadata: { tags: "not json", title: 3 } }),
      undefined,
      undefined,
      undefined,
      [],
      { sessionId: "ses_1", lastVisitedAt: null, markedUnread: false, pinnedAt: "not a time" },
    );
    expect(shell.title).toBe("New session");
    const german = ((message, values) => `de: ${mFallback(message, values)}`) as M;
    expect(paddockThreadShell(session(), undefined, null, german).title).toBe("de: New session");
    expect(shell.pinnedAt).toBeNull();
    expect(shell.settledOverride).toBeNull();
    expect(shell.tags).toEqual([]);
  });

  it("names the sessions Paddock starts itself, until they have a title", () => {
    const title = (externalId: string, metadata = {}) =>
      paddockThreadShell(session({ externalId, metadata })).title;
    expect(title("template")).toBe("Template updates");
    expect(title("inbox-github")).toBe("Inbox: github");
    expect(title("inbox-github", { title: "Reviews" })).toBe("Reviews");
    expect(title("msg_01m9dhde9eeyr9fb6es37pwsyh")).toBe("New session");
  });

  it("takes status badges from the session summary", () => {
    expect(paddockThreadShell(session()).status).toBe("idle");
    const turn = {
      id: "trn_1",
      reason: null,
      startedAt: { occurredAt: "2026-12-09T10:00:00.000Z", recordedAt: null },
      endedAt: null,
    };
    const running = paddockThreadShell(
      session({
        summary: {
          ...session().summary,
          running: true,
          lastTurn: { ...turn, state: "running" },
        },
      }),
    );
    expect(running.status).toBe("running");
    expect(running.activeRunId).toBe("trn_1");
    expect(iso(running.activityRunStartedAt)).toBe("2026-12-09T10:00:00.000Z");
    const failed = paddockThreadShell(
      session({
        summary: {
          ...session().summary,
          lastTurn: { ...turn, state: "failed", reason: "harness_failed" },
        },
      }),
    );
    expect(failed.status).toBe("failed");
    expect(failed.lastError).toBe("Agent failed");
    expect(failed.lastErrorCode).toBe("harness_failed");
    expect(failed.activityRunStartedAt).toBeNull();
    const asking = paddockThreadShell(
      session({
        summary: {
          ...session().summary,
          pendingQuestions: [{ id: "evt_1", threadId: "thr_1", turnId: "trn_1", questions: [] }],
        },
      }),
    );
    expect(asking.pendingRuntimeRequest).toMatchObject({ id: "evt_1", kind: "user_input" });
  });
});

describe("paddockThreadShell linked pull requests and branch", () => {
  const url = "https://github.com/acme/widgets/pull/42";
  const linkedAt = "2026-12-10T09:00:00.000Z";
  const link = (linkUrl: string, at = linkedAt, source: "manual" | "created" = "manual") => ({
    [keyOf(linkUrl)]: { url: linkUrl, source, linkedAt: at },
  });
  const status: PaddockPullRequestStatus = {
    sessionId: "ses_1",
    key: keyOf(url),
    url,
    title: "Add the thing",
    state: "merged",
    draft: false,
    headBranch: "feature/thing",
    baseBranch: "main",
    checks: "passing",
    review: "changes_requested",
    mergeable: "unknown",
    updatedAt: "2026-12-10T10:00:00.000Z",
    closedAt: "2026-12-10T11:00:00.000Z",
    syncedAt: "2026-12-10T12:00:00.000Z",
  };

  it("links the pull request in its metadata key, with the tracked state of that same pull request", () => {
    const linked = session({
      cwd: "widgets",
      metadata: { ...link(url), branch: "feature/thing" },
    });
    const shell = paddockThreadShell(linked, undefined, null, undefined, [status]);
    expect(shell.branch).toBe("feature/thing");
    expect(shell.linkedPullRequest).toEqual({
      projectId: "/home/user/workspace/widgets",
      repository: "acme/widgets",
      number: 42,
      url,
    });
    expect(shell.pullRequests).toEqual([
      {
        host: "github.com",
        repository: "acme/widgets",
        number: 42,
        url,
        source: "manual",
        linkedAt,
        snapshot: {
          state: "merged",
          title: "Add the thing",
          headBranch: "feature/thing",
          baseBranch: "main",
          isDraft: false,
          updatedAt: status.updatedAt,
          syncedAt: status.syncedAt,
          closedAt: null,
          mergedAt: status.closedAt,
          reviewDecision: "changes-requested",
          checksState: "passing",
          mergeability: "unknown",
        },
        stack: null,
      },
    ]);
  });

  it("keeps the link without a snapshot when the tracker read another pull request or none", () => {
    const linked = session({ metadata: link(url) });
    const other = {
      ...status,
      key: keyOf("https://github.com/acme/widgets/pull/7"),
      url: "https://github.com/acme/widgets/pull/7",
    };
    expect(paddockThreadShell(linked, undefined, null, undefined, [other]).pullRequests).toEqual([
      expect.objectContaining({ number: 42, snapshot: null }),
    ]);
    expect(paddockThreadShell(linked).pullRequests).toEqual([
      expect.objectContaining({ number: 42, snapshot: null }),
    ]);
  });

  it("shows the tracked state of a link pasted as the PR's files tab, published under that link", () => {
    const files = `${url}/files`;
    const linked = session({ metadata: link(files) });
    const shell = paddockThreadShell(linked, undefined, null, undefined, [
      { ...status, url: files },
    ]);
    expect(shell.linkedPullRequest).toEqual(
      expect.objectContaining({ repository: "acme/widgets", number: 42, url: files }),
    );
    expect(shell.pullRequests).toEqual([
      expect.objectContaining({
        number: 42,
        url: files,
        snapshot: expect.objectContaining({
          state: "merged",
          title: "Add the thing",
          checksState: "passing",
        }),
      }),
    ]);
  });

  it("links nothing without a readable URL and its link time, and has no branch until one is set", () => {
    const key = keyOf(url);
    for (const metadata of [
      {},
      { [key]: { url: "not a url", source: "manual", linkedAt } },
      { [key]: { url, source: "manual" } },
      { [key]: { url, source: "manual", linkedAt: "soon" } },
      { [key]: { url, source: "agent", linkedAt } },
      { [key]: url },
    ]) {
      const shell = paddockThreadShell(session({ metadata }));
      expect(shell.linkedPullRequest).toBeNull();
      expect(shell.pullRequests).toEqual([]);
      expect(shell.branch).toBeNull();
    }
  });

  it("carries each session's tracked state into the snapshot", () => {
    const sessions = [
      session({ id: "ses_1", metadata: link(url) }),
      session({ id: "ses_2", metadata: link(url) }),
    ];
    const { threads } = paddockShellSnapshot(
      sessions,
      undefined,
      undefined,
      undefined,
      undefined,
      new Map([["ses_1", [status]]]),
    );
    expect(threads.map((thread) => thread.pullRequests?.[0]?.snapshot?.state ?? null)).toEqual([
      "merged",
      null,
    ]);
  });

  it("lists every linked pull request in link order, the open one current, each with its own state", () => {
    const second = "https://github.com/acme/widgets/pull/43";
    const linked = session({
      metadata: { ...link(second, "2026-12-11T09:00:00.000Z", "created"), ...link(url) },
    });
    const shell = paddockThreadShell(linked, undefined, null, undefined, [
      { ...status, key: keyOf(second), url: second, state: "open", title: "The follow-up" },
      status,
    ]);
    expect(
      shell.pullRequests?.map((entry) => [
        entry.number,
        entry.source,
        entry.snapshot?.state,
        entry.snapshot?.title,
      ]),
    ).toEqual([
      [42, "manual", "merged", "Add the thing"],
      [43, "created", "open", "The follow-up"],
    ]);
    expect(shell.linkedPullRequest).toEqual(expect.objectContaining({ number: 43, url: second }));
  });

  it("keeps the open pull request current wherever it is in link order", () => {
    const second = "https://github.com/acme/widgets/pull/43";
    const shell = paddockThreadShell(
      session({ metadata: { ...link(url), ...link(second, "2026-12-11T09:00:00.000Z") } }),
      undefined,
      null,
      undefined,
      [
        { ...status, state: "open" },
        { ...status, key: keyOf(second), url: second },
      ],
    );
    expect(shell.pullRequests?.map((entry) => entry.number)).toEqual([42, 43]);
    expect(shell.linkedPullRequest).toEqual(expect.objectContaining({ number: 42 }));
  });

  it("leaves out a link stored under a key that is not its pull request's", () => {
    const stray = { [keyOf("https://github.com/acme/widgets/pull/7")]: link(url)[keyOf(url)] };
    expect(paddockThreadShell(session({ metadata: stray })).pullRequests).toEqual([]);
  });

  it("keys a pull request by its thread identity, the same as the API keys the agent's", () => {
    const github = keyOf("https://github.com/acme/widgets/pull/42");
    for (const same of [
      "https://github.com/Acme/Widgets/pull/42/files",
      "https://github.com:443/acme/widgets/pull/42",
      "https://user@github.com/acme/widgets/pull/42#discussion_r1",
    ]) {
      expect(keyOf(same), same).toBe(github);
    }
    for (const gh of [
      "https://github.com/Acme/Widgets/pull/42",
      "https://github.com/acme/widgets/pull/42/files",
      "https://www.github.com/acme/widgets/pull/42",
    ]) {
      expect(pullRequestMetadataKey(githubPullRequestKey(gh)!), gh).toBe(keyOf(gh));
    }
    expect(keyOf("https://acme.visualstudio.com/web/_git/app/pullrequest/7")).toBe(
      keyOf("https://dev.azure.com/acme/web/_git/app/pullrequest/7"),
    );
    expect(keyOf("https://gitlab.com/acme/app/-/merge_requests/7/diffs")).toBe(
      keyOf("https://gitlab.com/acme/app/-/merge_requests/7"),
    );
    const distinct = [
      github,
      keyOf("https://github.com/acme/widgets/pull/43"),
      keyOf("https://github.com/acme/other/pull/42"),
      keyOf("https://gitlab.com/acme/widgets/-/merge_requests/42"),
      keyOf("https://ghe.acme.dev/acme/widgets/pull/42"),
    ];
    expect(new Set(distinct).size).toBe(distinct.length);
  });

  it("writes, replaces and clears each link under its pull request's own key, and the branch", () => {
    const key = keyOf(url);
    const next = "https://github.com/acme/widgets/pull/43";
    expect(sessionMetadataPatch.linkPullRequest(`${url}/files`, "created", linkedAt)).toEqual({
      [key]: { url: `${url}/files`, source: "created", linkedAt },
    });
    expect(sessionMetadataPatch.linkPullRequest("not a url", "manual", linkedAt)).toBeNull();
    expect(sessionMetadataPatch.replacePullRequest(key, next, linkedAt)).toEqual({
      [key]: null,
      [keyOf(next)]: { url: next, source: "manual", linkedAt },
    });
    expect(sessionMetadataPatch.unlinkPullRequest(key)).toEqual({ [key]: null });
    expect(sessionMetadataPatch.branch("main")).toEqual({ branch: "main" });
    expect(sessionMetadataPatch.branch(null)).toEqual({ branch: null });
  });
});

describe("worktree threads", () => {
  it("starts a session in its folder, or in a worktree made from it, with the creation metadata", () => {
    expect(
      newSessionCheckout({ folder: "/home/user/workspace/app", worktreePath: null, branch: null }),
    ).toEqual({
      cwd: "app",
      metadata: {},
    });
    expect(
      newSessionCheckout({
        folder: "/home/user/workspace/app",
        worktreePath: "/home/user/workspace/.worktrees/app/t3-1234abcd-0011",
        branch: "t3/1234abcd",
        pullRequest: {
          url: "https://github.com/acme/app/pull/7",
          linkedAt: "2026-12-15T09:00:00Z",
        },
      }),
    ).toEqual({
      cwd: ".worktrees/app/t3-1234abcd-0011",
      metadata: {
        branch: "t3/1234abcd",
        worktreeOf: "/home/user/workspace/app",
        [keyOf("https://github.com/acme/app/pull/7")]: {
          url: "https://github.com/acme/app/pull/7",
          source: "manual",
          linkedAt: "2026-12-15T09:00:00Z",
        },
      },
    });
    expect(
      newSessionCheckout({
        folder: "/home/user/workspace/app",
        worktreePath: "/home/user/workspace/app",
        branch: "main",
      }),
    ).toEqual({ cwd: "app", metadata: { branch: "main" } });
  });

  it("keeps a worktree thread in its repository's project, with the worktree as its path", () => {
    const shell = paddockThreadShell(
      session({
        cwd: ".worktrees/app/t3-1234abcd-0011",
        metadata: { worktreeOf: "/home/user/workspace/app", branch: "t3/1234abcd" },
      }),
    );
    expect(shell.projectId).toBe("/home/user/workspace/app");
    expect(shell.worktreePath).toBe("/home/user/workspace/.worktrees/app/t3-1234abcd-0011");
    expect(shell.branch).toBe("t3/1234abcd");
    expect(paddockThreadShell(session({ cwd: "app" })).worktreePath).toBeNull();
  });
});

describe("worktree sessions", () => {
  const worktree = ".worktrees/app/t3-1234abcd-0011";
  const inWorktree = (id: string, overrides: Partial<Session> = {}) =>
    session({
      id,
      cwd: worktree,
      metadata: { worktreeOf: "/home/user/workspace/app" },
      ...overrides,
    });

  it("belong to the folder their worktree was made from", () => {
    expect(paddockSessionFolder(inWorktree("ses_1"))).toBe("/home/user/workspace/app");
    expect(paddockSessionFolder(session({ cwd: "app" }))).toBe("/home/user/workspace/app");
  });

  it("leave their worktree unused only when no other session runs there, archived ones included", () => {
    const path = "/home/user/workspace/.worktrees/app/t3-1234abcd-0011";
    expect(paddockOrphanedWorktree([inWorktree("ses_1")], "ses_1")).toBe(path);
    expect(
      paddockOrphanedWorktree(
        [
          inWorktree("ses_1"),
          inWorktree("ses_2", { metadata: { archived: "2026-12-10T00:00:00Z" } }),
        ],
        "ses_1",
      ),
    ).toBeNull();
    expect(
      paddockOrphanedWorktree(
        [inWorktree("ses_1"), inWorktree("ses_2", { deleted: true })],
        "ses_1",
      ),
    ).toBe(path);
    expect(paddockOrphanedWorktree([session({ id: "ses_1", cwd: "app" })], "ses_1")).toBeNull();
  });
});

describe("paddockThreadShell last turn", () => {
  const ended = (lastTurn: Partial<NonNullable<Session["summary"]["lastTurn"]>>) =>
    paddockThreadShell(
      session({
        summary: {
          ...session().summary,
          lastTurn: {
            id: "trn_1",
            state: "completed",
            reason: null,
            startedAt: { occurredAt: "2026-12-09T10:00:00.000Z", recordedAt: null },
            endedAt: { occurredAt: "2026-12-09T10:05:00.000Z", recordedAt: null },
            ...lastTurn,
          } as NonNullable<Session["summary"]["lastTurn"]>,
        },
      }),
    );

  it("tells a rate limit apart from a failure, with a readable line and the reason code", () => {
    const limited = ended({ state: "failed", reason: "rate_limited" });
    expect(limited.status).toBe("failed");
    expect(limited.lastErrorClass).toBe("usage_limit");
    expect(limited.lastError).toBe("Usage limit reached");
    expect(limited.lastErrorCode).toBe("rate_limited");
    const auth = ended({ state: "failed", reason: "auth_failed" });
    expect(auth.lastErrorClass).toBe("permission_error");
    expect(auth.lastError).not.toContain("auth_failed");
    // A reason a later Paddock adds reads as a plain failure.
    expect(ended({ state: "failed", reason: "something_new" as never }).lastError).toBe(
      "Turn failed",
    );
  });

  it("shows a stopped turn as stopped, with no error", () => {
    for (const stopped of [
      ended({ state: "stopped" }),
      ended({ state: "killed", reason: "stopped" }),
      ended({ state: "killed", reason: "superseded" }),
    ]) {
      expect(stopped.status).toBe("interrupted");
      expect(stopped.latestRunStopRequested).toBe(true);
      expect(stopped.lastError).toBeNull();
      expect(iso(stopped.latestRunStartedAt)).toBe("2026-12-09T10:00:00.000Z");
      expect(iso(stopped.latestRunCompletedAt)).toBe("2026-12-09T10:05:00.000Z");
    }
  });

  it("shows a turn the sandbox cut off as interrupted by it, not stopped by the user", () => {
    const killed = ended({ state: "killed", reason: "daemon_crash" });
    expect(killed.status).toBe("failed");
    expect(killed.latestRunStopRequested).toBe(false);
    expect(killed.lastErrorClass).toBe("transport_error");
    expect(killed.lastErrorCode).toBe("daemon_crash");
  });

  it("shows a turn Paddock continues after an interruption as idle, with no error and no run to end", () => {
    for (const reason of [
      "daemon_restart",
      "daemon_crash",
      "daemon_update",
      "daemon_hung",
      "cold_boot",
    ] as const) {
      const continued = ended({ state: "interrupted", reason });
      expect(continued.status).toBe("idle");
      expect(continued.latestRunId).toBeNull();
      expect(continued.latestRunStopRequested).toBe(false);
      expect(continued.lastError).toBeNull();
      expect(continued.lastErrorCode).toBeNull();
      const shown = presentThreadShell(EnvironmentId.make("agt_1"), continued);
      expect(shown.latestRun).toBeNull();
      expect(shown.runtime).toBeNull();
    }
  });

  it("fails a turn cut off by a lost sandbox, which Paddock does not continue", () => {
    const lost = ended({ state: "interrupted", reason: "sandbox_lost" });
    expect(lost.status).toBe("failed");
    expect(lost.latestRunStopRequested).toBe(false);
    expect(lost.lastError).toBe("Turn interrupted");
    expect(lost.lastErrorClass).toBe("transport_error");
    expect(lost.lastErrorCode).toBe("sandbox_lost");
  });

  it("reports no error while the turn is still open, an unknown one included", () => {
    const open = paddockThreadShell(
      session({
        summary: {
          ...session().summary,
          running: true,
          lastTurn: {
            id: "trn_1",
            state: "unknown",
            reason: "sandbox_asleep",
            startedAt: { occurredAt: "2026-12-09T10:00:00.000Z", recordedAt: null },
            endedAt: null,
          },
        },
      }),
    );
    expect(open.status).toBe("running");
    expect(open.lastError).toBeNull();
    expect(open.lastErrorClass).toBeNull();
  });

  it("reports no error and no stop for a completed turn", () => {
    const completed = ended({});
    expect(completed.status).toBe("completed");
    expect(completed.lastError).toBeNull();
    expect(completed.lastErrorClass).toBeNull();
    expect(completed.latestRunStopRequested).toBe(false);
  });
});

describe("paddockThreadShell model", () => {
  const withModel = (model: string | null) => session({ config: { ...session().config, model } });

  it("marks a session with no model set as the default, not as its harness", () => {
    const shell = paddockThreadShell(withModel(null));
    expect(paddockModelIsDefault(shell.modelSelection)).toBe(true);
    expect(
      paddockModelIsDefault(paddockThreadShell(withModel("claude-opus-5-5")).modelSelection),
    ).toBe(false);
  });

  it("never presents a requested effort as a harness fact, including on reopen", () => {
    const requested = session({
      config: { ...session().config, model: "gpt-6.3-astra", effort: "max" },
    });
    for (const live of [null, { model: "gpt-6.3-astra", effort: null }]) {
      expect(paddockThreadShell(requested, undefined, live).modelSelection.options).toBeUndefined();
    }
    const previous = { model: "claude-opus-5-5", effort: "low" } as const;
    expect(paddockThreadShell(requested, undefined, previous).modelSelection).toMatchObject({
      model: previous.model,
      options: [{ id: "effort", value: "low" }],
    });
  });

  it("takes the model the harness reports over the session's own", () => {
    expect(
      paddockThreadShell(withModel("claude-sonnet-5-5"), undefined, { model: "claude-opus-5-5" })
        .modelSelection.model,
    ).toBe("claude-opus-5-5");
    expect(
      paddockThreadShell(withModel("claude-sonnet-5-5"), undefined, { model: null }).modelSelection
        .model,
    ).toBe("claude-sonnet-5-5");
  });
});

describe("settled", () => {
  const turn = (startedAt: string) => ({
    id: "trn_1",
    state: "completed" as const,
    reason: null,
    startedAt: { occurredAt: startedAt, recordedAt: null },
    endedAt: { occurredAt: startedAt, recordedAt: null },
  });

  it("stays settled until a turn starts after the settle, whoever started it", () => {
    const settled = new Map([
      [
        "ses_1",
        {
          sessionId: "ses_1",
          lastVisitedAt: null,
          markedUnread: false,
          settledAt: "2026-12-09T12:00:00.000Z",
        },
      ],
    ]);
    const shell = (summary: Partial<Session["summary"]>) =>
      paddockShellSnapshot([session({ summary: { ...session().summary, ...summary } })], settled)
        .threads[0];
    expect(shell({ lastTurn: turn("2026-12-09T11:00:00.000Z") })?.settledOverride).toBe("settled");
    expect(shell({ lastTurn: turn("2026-12-09T13:00:00.000Z") })?.settledOverride).toBeNull();
    expect(shell({ running: true })?.settledOverride).toBeNull();
  });

  it("settling clears a snooze", () => {
    expect(sessionListPatch.settle()).toEqual({ settled: true, snoozedUntil: null });
  });
});

describe("paddockShellSnapshot", () => {
  it("lists live threads apart from archived ones and drops deleted sessions", () => {
    const snapshot = paddockShellSnapshot([
      session({ id: "ses_live" }),
      session({ id: "ses_archived", metadata: { archived: "true" } }),
      session({ id: "ses_deleted", deleted: true }),
    ]);
    expect(snapshot.threads.map((thread) => thread.id)).toEqual(["ses_live"]);
    expect(snapshot.archivedThreads.map((thread) => thread.id)).toEqual(["ses_archived"]);
    expect(snapshot.projects).toEqual([]);
    expect(
      paddockArchivedShellSnapshot([session({ metadata: { archived: "true" } })]).threads,
    ).toHaveLength(1);
  });

  it("leaves out the sessions the 0.1 server opened to generate text", () => {
    const snapshot = paddockShellSnapshot([
      session({ id: "ses_thread" }),
      session({ id: "ses_text", metadata: { purpose: "text-generation" } }),
      session({
        id: "ses_text_archived",
        metadata: { purpose: "text-generation", archived: "true" },
      }),
    ]);
    expect(snapshot.threads.map((thread) => thread.id)).toEqual(["ses_thread"]);
    expect(snapshot.archivedThreads).toEqual([]);
  });
});

describe("paddockShellSnapshot live models", () => {
  it("names the model an opened session's harness reported, else the session's or the default", () => {
    const sessions = [session({ id: "ses_1" }), session({ id: "ses_2" })];
    const [opened, other] = paddockShellSnapshot(
      sessions,
      undefined,
      undefined,
      undefined,
      new Map([["ses_1", "claude-opus-5-5"]]),
    ).threads;
    expect(opened?.modelSelection.model).toBe("claude-opus-5-5");
    expect(paddockModelIsDefault(opened!.modelSelection)).toBe(false);
    expect(paddockModelIsDefault(other!.modelSelection)).toBe(true);
  });
});

describe("paddockShellSnapshot visits", () => {
  it("carries the user visit watermark as lastVisitedAt when given", () => {
    const sessions = [session({ id: "ses_1" }), session({ id: "ses_2" })];
    const personal = {
      sessionId: "ses_1",
      lastVisitedAt: "2026-12-09T11:30:00.000Z",
      markedUnread: false,
      latestUserAuthoredMessageAt: "2026-12-09T09:00:00.000Z",
    };
    const snapshot = paddockShellSnapshot(sessions, new Map([[personal.sessionId, personal]]));
    expect(snapshot.threads.map((thread) => iso(thread.latestUserAuthoredMessageAt))).toEqual([
      personal.latestUserAuthoredMessageAt,
      null,
    ]);
    expect(snapshot.threads.map((thread) => [thread.id, iso(thread.lastVisitedAt)])).toEqual([
      ["ses_1", "2026-12-09T11:30:00.000Z"],
      ["ses_2", null],
    ]);
    expect(paddockShellSnapshot(sessions).threads[0]?.lastVisitedAt).toBeUndefined();
  });

  it("places one session in each viewer's own list, never by list keys left in its metadata", () => {
    const shared = session({
      metadata: {
        title: "Shared work",
        pinned: "2026-12-09T09:00:00.000Z",
        pinOrder: "a",
        activeOrder: "b",
        settled: "2026-12-09T09:30:00.000Z",
        snoozedUntil: "2999-01-01T00:00:00.000Z",
        autoSettleDisabled: "2026-12-09T09:00:00.000Z",
      },
    });
    const alice = {
      sessionId: "ses_1",
      lastVisitedAt: "2026-12-09T11:30:00.000Z",
      markedUnread: false,
      pinnedAt: "2026-12-09T11:10:00.000Z",
      pinOrder: "m",
      activeOrder: "c",
      settledAt: "2026-12-09T11:20:00.000Z",
      snoozedUntil: "2026-12-10T08:00:00.000Z",
      autoSettleDisabledAt: "2026-12-09T11:30:00.000Z",
    };
    const placement = (readStates: ReadonlyMap<string, typeof alice>) => {
      const [shell] = paddockShellSnapshot([shared], readStates).threads;
      return {
        title: shell?.title,
        pinnedAt: iso(shell?.pinnedAt),
        pinOrderKey: shell?.pinOrderKey,
        activeOrderKey: shell?.activeOrderKey,
        settledOverride: shell?.settledOverride,
        settledAt: iso(shell?.settledAt),
        snoozedUntil: iso(shell?.snoozedUntil),
        autoSettleDisabledAt: iso(shell?.autoSettleDisabledAt),
      };
    };
    expect(placement(new Map([["ses_1", alice]]))).toEqual({
      title: "Shared work",
      pinnedAt: alice.pinnedAt,
      pinOrderKey: "m",
      activeOrderKey: "c",
      settledOverride: "settled",
      settledAt: alice.settledAt,
      snoozedUntil: alice.snoozedUntil,
      autoSettleDisabledAt: alice.autoSettleDisabledAt,
    });
    expect(placement(new Map())).toEqual({
      title: "Shared work",
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      autoSettleDisabledAt: null,
    });
  });
});

describe("sessionListPatch", () => {
  it("pins at the given order and clears settle and snooze", () => {
    expect(sessionListPatch.pin("n")).toEqual({
      pinned: true,
      pinOrder: "n",
      settled: false,
      snoozedUntil: null,
      unsettled: true,
    });
  });

  it.each([
    ["unpin", { pinned: false, pinOrder: null }],
    ["unsnooze", { snoozedUntil: null }],
    ["unarchive", {}],
    ["unsettle", { settled: false }],
  ] as const)(
    "%s records when the user brought the thread back, so auto-settle leaves it until it runs",
    (action, cleared) => {
      expect(sessionListPatch[action]()).toEqual({ ...cleared, unsettled: true });
    },
  );

  it("turns the user's auto-settle off and on again", () => {
    expect(sessionListPatch.setAutoSettle(false)).toEqual({ autoSettle: false });
    expect(sessionListPatch.setAutoSettle(true)).toEqual({ autoSettle: true });
  });
});

describe("sessionMetadataPatch", () => {
  it("unarchives for everyone, leaving each member's own list alone", () => {
    expect(sessionMetadataPatch.unarchive()).toEqual({ archived: null });
  });

  it('archives with the time of archiving; the legacy "true" falls back to the last activity', () => {
    const at = "2026-12-13T08:00:00.000Z";
    const archived = paddockThreadShell(session({ metadata: sessionMetadataPatch.archive(at) }));
    expect(archived.archivedAt === null ? null : DateTime.formatIso(archived.archivedAt)).toBe(at);
    const legacy = session({ metadata: { archived: "true" } });
    const shell = paddockThreadShell(legacy);
    expect(shell.archivedAt === null ? null : DateTime.formatIso(shell.archivedAt)).toBe(
      DateTime.formatIso(DateTime.makeUnsafe(legacy.summary.lastActivityAt)),
    );
    expect(paddockThreadShell(session({ metadata: { archived: "no" } })).archivedAt).toBeNull();
    expect(paddockThreadShell(session({ metadata: { archived: "2026" } })).archivedAt).toBeNull();
  });
});

describe("clearedSessionRequest", () => {
  const message = { messageId: "msg_1", text: "start over" };
  const emptyLayer: LayerConfig = {
    model: null,
    smallModel: null,
    effort: null,
    speed: null,
    permissionMode: null,
    rules: null,
    env: {},
    mcpServers: [],
    plugins: [],
    marketplaces: [],
    skills: [],
    askUserTimeout: null,
  };
  const cleared = session({
    id: "ses_old",
    agentId: "agt_1",
    harness: "codex",
    cwd: "/home/user/workspace/app",
    metadata: { title: "Old work", pinned: "2026-12-09T12:00:00.000Z" },
    config: {
      ...session().config,
      model: "gpt-5",
      smallModel: "gpt-5-mini",
      effort: "high",
      speed: "fast",
      permissionMode: "auto",
      askUserTimeout: 120,
      env: { TOKEN: "agent-layer" },
    },
  });
  const sessionLayer: LayerConfig = {
    ...emptyLayer,
    model: "gpt-5",
    permissionMode: "auto",
    rules: { allow: ["Bash(git *)"], deny: [] },
    env: { DEBUG: "1" },
    mcpServers: [
      {
        name: "docs",
        kind: "http",
        command: "",
        args: null,
        env: null,
        url: "https://docs.example/mcp",
        headers: null,
        enabled: true,
      },
      { name: "github", enabled: false },
    ],
    plugins: [{ name: "review", source: null, enabled: true }],
    skills: [{ name: "deploy", enabled: false }],
    marketplaces: [{ name: "team", source: "https://git.example/team.git" }],
  };

  it("starts on the session's own config layer only, with the picks on top, naming it as clearedFrom", () => {
    expect(clearedSessionRequest(cleared, sessionLayer, message, { effort: "low" })).toEqual({
      externalId: "msg_1",
      harness: "codex",
      cwd: "app",
      config: {
        model: "gpt-5",
        permissionMode: "auto",
        effort: "low",
        rules: { allow: ["Bash(git *)"], deny: [] },
        env: { DEBUG: "1" },
        mcpServers: {
          docs: { kind: "http", url: "https://docs.example/mcp", headers: null, enabled: true },
          github: { enabled: false },
        },
        plugins: { review: { source: null, enabled: true } },
        skills: { deploy: { enabled: false } },
        marketplaces: { team: { source: "https://git.example/team.git" } },
      },
      metadata: { clearedFrom: "ses_old" },
      message,
    });
  });

  it("leaves out a workspace-root cwd and everything the session's own layer does not set", () => {
    expect(
      clearedSessionRequest(session({ cwd: "/home/user/workspace" }), emptyLayer, message),
    ).toEqual({
      externalId: "msg_1",
      harness: "claude-code",
      config: {},
      metadata: { clearedFrom: "ses_1" },
      message,
    });
    expect(clearedSessionRequest(session(), null, message)).not.toHaveProperty("cwd");
  });

  it("keeps a worktree session's checkout: its branch and the folder its worktree was made from", () => {
    const worktree = session({
      id: "ses_old",
      cwd: "/home/user/workspace/.worktrees/app/t3-1234abcd-0011",
      metadata: {
        title: "Old work",
        branch: "t3/1234abcd",
        worktreeOf: "/home/user/workspace/app",
        [keyOf("https://github.com/acme/app/pull/7")]: {
          url: "https://github.com/acme/app/pull/7",
          source: "manual",
          linkedAt: "2026-12-15T09:00:00Z",
        },
      },
    });
    expect(clearedSessionRequest(worktree, null, message)).toMatchObject({
      cwd: ".worktrees/app/t3-1234abcd-0011",
      metadata: {
        clearedFrom: "ses_old",
        branch: "t3/1234abcd",
        worktreeOf: "/home/user/workspace/app",
      },
    });
  });

  it("reads the session's own layer once, and replays the built create on each later call", async () => {
    const layers = {
      template: null,
      agent: { ...emptyLayer, speed: "fast" as const, askUserTimeout: 120 },
      session: { ...emptyLayer, model: "gpt-5" },
      merged: cleared.config,
    };
    const get = vi
      .fn<() => Promise<typeof layers>>()
      .mockRejectedValueOnce(new PaddockConnectionError("dropped"))
      .mockResolvedValue(layers);
    const create = vi
      .fn<(request: unknown) => Promise<unknown>>()
      .mockRejectedValueOnce(new PaddockConnectionError("dropped"))
      .mockResolvedValue({ session: { id: "ses_new" }, created: true, messageId: "msg_1" });
    const client = {
      session: (id: string) => (id === "ses_old" ? { config: { get } } : null),
      agent: (id: string) => (id === "agt_1" ? { sessions: { create } } : null),
    } as unknown as PaddockClient;
    const send = clearedSessionCreate(client, cleared, message);
    await expect(send()).rejects.toBeInstanceOf(PaddockConnectionError);
    expect(create).not.toHaveBeenCalled();
    await expect(send()).rejects.toBeInstanceOf(PaddockConnectionError);
    await send();
    expect(get).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]![0]).toBe(create.mock.calls[0]![0]);
    expect(create.mock.calls[0]![0]).toMatchObject({
      externalId: "msg_1",
      config: { model: "gpt-5" },
    });
  });
});

describe("paddockSendRefused", () => {
  it("is true only when Paddock certainly refused the send", () => {
    const error = (status: number, code: string, reason: string | null = null) =>
      new PaddockError({ status, code, message: code, reason });
    expect(paddockSendRefused(error(400, "invalid_request"))).toBe(true);
    expect(paddockSendRefused(error(404, "not_found"))).toBe(true);
    expect(paddockSendRefused(error(409, "conflict", "request_in_progress"))).toBe(false);
    expect(paddockSendRefused(error(503, "unavailable"))).toBe(false);
    expect(paddockSendRefused(new PaddockConnectionError("dropped"))).toBe(false);
    expect(paddockSendRefused(new PaddockTimeoutError("no receipt"))).toBe(false);
    expect(paddockSendRefused(null)).toBe(false);
  });
});

describe("pending question times", () => {
  const asking = session({
    summary: {
      ...session().summary,
      pendingQuestions: [
        { id: "evt_1", threadId: "main", turnId: "trn_1", questions: [] },
        { id: "evt_2", threadId: "thr_sub", turnId: "trn_sub", questions: [] },
      ],
    },
  });

  it("reads a question's time from its item in the turn that asked it", () => {
    const items = [
      { id: "itm_0", at: { occurredAt: "2026-12-09T10:00:01.000Z", recordedAt: null } },
      { id: "evt_1", at: { occurredAt: null, recordedAt: "2026-12-09T10:00:02.000Z" } },
    ] as unknown as Parameters<typeof paddockQuestionAskedAt>[0]["items"];
    expect(paddockQuestionAskedAt({ items }, "evt_1")).toBe("2026-12-09T10:00:02.000Z");
    expect(paddockQuestionAskedAt({ items }, "evt_9")).toBeNull();
  });

  it("lists the pending questions with no known time, in the order asked", () => {
    expect(paddockUntimedQuestions([asking], new Map())).toEqual([
      { sessionId: "ses_1", turnId: "trn_1", id: "evt_1" },
      { sessionId: "ses_1", turnId: "trn_sub", id: "evt_2" },
    ]);
    expect(
      paddockUntimedQuestions([asking], new Map([["evt_1", "2026-12-09T10:00:02.000Z"]])),
    ).toEqual([{ sessionId: "ses_1", turnId: "trn_sub", id: "evt_2" }]);
  });

  it("reads each new question's time once from the turn that asked it", async () => {
    const getTurn = vi.fn(async (turnId: string) => {
      if (turnId === "trn_sub") throw new Error("gone");
      return {
        items: [{ id: "evt_1", at: { occurredAt: "2026-12-09T10:00:02.000Z", recordedAt: null } }],
      };
    });
    const client = { session: () => ({ getTurn }) } as unknown as PaddockClient;
    const questionTimes = createPaddockQuestionTimes(() => client);
    const registry = AtomRegistry.make();
    questionTimes.read(registry, [asking]);
    questionTimes.read(registry, [asking]);
    await vi.waitFor(() =>
      expect(registry.get(questionTimes.times).get("evt_1")).toBe("2026-12-09T10:00:02.000Z"),
    );
    questionTimes.read(registry, [asking]);
    expect(getTurn.mock.calls.map(([turnId]) => turnId)).toEqual(["trn_1", "trn_sub"]);
  });

  it("dates the shell's open question by its own time once known", () => {
    expect(iso(paddockThreadShell(asking).pendingRuntimeRequest?.createdAt)).toBe(
      "2026-12-09T11:00:00.000Z",
    );
    const shell = paddockShellSnapshot(
      [asking],
      undefined,
      new Map([["evt_1", "2026-12-09T10:00:02.000Z"]]),
    ).threads[0];
    expect(iso(shell?.pendingRuntimeRequest?.createdAt)).toBe("2026-12-09T10:00:02.000Z");
  });
});

describe("sessionsRetryDelayMs", () => {
  it("doubles the wait per failure up to a minute", () => {
    expect([0, 1, 2, 5, 6, 10].map(sessionsRetryDelayMs)).toEqual([
      1_000, 2_000, 4_000, 32_000, 60_000, 60_000,
    ]);
  });
});

describe("paddockSessionTakesModel", () => {
  const pick = {
    instanceId: ProviderInstanceId.make("claude-code"),
    model: "claude-sonnet-5",
    options: [{ id: "effort", value: "high" }],
  };
  const configured = (config: Partial<Session["config"]>) =>
    session({ config: { ...session().config, ...config } });

  it("holds once the session's config has the pick's model and effort", () => {
    expect(
      paddockSessionTakesModel(configured({ model: "claude-sonnet-5", effort: "high" }), pick),
    ).toBe(true);
    expect(paddockSessionTakesModel(configured({ model: "claude-sonnet-5" }), pick)).toBe(false);
    expect(paddockSessionTakesModel(configured({ effort: "high" }), pick)).toBe(false);
  });

  it("reads the config, not the model the harness reports", () => {
    const shell = paddockThreadShell(configured({ model: "claude-opus-5-5" }), undefined, {
      model: "claude-sonnet-5",
    });
    expect(shell.modelSelection.model).toBe("claude-sonnet-5");
    expect(
      paddockSessionTakesModel(configured({ model: "claude-opus-5-5" }), {
        instanceId: pick.instanceId,
        model: "claude-sonnet-5",
      }),
    ).toBe(false);
  });

  it("matches a pick of the harness default on a session with no model set", () => {
    expect(
      paddockSessionTakesModel(session(), {
        instanceId: ProviderInstanceId.make("claude-code"),
        model: "claude-code",
      }),
    ).toBe(true);
  });
});

describe("stopPaddockSession", () => {
  const client = (fails: boolean) => {
    const stop = vi.fn(async () => {
      if (fails) throw new Error("not taken");
      return {};
    });
    return { stop, client: { session: vi.fn(() => ({ stop })) } };
  };

  it("stops the main turn, or only the child thread or task it names", async () => {
    const { stop, client: paddock } = client(false);
    await stopPaddockSession(paddock as never, "ses_1");
    await stopPaddockSession(paddock as never, "ses_1", { threadId: "a8cb" });
    await stopPaddockSession(paddock as never, "ses_1", { taskId: "tsk_1" });
    expect(paddock.session).toHaveBeenCalledWith("ses_1");
    expect(stop.mock.calls).toEqual([
      [{}],
      [{ target: { threadId: "a8cb" } }],
      [{ target: { taskId: "tsk_1" } }],
    ]);
  });

  it("rejects when the stop was not taken", async () => {
    await expect(
      stopPaddockSession(client(true).client as never, "ses_1", { threadId: "a8cb" }),
    ).rejects.toThrow("not taken");
  });
});
