import { paddockThreadState } from "@t3tools/client-runtime/agents/thread-facts";
import type { EnvironmentThread } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { describe, expect, it, vi } from "vite-plus/test";

const openThread = vi.hoisted(() => ({ atom: null as unknown }));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn() }));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: { threadAtom: () => openThread.atom },
}));

import { shouldTickStreamHaptic, threadStreamHaptics } from "./threadStreamHaptics";

const mark = (id: string, textLength: number) => ({ id, textLength });

describe("shouldTickStreamHaptic", () => {
  it("ticks for a new stream even inside the throttle window", () => {
    expect(
      shouldTickStreamHaptic({
        previous: mark("a", 40),
        latest: mark("b", 1),
        lastTickAt: 0,
        now: 10,
      }),
    ).toBe(true);
    expect(
      shouldTickStreamHaptic({ previous: null, latest: mark("a", 1), lastTickAt: 0, now: 10 }),
    ).toBe(true);
  });

  it("throttles growth of the same stream", () => {
    const growth = { previous: mark("a", 10), latest: mark("a", 20), lastTickAt: 1_000 };
    expect(shouldTickStreamHaptic({ ...growth, now: 1_200 })).toBe(false);
    expect(shouldTickStreamHaptic({ ...growth, now: 1_320 })).toBe(true);
  });

  it("stays quiet when nothing streams or the text did not grow", () => {
    expect(
      shouldTickStreamHaptic({ previous: mark("a", 10), latest: null, lastTickAt: 0, now: 5_000 }),
    ).toBe(false);
    expect(
      shouldTickStreamHaptic({
        previous: mark("a", 10),
        latest: mark("a", 10),
        lastTickAt: 0,
        now: 5_000,
      }),
    ).toBe(false);
  });
});

describe("threadStreamHaptics", () => {
  const AT = DateTime.makeUnsafe("2026-12-15T00:00:00.000Z");
  const environmentId = EnvironmentId.make("agt_1");
  const shell = {
    id: "ses_1",
    title: "Thread",
    projectId: "/home/user/workspace",
    providerInstanceId: "claude-code",
    modelSelection: { instanceId: "claude-code", model: "m" },
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "ses_1" },
    activeRunId: "trn_1",
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
    deletedAt: null,
  } as unknown as OrchestrationV2ThreadShell;
  const reply = (text: string, streaming: boolean) =>
    ({
      item: {
        id: "txt_1",
        type: "assistant_message",
        threadId: "ses_1",
        runId: "trn_1",
        nodeId: null,
        status: streaming ? "running" : "completed",
        startedAt: AT,
        completedAt: streaming ? null : AT,
        updatedAt: AT,
        title: null,
        messageId: "txt_1",
        text,
        streaming,
      },
    }) as unknown as OrchestrationV2ProjectedTurnItem;
  const agentThread = (items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>) => {
    const state = paddockThreadState(
      {
        shell,
        nodes: [],
        visibleTurnItems: items,
        threads: new Map(),
        subagents: new Map(),
        tasks: [],
        openTurnId: null,
        loading: false,
        hasMore: false,
        loadingMore: false,
        error: null,
        loadMore: async () => {},
      },
      null,
    );
    return { environmentId, projection: Option.getOrThrow(state.data) } satisfies EnvironmentThread;
  };

  it("ticks while an agent thread's reply streams in from Paddock", () => {
    const thread = Atom.make<EnvironmentThread | null>(agentThread([]));
    openThread.atom = thread;
    const registry = AtomRegistry.make();
    const unmount = registry.mount(
      threadStreamHaptics({ environmentId, threadId: ThreadId.make("ses_1") }),
    );
    registry.set(thread, agentThread([reply("Hel", true)]));
    expect(Haptics.selectionAsync).toHaveBeenCalledTimes(1);
    registry.set(thread, agentThread([reply("Hello", false)]));
    expect(Haptics.selectionAsync).toHaveBeenCalledTimes(1);
    unmount();
    registry.dispose();
  });
});
