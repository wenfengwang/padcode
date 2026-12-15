import type { Task, Thread } from "@paddockai/client";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  createPaddockThreadFactsAtoms,
  type PaddockThreadFacts,
  paddockThreadState,
} from "./threadFacts.ts";

const AT = DateTime.makeUnsafe("2026-12-15T00:00:00.000Z");

const shell = {
  id: "ses_1",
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
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "ses_1" },
  createdAt: AT,
  updatedAt: AT,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  activeRunId: "run_2",
  deletedAt: null,
} as unknown as OrchestrationV2ThreadShell;

function item(fields: Record<string, unknown>): OrchestrationV2ProjectedTurnItem {
  return {
    item: {
      threadId: "ses_1",
      nodeId: null,
      status: "completed",
      startedAt: AT,
      completedAt: AT,
      updatedAt: AT,
      title: null,
      ...fields,
    },
  } as unknown as OrchestrationV2ProjectedTurnItem;
}

const items = [
  item({ id: "u1", type: "user_message", runId: "run_1", messageId: "msg_1", text: "first" }),
  item({
    id: "t1",
    type: "todo_list",
    runId: "run_1",
    planId: "plan_1",
    steps: [{ id: "s1", text: "step", status: "completed" }],
  }),
  item({ id: "u2", type: "user_message", runId: "run_2", messageId: "msg_2", text: "second" }),
  item({
    id: "a1",
    type: "subagent",
    runId: "run_2",
    status: "running",
    completedAt: null,
    subagentId: "thr_child",
    origin: "provider_native",
    driver: "paddock",
    providerInstanceId: "paddock",
    childThreadId: "ses_1~thr_child",
    prompt: "look",
    result: null,
  }),
];

const facts: PaddockThreadFacts = {
  visibleTurnItems: items,
  childThreads: new Map([
    ["thr_child", { id: "thr_child", model: "haiku", agentType: "Explore" } as unknown as Thread],
  ]),
  subagents: new Map([
    ["thr_child", { agentType: "Explore", model: "haiku", requestedModel: "opus" }],
  ]),
  tasks: [{ id: "task_1", threadId: "thr_child", state: "running" } as unknown as Task],
  loading: false,
  hasMore: true,
  loadingMore: false,
  error: null,
};

describe("paddock thread state", () => {
  it("projects an open thread's rows, runs, todo list and subagents", () => {
    const state = paddockThreadState(shell, facts);
    const projection = Option.getOrThrow(state.data);
    expect(state.status).toBe("live");
    expect(state.history.hasMoreHistory).toBe(true);
    expect(projection.visibleTurnItems).toHaveLength(4);
    expect(
      projection.runs.map((run) => [run.id, run.ordinal, run.userMessageId, run.status]),
    ).toEqual([
      ["run_1", 1, "msg_1", "completed"],
      ["run_2", 2, "msg_2", "running"],
    ]);
    expect(projection.plans).toMatchObject([
      { kind: "todo_list", runId: "run_1", status: "active", steps: [{ text: "step" }] },
    ]);
    expect(projection.subagents).toMatchObject([
      {
        id: "thr_child",
        runId: "run_2",
        childThreadId: "ses_1~thr_child",
        model: "haiku",
        modelSelection: { instanceId: "paddock", model: "opus" },
        agentType: "Explore",
        status: "running",
      },
    ]);
  });

  it("carries no requested model when the subagent ran on the model it was asked for", () => {
    const state = paddockThreadState(shell, {
      ...facts,
      subagents: new Map([
        ["thr_child", { agentType: "Explore", model: "haiku", requestedModel: null }],
      ]),
    });
    expect(Option.getOrThrow(state.data).subagents[0]?.modelSelection).toBeUndefined();
  });

  it("gives a listed thread its shell and no rows until it is opened", () => {
    const state = paddockThreadState(shell, null);
    expect(state.status).toBe("cached");
    expect(Option.getOrThrow(state.data).visibleTurnItems).toEqual([]);
    expect(Option.getOrThrow(state.data).thread.title).toBe("Thread");
    expect(paddockThreadState(shell, { ...facts, loading: true }).status).toBe("synchronizing");
  });
});

it("publishes only a change", () => {
  const atoms = createPaddockThreadFactsAtoms("test");
  const registry = AtomRegistry.make();
  atoms.publish(registry, "key", facts);
  const first = registry.get(atoms.factsAtom("key"));
  atoms.publish(registry, "key", {
    ...facts,
    visibleTurnItems: [...items],
    subagents: new Map([
      ["thr_child", { agentType: "Explore", model: "haiku", requestedModel: "opus" }],
    ]),
    tasks: [...facts.tasks],
  });
  expect(registry.get(atoms.factsAtom("key"))).toBe(first);
  atoms.publish(registry, "key", {
    ...facts,
    subagents: new Map([
      ["thr_child", { agentType: "Explore", model: "haiku", requestedModel: "sonnet" }],
    ]),
  });
  expect(registry.get(atoms.factsAtom("key"))?.subagents.get("thr_child")?.requestedModel).toBe(
    "sonnet",
  );
  const ended = { ...facts.tasks[0], state: "completed" } as Task;
  atoms.publish(registry, "key", { ...facts, tasks: [ended] });
  expect(registry.get(atoms.factsAtom("key"))?.tasks).toEqual([ended]);
  atoms.publish(registry, "key", { ...facts, loading: true });
  expect(registry.get(atoms.factsAtom("key"))?.loading).toBe(true);
  atoms.publish(registry, "key", null);
  expect(registry.get(atoms.factsAtom("key"))).toBeNull();
});
