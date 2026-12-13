import type { PaddockClient, Session } from "@paddockai/client";
import * as DateTime from "effect/DateTime";
import { AtomRegistry } from "effect/reactivity";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createPaddockQuestionTimes,
  paddockArchivedShellSnapshot,
  paddockBackgroundWork,
  paddockQuestionAskedAt,
  paddockShellSnapshot,
  paddockThreadShell,
  sessionMetadataPatch,
  paddockUntimedQuestions,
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

  it("leaves unset or unreadable attributes empty", () => {
    const shell = paddockThreadShell(
      session({ metadata: { pinned: "not a time", tags: "not json", title: 3 } }),
    );
    expect(shell.title).toBe("");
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
    const failed = paddockThreadShell(
      session({
        summary: {
          ...session().summary,
          lastTurn: { ...turn, state: "failed", reason: "rate_limit" },
        },
      }),
    );
    expect(failed.status).toBe("failed");
    expect(failed.lastError).toBe("rate_limit");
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

  it("archives with the value the archived list filters on", () => {
    const archived = paddockThreadShell(session({ metadata: sessionMetadataPatch.archive() }));
    expect(archived.archivedAt).not.toBeNull();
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
