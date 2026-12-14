import type { PaddockClient, Session } from "@paddockai/client";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { AtomRegistry } from "effect/reactivity";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { describe, expect, it, vi } from "vite-plus/test";

import { EnvironmentId } from "@t3tools/contracts";

import {
  createPaddockQuestionTimes,
  createSessionBranchSync,
  PaddockIssueLink,
  paddockArchivedShellSnapshot,
  paddockBackgroundWork,
  paddockIssueLinkedThreads,
  paddockModelIsDefault,
  paddockPullRequestLink,
  paddockQuestionAskedAt,
  paddockSessionIssues,
  paddockShellSnapshot,
  paddockThreadShell,
  sessionMetadataPatch,
  paddockUntimedQuestions,
  sessionsRetryDelayMs,
  type PaddockPullRequestStatus,
} from "./paddockSessions.ts";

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
      background: { threads: 0, tasks: 0 },
      lastActivityAt: "2026-12-09T11:00:00.000Z",
    },
    ...overrides,
  };
}

const iso = (value: DateTime.Utc | null | undefined) =>
  value == null ? null : DateTime.formatIso(value);

describe("paddockBackgroundWork", () => {
  const withBackground = (threads: number | null, tasks: number | null, running = false) =>
    session({
      summary: { ...session().summary, running, background: { threads, tasks } },
    });

  it("counts each child thread as a subagent and each task as a background command", () => {
    expect(paddockBackgroundWork(withBackground(2, 1))).toEqual([
      { taskId: "ses_1:thread:0", kind: "subagent" },
      { taskId: "ses_1:thread:1", kind: "subagent" },
      { taskId: "ses_1:task:0", kind: "command" },
    ]);
    expect(paddockBackgroundWork(withBackground(null, null))).toEqual([]);
  });

  it("holds an idle thread while subagents run, as Waiting with their count", () => {
    const shell = paddockThreadShell(withBackground(2, 0));
    expect(shell.status).toBe("idle");
    expect(shell.pendingBackgroundTasks?.filter((task) => task.kind === "subagent")).toHaveLength(
      2,
    );
    expect(backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])).toBe(true);
  });

  it("does not hold a thread for background commands alone", () => {
    const shell = paddockThreadShell(withBackground(0, 3));
    expect(shell.pendingBackgroundTasks).toHaveLength(3);
    expect(backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])).toBe(false);
  });
});

describe("paddockThreadShell", () => {
  it("reads the thread attributes from metadata", () => {
    const shell = paddockThreadShell(
      session({
        metadata: {
          title: "Fix the build",
          pinned: "2026-12-09T09:00:00.000Z",
          pinOrder: "a0",
          activeOrder: "b1",
          settled: "2026-12-09T09:30:00.000Z",
          snoozedUntil: "2026-12-10T08:00:00.000Z",
          tags: JSON.stringify(["infra", "ci"]),
        },
      }),
    );
    expect(shell.title).toBe("Fix the build");
    expect(iso(shell.pinnedAt)).toBe("2026-12-09T09:00:00.000Z");
    expect(shell.pinOrderKey).toBe("a0");
    expect(shell.activeOrderKey).toBe("b1");
    expect(shell.settledOverride).toBe("settled");
    expect(iso(shell.settledAt)).toBe("2026-12-09T09:30:00.000Z");
    expect(iso(shell.snoozedUntil)).toBe("2026-12-10T08:00:00.000Z");
    expect(shell.tags).toEqual(["infra", "ci"]);
    expect(shell.archivedAt).toBeNull();
  });

  it("takes the user message times from metadata, not from the session's last activity", () => {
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
    expect(iso(shell.latestUserAuthoredMessageAt)).toBe("2026-12-09T09:00:00.000Z");
    expect(iso(shell.updatedAt)).toBe("2026-12-09T12:00:00.000Z");
    const unset = paddockThreadShell(session());
    expect(unset.latestUserMessageAt).toBeNull();
    expect(unset.latestUserAuthoredMessageAt).toBeNull();
  });

  it("leaves unset or unreadable attributes empty", () => {
    const shell = paddockThreadShell(
      session({ metadata: { pinned: "not a time", tags: "not json", title: 3 } }),
    );
    expect(shell.title).toBe("New thread");
    expect(shell.pinnedAt).toBeNull();
    expect(shell.settledOverride).toBeNull();
    expect(shell.tags).toEqual([]);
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
    expect(ended({ state: "failed", reason: "something_new" }).lastError).toBe("Turn failed");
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

  it("stays settled until a turn starts after the settle", () => {
    const settled = { settled: "2026-12-09T12:00:00.000Z" };
    const before = paddockThreadShell(
      session({
        metadata: settled,
        summary: { ...session().summary, lastTurn: turn("2026-12-09T11:00:00.000Z") },
      }),
    );
    expect(before.settledOverride).toBe("settled");
    const after = paddockThreadShell(
      session({
        metadata: settled,
        summary: { ...session().summary, lastTurn: turn("2026-12-09T13:00:00.000Z") },
      }),
    );
    expect(after.settledOverride).toBeNull();
    const running = paddockThreadShell(
      session({ metadata: settled, summary: { ...session().summary, running: true } }),
    );
    expect(running.settledOverride).toBeNull();
  });

  it("settling clears a snooze", () => {
    expect(sessionMetadataPatch.settle("2026-12-09T12:00:00.000Z")).toEqual({
      settled: "2026-12-09T12:00:00.000Z",
      snoozedUntil: null,
    });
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
    const snapshot = paddockShellSnapshot(sessions, (sessionId) =>
      sessionId === "ses_1" ? "2026-12-09T11:30:00.000Z" : null,
    );
    expect(snapshot.threads.map((thread) => [thread.id, iso(thread.lastVisitedAt)])).toEqual([
      ["ses_1", "2026-12-09T11:30:00.000Z"],
      ["ses_2", null],
    ]);
    expect(paddockShellSnapshot(sessions).threads[0]?.lastVisitedAt).toBeUndefined();
  });
});

describe("sessionMetadataPatch", () => {
  it("pins at the given order and clears settle and snooze", () => {
    expect(sessionMetadataPatch.pin("2026-12-09T12:00:00.000Z", "a0")).toEqual({
      pinned: "2026-12-09T12:00:00.000Z",
      pinOrder: "a0",
      settled: null,
      snoozedUntil: null,
    });
    expect(sessionMetadataPatch.unpin()).toEqual({ pinned: null, pinOrder: null });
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
    expect(sessionMetadataPatch.unarchive()).toEqual({ archived: null });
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

describe("paddockThreadShell checkout", () => {
  it("takes the branch from metadata and keeps a worktree thread in its project", () => {
    const shell = paddockThreadShell(
      session({
        cwd: ".worktrees/app/feature-x-0123456789abcdef",
        metadata: { branch: "feature/x", worktreeOf: "/home/user/workspace/app" },
      }),
    );
    expect(shell.branch).toBe("feature/x");
    expect(shell.projectId).toBe("/home/user/workspace/app");
    expect(shell.worktreePath).toBe(
      "/home/user/workspace/.worktrees/app/feature-x-0123456789abcdef",
    );
  });

  it("puts a session without worktreeOf in its own folder with no worktree", () => {
    const shell = paddockThreadShell(session({ cwd: "app" }));
    expect(shell.branch).toBeNull();
    expect(shell.projectId).toBe("/home/user/workspace/app");
    expect(shell.worktreePath).toBeNull();
  });
});

const PR_URL = "https://github.com/acme/app/pull/42";

const status = (overrides: Partial<PaddockPullRequestStatus> = {}): PaddockPullRequestStatus => ({
  sessionId: "ses_1",
  url: PR_URL,
  title: "Add the thing",
  state: "open",
  draft: true,
  headBranch: "feature/x",
  baseBranch: "main",
  checks: "failing",
  review: "changes_requested",
  mergeable: "conflicting",
  updatedAt: "2026-12-09T12:00:00.000Z",
  closedAt: null,
  syncedAt: "2026-12-09T12:05:00.000Z",
  ...overrides,
});

describe("paddockThreadShell pull request", () => {
  it("links the pull request in metadata.prUrl, with the tracked status as its snapshot", () => {
    const shell = paddockThreadShell(
      session({ cwd: "app", metadata: { prUrl: PR_URL } }),
      undefined,
      null,
      undefined,
      status(),
    );
    expect(shell.linkedPullRequest).toEqual({
      projectId: "/home/user/workspace/app",
      repository: "acme/app",
      number: 42,
      url: PR_URL,
    });
    expect(shell.pullRequests).toEqual([
      {
        host: "github.com",
        repository: "acme/app",
        number: 42,
        url: PR_URL,
        source: "manual",
        linkedAt: "2026-12-09T10:00:00.000Z",
        stack: null,
        snapshot: {
          state: "open",
          title: "Add the thing",
          headBranch: "feature/x",
          baseBranch: "main",
          isDraft: true,
          updatedAt: "2026-12-09T12:00:00.000Z",
          syncedAt: "2026-12-09T12:05:00.000Z",
          closedAt: null,
          mergedAt: null,
          reviewDecision: "changes-requested",
          checksState: "failing",
          mergeability: "conflicting",
        },
      },
    ]);
  });

  it("has no snapshot until the tracker read the linked URL", () => {
    const linked = session({ metadata: { prUrl: PR_URL } });
    expect(paddockPullRequestLink(linked, null)?.snapshot).toBeNull();
    expect(
      paddockPullRequestLink(linked, status({ url: "https://github.com/acme/app/pull/7" }))
        ?.snapshot,
    ).toBeNull();
  });

  it("dates a merge by the tracked close time", () => {
    const snapshot = paddockPullRequestLink(
      session({ metadata: { prUrl: PR_URL } }),
      status({ state: "merged", closedAt: "2026-12-10T08:00:00.000Z" }),
    )?.snapshot;
    expect(snapshot?.mergedAt).toBe("2026-12-10T08:00:00.000Z");
    expect(snapshot?.closedAt).toBeNull();
  });

  it("links nothing without a readable pull request URL", () => {
    expect(paddockThreadShell(session()).pullRequests).toEqual([]);
    expect(paddockThreadShell(session()).linkedPullRequest).toBeNull();
    expect(paddockThreadShell(session({ metadata: { prUrl: "not a url" } })).pullRequests).toEqual(
      [],
    );
  });

  it("feeds the tracked statuses through the shell snapshot by session id", () => {
    const snapshot = paddockShellSnapshot(
      [session({ metadata: { prUrl: PR_URL } })],
      undefined,
      undefined,
      undefined,
      undefined,
      new Map([["ses_1", status()]]),
    );
    expect(snapshot.threads[0]?.pullRequests?.[0]?.snapshot?.title).toBe("Add the thing");
  });
});

const ISSUE = Schema.decodeSync(PaddockIssueLink)({
  tracker: "github",
  host: "github.com",
  scope: "acme/app",
  key: "7",
  url: "https://github.com/acme/app/issues/7",
  displayKey: "#7",
  title: "Broken build",
  source: "manual",
  linkedAt: "2026-12-09T10:30:00.000Z",
});

describe("issue links", () => {
  it("maps metadata.issues to the thread's issue links in its project", () => {
    const shell = paddockThreadShell(
      session({
        cwd: "app",
        metadata: {
          issues: JSON.stringify([
            ISSUE,
            { ...ISSUE, key: "8", displayKey: undefined, title: undefined },
            { tracker: "github" },
          ]),
        },
      }),
    );
    expect(shell.issues).toEqual([
      { ...ISSUE, projectId: "/home/user/workspace/app" },
      {
        ...ISSUE,
        key: "8",
        displayKey: "8",
        title: "8",
        projectId: "/home/user/workspace/app",
      },
    ]);
  });

  it("links an issue once and unlinks it by its key, matching host and scope in any case", () => {
    const linked = session({
      metadata: sessionMetadataPatch.linkIssue(session(), ISSUE) as Record<string, string>,
    });
    expect(paddockSessionIssues(linked)).toEqual([ISSUE]);
    const relinked = sessionMetadataPatch.linkIssue(linked, { ...ISSUE, title: "Renamed" });
    expect(JSON.parse(relinked.issues ?? "[]")).toEqual([{ ...ISSUE, title: "Renamed" }]);
    expect(
      sessionMetadataPatch.unlinkIssue(linked, {
        tracker: ISSUE.tracker,
        host: "GitHub.com",
        scope: "ACME/app",
        key: "7",
      }),
    ).toEqual({ issues: null });
  });

  it("answers an issue's linked threads from the loaded shells, most recently active first", () => {
    const linked = (id: string, lastActivityAt: string, extra: Record<string, string> = {}) =>
      session({
        id,
        cwd: "app",
        metadata: { title: id, issues: JSON.stringify([ISSUE]), ...extra },
        summary: { ...session().summary, lastActivityAt },
      });
    const { threads, archivedThreads } = paddockShellSnapshot([
      linked("old", "2026-12-09T09:00:00.000Z"),
      linked("new", "2026-12-09T12:00:00.000Z", { archived: "true" }),
      session({ id: "other", metadata: { issues: JSON.stringify([{ ...ISSUE, key: "9" }]) } }),
    ]);
    expect(
      paddockIssueLinkedThreads([...threads, ...archivedThreads], {
        tracker: ISSUE.tracker,
        host: "GITHUB.COM",
        scope: "Acme/App",
        key: "7",
      }),
    ).toEqual([
      {
        id: "new",
        projectId: "/home/user/workspace/app",
        title: "new",
        archivedAt: "2026-12-09T12:00:00.000Z",
        settled: false,
      },
      {
        id: "old",
        projectId: "/home/user/workspace/app",
        title: "old",
        archivedAt: null,
        settled: false,
      },
    ]);
  });

  it("reads no issues from a value that is not a JSON array", () => {
    expect(paddockSessionIssues(session({ metadata: { issues: "{" } }))).toEqual([]);
    expect(paddockSessionIssues(session({ metadata: { issues: "{}" } }))).toEqual([]);
  });
});

describe("sessionMetadataPatch checkout", () => {
  it("writes and clears the linked pull request, the branch and the worktree origin", () => {
    expect(sessionMetadataPatch.unlinkPullRequest()).toEqual({ prUrl: null });
    expect(sessionMetadataPatch.branch("main")).toEqual({ branch: "main" });
    expect(sessionMetadataPatch.worktree("/home/user/workspace/app", "feature/x")).toEqual({
      worktreeOf: "/home/user/workspace/app",
      branch: "feature/x",
    });
  });
});

describe("createSessionBranchSync", () => {
  const agent = EnvironmentId.make("agt_1");
  const setup = (sessions: ReadonlyArray<Session>) => {
    const update = vi.fn((_sessionId: string, _patch: unknown) => Promise.resolve());
    let list = sessions;
    const sync = createSessionBranchSync({ sessions: () => list, update });
    return { update, sync, setList: (next: ReadonlyArray<Session>) => (list = next) };
  };

  it("writes the branch to the agent's sessions on that checkout that name another", () => {
    const { update, sync } = setup([
      session({ id: "a", cwd: "app" }),
      session({ id: "b", cwd: "app", metadata: { branch: "main" } }),
      session({ id: "c", cwd: "/home/user/workspace/app", metadata: { branch: "feature/x" } }),
      session({ id: "d", cwd: "other" }),
      session({ id: "e", cwd: "app", deleted: true }),
    ]);
    sync(agent, "/home/user/workspace/app", "feature/x");
    expect(update.mock.calls).toEqual([
      ["a", { branch: "feature/x" }],
      ["b", { branch: "feature/x" }],
    ]);
  });

  it("writes once until the list shows it, and leaves detached HEAD alone", async () => {
    const { update, sync, setList } = setup([session({ id: "a", cwd: "app" })]);
    sync(agent, "/home/user/workspace/app", null);
    expect(update).not.toHaveBeenCalled();
    sync(agent, "/home/user/workspace/app", "main");
    sync(agent, "/home/user/workspace/app", "main");
    expect(update).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    setList([session({ id: "a", cwd: "app", metadata: { branch: "main" } })]);
    sync(agent, "/home/user/workspace/app", "main");
    setList([session({ id: "a", cwd: "app", metadata: { branch: "other" } })]);
    sync(agent, "/home/user/workspace/app", "main");
    expect(update).toHaveBeenCalledTimes(2);
  });

  it("writes again after a failed write", async () => {
    const update = vi.fn(() => Promise.reject(new Error("offline")));
    const sync = createSessionBranchSync({
      sessions: () => [session({ id: "a", cwd: "app" })],
      update,
    });
    sync(agent, "/home/user/workspace/app", "main");
    await update.mock.results[0]?.value.catch(() => undefined);
    sync(agent, "/home/user/workspace/app", "main");
    expect(update).toHaveBeenCalledTimes(2);
  });
});
