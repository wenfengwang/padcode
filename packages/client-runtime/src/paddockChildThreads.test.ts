import type { PendingQuestion, Session, Thread } from "@paddockai/client";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  paddockChildThreadId,
  paddockChildThreadInputs,
  paddockChildThreadsAsking,
  paddockChildThreadShell,
  paddockLineage,
  paddockMainChildThreads,
  paddockParentThreadId,
  paddockQuestionsByThread,
  paddockSessionIdOf,
  paddockSubagentHeader,
  paddockSubagentStatus,
  paddockSubagentStopTarget,
  paddockThreadStoppable,
  paddockTurnSubagents,
  parsePaddockChildThreadId,
  stopPaddockChildThread,
} from "./paddockChildThreads.ts";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { resolveSubagentPillSegment } from "./state/threadSubagents.ts";
import { sideThreadComposer, sideThreadKindOf } from "./sideThread.ts";

const stamp = (iso: string) => ({ occurredAt: iso, recordedAt: iso });

const session = {
  id: "ses_01m9",
  agentId: "agt_1",
  externalId: null,
  harness: "claude-code",
  cwd: "/home/user/workspace/app",
  metadata: { title: "Fix the build" },
  config: {
    model: "claude-opus-5-5",
    smallModel: null,
    effort: "high",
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
  createdAt: "2026-12-14T10:00:00.000Z",
  deleted: false,
  summary: {
    running: true,
    lastTurn: null,
    queued: 0,
    pendingQuestions: [],
    background: { threads: [], tasks: [] },
    turns: 1,
    turnsDurationMs: 0,
    lastActivityAt: "2026-12-14T10:05:00.000Z",
  },
} as unknown as Session;

const thread = (overrides: Partial<Thread>): Thread =>
  ({
    id: "a8cb82871a275031c",
    generation: 1,
    kind: "subagent",
    parentThreadId: "main",
    spawnedBy: null,
    agentType: "general-purpose",
    description: "BG sleeper",
    prompt: "Run sleep 120",
    background: true,
    harnessSessionId: null,
    state: "running",
    reason: null,
    startedAt: stamp("2026-12-14T10:01:00.000Z"),
    endedAt: null,
    openTurnId: "trn_child",
    model: "claude-sonnet-5",
    usage: null,
    totalTokens: 14_300,
    phases: null,
    phase: null,
    result: null,
    error: null,
    plan: null,
    position: "0002",
    ...overrides,
  }) as Thread;

describe("child thread ids", () => {
  it("round-trip a session id and the harness's thread id", () => {
    const id = paddockChildThreadId({ sessionId: "ses_01m9", threadId: "a8cb82871a275031c" });
    expect(id).toBe("ses_01m9~a8cb82871a275031c");
    expect(parsePaddockChildThreadId(id)).toEqual({
      sessionId: "ses_01m9",
      threadId: "a8cb82871a275031c",
    });
    expect(paddockSessionIdOf(id)).toBe("ses_01m9");
  });

  it("keep any harness id whole, separator included", () => {
    const id = paddockChildThreadId({ sessionId: "ses_01m9", threadId: "agent~7/x" });
    expect(parsePaddockChildThreadId(id)).toEqual({ sessionId: "ses_01m9", threadId: "agent~7/x" });
  });

  it("leave a session's own id alone", () => {
    expect(parsePaddockChildThreadId("ses_01m9")).toBeNull();
    expect(parsePaddockChildThreadId("~a8cb")).toBeNull();
    expect(parsePaddockChildThreadId("ses_01m9~")).toBeNull();
    expect(paddockSessionIdOf("ses_01m9")).toBe("ses_01m9");
  });

  it("name the main thread or a child thread as the parent", () => {
    expect(paddockParentThreadId("ses_01m9", { parentThreadId: "main" })).toBe("ses_01m9");
    expect(paddockParentThreadId("ses_01m9", { parentThreadId: null })).toBe("ses_01m9");
    expect(paddockParentThreadId("ses_01m9", { parentThreadId: "a1" })).toBe("ses_01m9~a1");
  });
});

describe("paddockMainChildThreads", () => {
  it("lists the main thread's children in the order they started", () => {
    const later = thread({ id: "b", position: "0009" });
    const earlier = thread({ id: "a", position: "0003" });
    const nested = thread({ id: "c", parentThreadId: "a", position: "0004" });
    const main = thread({ id: "main", kind: "main", parentThreadId: null, position: "0001" });
    expect(paddockMainChildThreads([later, nested, main, earlier]).map((t) => t.id)).toEqual([
      "a",
      "b",
    ]);
  });
});

describe("paddockLineage", () => {
  it("lists the running children first, then the ended ones, each in start order", () => {
    const lineage = paddockLineage([
      thread({ id: "done", state: "completed", position: "0002" }),
      thread({ id: "late", state: "running", position: "0005" }),
      thread({ id: "idle", state: "idle", position: "0001" }),
      thread({ id: "early", state: "running", position: "0003" }),
      thread({ id: "nested", parentThreadId: "early", position: "0004" }),
    ]);
    expect(lineage.running.map((t) => t.id)).toEqual(["early", "late"]);
    expect(lineage.previous.map((t) => t.id)).toEqual(["idle", "done"]);
  });
});

const CLAUDE_CODE = ProviderInstanceId.make("claude-code");

describe("paddockTurnSubagents", () => {
  const row = (id: string, status: OrchestrationV2Subagent["status"], runId = "run_1") =>
    ({
      id,
      status,
      runId,
      startedAt: DateTime.makeUnsafe("2026-12-14T10:01:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-12-14T10:01:00.000Z"),
    }) as unknown as OrchestrationV2Subagent;
  const run = (id: string, ordinal: number, status: OrchestrationV2Run["status"]) =>
    ({
      id,
      ordinal,
      status,
      startedAt: DateTime.makeUnsafe("2026-12-14T10:00:00.000Z"),
    }) as unknown as OrchestrationV2Run;

  it("orders the timeline's subagent rows as Lineage does and counts the running ones", () => {
    const turn = paddockTurnSubagents(
      "ses_01m9",
      CLAUDE_CODE,
      [
        thread({ id: "a", state: "completed", position: "0001" }),
        thread({ id: "b", state: "running", position: "0002" }),
        thread({ id: "c", state: "running", position: "0003" }),
      ],
      {
        runs: [run("run_1", 1, "running")],
        subagents: [row("a", "completed"), row("c", "running"), row("b", "running")],
      },
    );
    expect(turn?.subagents.map((subagent) => subagent.id)).toEqual(["b", "c", "a"]);
    expect(turn).toMatchObject({ liveCount: 2, settledCount: 1, turnActive: true });
  });

  it("gives a child thread whose spawn has no subagent row a row of its own", () => {
    const turn = paddockTurnSubagents(
      "ses_01m9",
      ProviderInstanceId.make("codex"),
      [thread({ id: "wf", kind: "workflow", agentType: null, description: "Release" })],
      { runs: [], subagents: [] },
    );
    expect(turn?.subagents).toMatchObject([
      {
        id: "wf",
        threadId: "ses_01m9",
        providerInstanceId: "codex",
        childThreadId: "ses_01m9~wf",
        title: "Release",
        status: "running",
        model: "claude-sonnet-5",
      },
    ]);
    expect(turn?.latestTurn).toBe(true);
  });

  it("keeps a finished workflow on the pill until a later turn runs without agents", () => {
    const workflow = thread({
      id: "wf",
      kind: "workflow",
      state: "completed",
      endedAt: stamp("2026-12-14T10:03:00.000Z"),
      spawnedBy: { turnId: "run_1", itemId: "itm_1" },
      result: "Released.",
    });
    const done = paddockTurnSubagents("ses_01m9", CLAUDE_CODE, [workflow], {
      runs: [run("run_1", 1, "completed")],
      subagents: [],
    });
    expect(done?.subagents).toMatchObject([{ id: "wf", runId: "run_1", result: "Released." }]);
    expect(resolveSubagentPillSegment(done)?.label).toBe("1 done");
    const later = paddockTurnSubagents("ses_01m9", CLAUDE_CODE, [workflow], {
      runs: [run("run_1", 1, "completed"), run("run_2", 2, "completed")],
      subagents: [],
    });
    expect(resolveSubagentPillSegment(later)).toBeNull();
  });

  it("shows ended agents on the pill until a later turn runs without any", () => {
    const threads = [thread({ id: "a", state: "completed", position: "0001" })];
    const subagents = [row("a", "completed")];
    const done = paddockTurnSubagents("ses_01m9", CLAUDE_CODE, threads, {
      runs: [run("run_1", 1, "completed")],
      subagents,
    });
    expect(resolveSubagentPillSegment(done)?.label).toBe("1 done");
    const later = paddockTurnSubagents("ses_01m9", CLAUDE_CODE, threads, {
      runs: [run("run_1", 1, "completed"), run("run_2", 2, "completed")],
      subagents,
    });
    expect(later?.subagents).toHaveLength(1);
    expect(resolveSubagentPillSegment(later)).toBeNull();
  });

  it("is empty without a child thread", () => {
    expect(
      paddockTurnSubagents("ses_01m9", CLAUDE_CODE, [], { runs: [], subagents: [] }),
    ).toBeNull();
  });
});

describe("paddockSubagentStatus", () => {
  it("runs from the thread's start while it runs", () => {
    expect(paddockSubagentStatus(thread({}))).toEqual({
      status: "running",
      startedAt: "2026-12-14T10:01:00.000Z",
      completedAt: null,
    });
  });

  it("times an idle subagent by its latest turn, which has the end the thread lacks", () => {
    expect(
      paddockSubagentStatus(thread({ state: "idle", openTurnId: null }), {
        startedAt: stamp("2026-12-14T10:01:01.000Z"),
        endedAt: stamp("2026-12-14T10:04:07.000Z"),
      }),
    ).toEqual({
      status: "completed",
      startedAt: "2026-12-14T10:01:01.000Z",
      completedAt: "2026-12-14T10:04:07.000Z",
    });
  });

  it("reports a stopped or failed subagent as the bar words them", () => {
    expect(paddockSubagentStatus(thread({ state: "stopped" })).status).toBe("interrupted");
    expect(paddockSubagentStatus(thread({ state: "failed" })).status).toBe("failed");
  });
});

describe("paddockChildThreadShell", () => {
  const shell = paddockChildThreadShell(session, thread({}));

  it("has none of the session's pull request or branch", () => {
    const linked = paddockChildThreadShell(
      {
        ...session,
        metadata: {
          ...session.metadata,
          prUrl: "https://github.com/acme/app/pull/7",
          prLinkedAt: "2026-12-10T09:00:00.000Z",
          branch: "feature/app",
        },
      },
      thread({}),
    );
    expect(linked.branch).toBeNull();
    expect(linked.linkedPullRequest).toBeNull();
    expect(linked.pullRequests).toEqual([]);
  });

  it("is a provider's own subagent of its parent, which takes no messages", () => {
    expect(shell.id).toBe("ses_01m9~a8cb82871a275031c");
    expect(shell.lineage).toEqual({
      parentThreadId: "ses_01m9",
      relationshipToParent: "subagent",
      rootThreadId: "ses_01m9",
    });
    expect(isProviderNativeSubagentThread(shell)).toBe(true);
    const kind = sideThreadKindOf(shell);
    expect(kind).toBe("provider-subagent");
    expect(sideThreadComposer(kind!)).toBe("read-only");
  });

  it("carries the subagent's own title, model and run on the session's agent and folder", () => {
    expect(shell.title).toBe("BG sleeper");
    expect(shell.modelSelection).toEqual({ instanceId: "claude-code", model: "claude-sonnet-5" });
    expect(shell.projectId).toBe("/home/user/workspace/app");
    expect(shell.status).toBe("running");
    expect(shell.activeRunId).toBe("trn_child");
    expect(DateTime.formatIso(shell.createdAt)).toBe("2026-12-14T10:01:00.000Z");
  });

  it("has none of the session's metadata, questions or background work", () => {
    expect(shell.pendingRuntimeRequest).toBeNull();
    expect(shell.pendingBackgroundTasks).toEqual([]);
    expect(shell.pinnedAt).toBeNull();
    expect(shell.tags).toEqual([]);
    expect(shell.latestUserMessageAt).toBeNull();
  });

  it("falls back to the session's model before the subagent reports one", () => {
    expect(paddockChildThreadShell(session, thread({ model: null })).modelSelection.model).toBe(
      "claude-opus-5-5",
    );
  });

  it("names a nested subagent's parent child thread", () => {
    expect(paddockChildThreadShell(session, thread({ parentThreadId: "a1" })).lineage).toEqual({
      parentThreadId: "ses_01m9~a1",
      relationshipToParent: "subagent",
      rootThreadId: "ses_01m9",
    });
  });
});

describe("paddockSubagentHeader", () => {
  it("names the agent kind and description, with model and tokens", () => {
    expect(paddockSubagentHeader(thread({}))).toMatchObject({
      title: "general-purpose › BG sleeper",
      model: "claude-sonnet-5",
      totalTokens: 14_300,
      status: { status: "running" },
    });
  });

  it("names a subagent with no description by its agent kind alone", () => {
    expect(paddockSubagentHeader(thread({ description: null })).title).toBe("general-purpose");
  });
});

describe("paddockThreadStoppable", () => {
  it("stops a running subagent or workflow", () => {
    expect(paddockThreadStoppable(thread({}))).toBe(true);
    expect(paddockThreadStoppable(thread({ state: "unknown" }))).toBe(true);
    expect(paddockThreadStoppable(thread({ kind: "workflow" }))).toBe(true);
  });

  it("leaves an ended thread and a workflow's own agents alone", () => {
    expect(paddockThreadStoppable(thread({ state: "idle" }))).toBe(false);
    expect(paddockThreadStoppable(thread({ state: "stopped" }))).toBe(false);
    expect(paddockThreadStoppable(thread({ kind: "workflow_agent" }))).toBe(false);
  });
});

describe("paddockSubagentStopTarget", () => {
  const childThreadId = paddockChildThreadId({ sessionId: "ses_01m9", threadId: "a8cb" });

  it("names the child thread of a subagent at work", () => {
    for (const status of ["pending", "running", "waiting"] as const) {
      expect(paddockSubagentStopTarget({ childThreadId, status })).toEqual({
        sessionId: "ses_01m9",
        threadId: "a8cb",
      });
    }
  });

  it("has none for an ended subagent or one without a child thread", () => {
    expect(paddockSubagentStopTarget({ childThreadId, status: "completed" })).toBeNull();
    expect(paddockSubagentStopTarget({ childThreadId, status: "idle" })).toBeNull();
    expect(paddockSubagentStopTarget({ childThreadId: null, status: "running" })).toBeNull();
    expect(
      paddockSubagentStopTarget({ childThreadId: ThreadId.make("ses_01m9"), status: "running" }),
    ).toBeNull();
  });
});

describe("stopPaddockChildThread", () => {
  it("stops only that thread through its session", async () => {
    const stop = vi.fn(async () => ({}));
    const session = vi.fn(() => ({ stop }));
    await stopPaddockChildThread({ session } as never, { sessionId: "ses_01m9", threadId: "a8cb" });
    expect(session).toHaveBeenCalledWith("ses_01m9");
    expect(stop).toHaveBeenCalledWith({ target: { threadId: "a8cb" } });
  });
});

const question = (id: string, threadId: string): PendingQuestion => ({
  id,
  threadId,
  turnId: `trn_${threadId}`,
  questions: [],
});

describe("pending questions by thread", () => {
  const pending = [
    question("q1", "a8cb"),
    question("q2", "main"),
    question("q3", "b7"),
    question("q4", "a8cb"),
  ];

  it("groups the questions by the thread that asked them, in the order asked", () => {
    const byThread = paddockQuestionsByThread(pending);
    expect([...byThread.keys()]).toEqual(["a8cb", "main", "b7"]);
    expect(byThread.get("a8cb")?.map((entry) => entry.id)).toEqual(["q1", "q4"]);
    expect(byThread.get("main")?.map((entry) => entry.id)).toEqual(["q2"]);
  });

  it("names the child threads waiting for an answer, without the main thread", () => {
    expect(paddockChildThreadsAsking(pending)).toEqual(["a8cb", "b7"]);
    expect(paddockChildThreadsAsking([question("q2", "main")])).toEqual([]);
  });

  it("gives the waiting child threads that have been read as their shells", () => {
    const asking = {
      ...session,
      summary: { ...session.summary, pendingQuestions: pending },
    } as Session;
    const threads = new Map([
      ["b7", thread({ id: "b7", description: "Ask about the schema" })],
      ["a8cb", thread({ id: "a8cb" })],
    ]);
    expect(
      paddockChildThreadInputs(asking, threads).map((shell) => [shell.id, shell.title]),
    ).toEqual([
      ["ses_01m9~a8cb", "BG sleeper"],
      ["ses_01m9~b7", "Ask about the schema"],
    ]);
    expect(paddockChildThreadInputs(asking, new Map([["b7", threads.get("b7")!]])).length).toBe(1);
  });
});
