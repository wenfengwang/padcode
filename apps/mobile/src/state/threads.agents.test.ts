import type { Session, Thread } from "@paddockai/client";
import {
  paddockRequestedModel,
  PaddockTimelineSink,
  type PaddockTimelineSnapshot,
} from "@t3tools/client-runtime/paddock-timeline";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, type OrchestrationV2ProjectedTurnItem, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "./atom-registry";
import { environmentThreadDetails, paddockThreadFacts, threadTurnSubagentsAtom } from "./threads";

const AT = DateTime.makeUnsafe("2026-12-15T00:00:00.000Z");
const environmentId = EnvironmentId.make("agt_1");
const threadId = ThreadId.make("ses_1");
const key = threadKey({ environmentId, threadId });

const fixture = vi.hoisted(() => ({ t3Turns: [] as string[] }));

vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("./shell", () => ({ environmentShell: {} }));
vi.mock("expo-constants", () => ({ default: { expoConfig: {} } }));
vi.mock("./agents", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    agentListAtom: Atom.make({ isReady: true, entries: new Map([["agt_1", {}]]) }),
    agentConnectionPhaseAtom: Atom.family(() => Atom.make("connected")),
  };
});
vi.mock("@t3tools/client-runtime/state/threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@t3tools/client-runtime/state/threads")>();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    createEnvironmentThreadDetailAtoms: (
      ...args: Parameters<typeof actual.createEnvironmentThreadDetailAtoms>
    ) => {
      const details = actual.createEnvironmentThreadDetailAtoms(...args);
      return {
        ...details,
        turnSubagentsAtom: (ref: { environmentId: string; threadId: string }) => {
          fixture.t3Turns.push(`${ref.environmentId}:${ref.threadId}`);
          return Atom.make(null);
        },
      };
    },
  };
});
vi.mock("./paddockSessions", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    agentShellSnapshotAtom: Atom.family(() => Atom.make(null)),
  };
});

const session = {
  id: threadId,
  agentId: environmentId,
  externalId: null,
  harness: "claude-code",
  cwd: null,
  metadata: { title: "Thread" },
  config: {},
  createdAt: "2026-12-15T00:00:00.000Z",
  deleted: false,
  summary: {
    running: false,
    lastTurn: null,
    queued: 0,
    pendingQuestions: [],
    background: { threads: null, tasks: null },
    turns: 0,
    turnsDurationMs: 0,
    lastActivityAt: "2026-12-15T00:00:00.000Z",
  },
} as unknown as Session;

const snapshot = (edit: Partial<PaddockTimelineSnapshot>): PaddockTimelineSnapshot => ({
  ...new PaddockTimelineSink().snapshot(),
  session,
  loading: false,
  ...edit,
  segments: [{ turn: null, rows: edit.visibleTurnItems ?? [] }],
});

const noShell = { liveModel: null, pullRequestStatuses: [] as ReadonlyArray<never> };

const child = (id: string, state: Thread["state"], position: string): Thread =>
  ({ id, kind: "subagent", parentThreadId: "main", state, position, model: null }) as Thread;

const subagentRow = (id: string, runId: string, status: string) =>
  ({
    item: {
      id: `item-${id}`,
      threadId,
      runId,
      nodeId: null,
      status,
      startedAt: AT,
      completedAt: status === "running" ? null : AT,
      updatedAt: AT,
      title: null,
      type: "subagent",
      subagentId: id,
      origin: "provider_native",
      driver: "paddock",
      providerInstanceId: "claude-code",
      childThreadId: `${threadId}~${id}`,
      prompt: id,
      result: null,
    },
  }) as unknown as OrchestrationV2ProjectedTurnItem;

const view = paddockThreadFacts.owner(appAtomRegistry);

afterEach(() => {
  view.release();
});

it("lists an open agent thread's subagents of every turn, the running ones first", () => {
  view.publish(
    snapshot({
      nodes: [],
      visibleTurnItems: [
        subagentRow("early", "run_1", "completed"),
        subagentRow("bg", "run_1", "running"),
        subagentRow("late", "run_2", "running"),
      ],
      threads: new Map([
        ["early", child("early", "completed", "0001")],
        ["bg", child("bg", "running", "0002")],
        ["late", child("late", "running", "0003")],
      ]),
      subagents: new Map(),
      tasks: [],
      openTurnId: null,
      loading: false,
      hasMore: false,
      loadingMore: false,
      error: null,
      loadMore: async () => {},
    }),
    noShell,
  );
  const turn = appAtomRegistry.get(threadTurnSubagentsAtom(key));
  expect(turn?.subagents.map((subagent) => [subagent.id, subagent.childThreadId])).toEqual([
    ["bg", "ses_1~bg"],
    ["late", "ses_1~late"],
    ["early", "ses_1~early"],
  ]);
  expect(turn).toMatchObject({ liveCount: 2, settledCount: 1 });
});

it("runs a child thread with no subagent row on the session's harness", () => {
  view.publish(
    snapshot({
      session: { ...session, harness: "codex" } as Session,
      nodes: [],
      visibleTurnItems: [],
      threads: new Map([
        [
          "wf",
          {
            ...child("wf", "running", "0001"),
            startedAt: null,
            endedAt: null,
            spawnedBy: null,
            prompt: "Release",
            result: null,
            error: null,
            agentType: null,
          } as Thread,
        ],
      ]),
      subagents: new Map(),
      tasks: [],
      openTurnId: null,
      loading: false,
      hasMore: false,
      loadingMore: false,
      error: null,
      loadMore: async () => {},
    }),
    noShell,
  );
  expect(appAtomRegistry.get(threadTurnSubagentsAtom(key))?.subagents).toMatchObject([
    { id: "wf", providerInstanceId: "codex" },
  ]);
});

it("keeps the same subagents while only a reply's text streams in", () => {
  const threads = new Map([["bg", child("bg", "running", "0001")]]);
  const running = subagentRow("bg", "run_1", "running");
  const reply = (text: string) =>
    ({
      item: {
        id: "reply",
        threadId,
        runId: "run_1",
        nodeId: null,
        status: "running",
        startedAt: AT,
        completedAt: null,
        updatedAt: AT,
        title: null,
        type: "assistant_message",
        messageId: "msg_reply",
        text,
        streaming: true,
      },
    }) as unknown as OrchestrationV2ProjectedTurnItem;
  const timeline = (text: string) => ({
    nodes: [],
    visibleTurnItems: [running, reply(text)],
    threads,
    subagents: new Map(),
    tasks: [],
    openTurnId: "run_1",
    loading: false,
    hasMore: false,
    loadingMore: false,
    error: null,
    loadMore: async () => {},
  });
  const release = appAtomRegistry.mount(threadTurnSubagentsAtom(key));
  view.publish(snapshot(timeline("Work")), noShell);
  const first = appAtomRegistry.get(threadTurnSubagentsAtom(key));
  view.publish(snapshot(timeline("Working on it")), noShell);
  expect(appAtomRegistry.get(threadTurnSubagentsAtom(key))).toBe(first);
  release();
});

it("carries the model a subagent was asked for to its row", () => {
  view.publish(
    snapshot({
      nodes: [],
      visibleTurnItems: [subagentRow("a", "run_1", "completed")],
      threads: new Map([
        ["a", { ...child("a", "completed", "0001"), model: "claude-haiku-4-5" } as Thread],
      ]),
      subagents: new Map([
        ["a", { agentType: null, model: "claude-haiku-4-5", requestedModel: "opus" }],
      ]),
      tasks: [],
      openTurnId: null,
      loading: false,
      hasMore: false,
      loadingMore: false,
      error: null,
      loadMore: async () => {},
    }),
    noShell,
  );
  const [row] = appAtomRegistry.get(threadTurnSubagentsAtom(key))?.subagents ?? [];
  expect(row?.model).toBe("claude-haiku-4-5");
  expect(row === undefined ? null : paddockRequestedModel(row)).toBe("opus");
});

it("projects the subagents a subagent started, with their models, on the subagent's own thread", () => {
  const childId = ThreadId.make(`${threadId}~a`);
  const childView = paddockThreadFacts.owner(appAtomRegistry);
  childView.publish(
    snapshot({
      threadId: "a",
      visibleTurnItems: [subagentRow("nested", "run_c1", "completed")],
      threads: new Map([
        [
          "nested",
          {
            ...child("nested", "completed", "0001"),
            parentThreadId: "a",
            model: "claude-haiku-4-5",
          } as Thread,
        ],
      ]),
    }),
    {
      thread: {
        ...child("a", "running", "0001"),
        description: "Scan the repo",
        startedAt: null,
        endedAt: null,
        openTurnId: null,
      } as Thread,
    },
  );
  const subagents = appAtomRegistry.get(
    environmentThreadDetails.threadAtom({ environmentId, threadId: childId }),
  )?.projection.subagents;
  expect(subagents?.map((subagent) => [subagent.id, subagent.model])).toEqual([
    ["nested", "claude-haiku-4-5"],
  ]);
  childView.release();
});

it("leaves a T3 environment's thread to T3's turn", () => {
  const t3Key = threadKey({
    environmentId: EnvironmentId.make("t3-env"),
    threadId: ThreadId.make("thread-1"),
  });
  expect(appAtomRegistry.get(threadTurnSubagentsAtom(t3Key))).toBeNull();
  expect(fixture.t3Turns).toEqual(["t3-env:thread-1"]);
});

it("has no subagents for an agent thread that is not open", () => {
  expect(appAtomRegistry.get(threadTurnSubagentsAtom(key))).toBeNull();
});
