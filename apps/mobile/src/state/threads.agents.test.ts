import type { Thread } from "@paddockai/client";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "./atom-registry";
import { paddockThreadFacts, threadTurnSubagentsAtom } from "./threads";

const AT = DateTime.makeUnsafe("2026-12-15T00:00:00.000Z");
const environmentId = EnvironmentId.make("agt_1");
const threadId = ThreadId.make("ses_1");
const key = threadKey({ environmentId, threadId });

const fixture = vi.hoisted(() => ({ shells: [] as unknown[] }));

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
vi.mock("./paddockSessions", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    agentShellSnapshotAtom: Atom.family(() => Atom.make(() => ({ threads: fixture.shells }))),
  };
});

const shell = {
  id: threadId,
  createdBy: "user",
  creationSource: "web",
  projectId: "/home/user/workspace",
  title: "Thread",
  providerInstanceId: "claude-code",
  modelSelection: { instanceId: "claude-code", model: "m" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  createdAt: AT,
  updatedAt: AT,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  activeRunId: null,
  deletedAt: null,
} as unknown as OrchestrationV2ThreadShell;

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
      providerInstanceId: "paddock",
      childThreadId: `${threadId}~${id}`,
      prompt: id,
      result: null,
    },
  }) as unknown as OrchestrationV2ProjectedTurnItem;

afterEach(() => {
  paddockThreadFacts.publish(appAtomRegistry, key, null);
  fixture.shells = [];
});

it("lists an open agent thread's subagents of every turn, the running ones first", () => {
  fixture.shells = [shell];
  paddockThreadFacts.publish(appAtomRegistry, key, {
    visibleTurnItems: [
      subagentRow("early", "run_1", "completed"),
      subagentRow("bg", "run_1", "running"),
      subagentRow("late", "run_2", "running"),
    ],
    childThreads: new Map([
      ["early", child("early", "completed", "0001")],
      ["bg", child("bg", "running", "0002")],
      ["late", child("late", "running", "0003")],
    ]),
    subagents: new Map(),
    tasks: [],
    loading: false,
    hasMore: false,
    loadingMore: false,
    error: null,
  });
  const turn = appAtomRegistry.get(threadTurnSubagentsAtom(key));
  expect(turn?.subagents.map((subagent) => [subagent.id, subagent.childThreadId])).toEqual([
    ["bg", "ses_1~bg"],
    ["late", "ses_1~late"],
    ["early", "ses_1~early"],
  ]);
  expect(turn).toMatchObject({ liveCount: 2, settledCount: 1 });
});

it("has no subagents for an agent thread that is not open", () => {
  fixture.shells = [shell];
  expect(appAtomRegistry.get(threadTurnSubagentsAtom(key))).toBeNull();
});
