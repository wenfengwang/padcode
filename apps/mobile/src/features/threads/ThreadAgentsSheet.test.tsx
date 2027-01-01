import type { Task, Thread } from "@paddockai/client";
import type { ThreadTurnSubagents } from "@t3tools/client-runtime/state/thread-subagents";
import { paddockWorkflowSubagent } from "@t3tools/client-runtime/paddock-child-threads";
import { PADDOCK_DRIVER } from "@t3tools/client-runtime/provider-clients";
import { ProviderDriverKind, ThreadId, type OrchestrationV2Subagent } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { Slot, harness } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  harness: {
    turn: null as ThreadTurnSubagents | null,
    facts: null as unknown,
    canOperateThreads: true,
    sessions: [] as string[],
    stops: [] as unknown[],
    stop: vi.fn<() => Promise<void>>(),
    confirm: vi.fn<(onConfirm: () => void) => void>(),
    alerts: [] as string[],
    confirms: [] as string[],
    dispatch: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  Pressable: (props: { children: ReactNode; onPress?: () => void }) => (
    <div onClick={props.onPress}>{props.children}</div>
  ),
  ScrollView: Slot,
  View: Slot,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { replace: (name: string, params: unknown) => ({ name, params }) },
  useIsFocused: () => true,
  useNavigation: () => ({ dispatch: harness.dispatch, goBack: () => {} }),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => {} }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (
    atom: { readonly kind?: string; readonly target?: string },
    select?: (value: unknown) => unknown,
  ) => {
    const value =
      atom.kind === "turn"
        ? { turn: harness.turn, subagents: harness.turn?.subagents ?? [] }
        : atom.kind === "facts"
          ? harness.facts
          : (atom.target ?? null);
    return select ? select(value) : value;
  },
}));
vi.mock("@paddockai/react", () => ({
  SessionScope: Slot,
  useThreadList: () => ({
    items: [],
    loading: false,
    loadingMore: false,
    hasMore: false,
    error: null,
    loadMore: async () => {},
  }),
  usePaddock: () => ({
    session: (sessionId: string) => {
      harness.sessions.push(sessionId);
      return {
        stop: async (request: unknown) => {
          harness.stops.push(request);
          return harness.stop();
        },
      };
    },
  }),
}));
vi.mock("../../state/threads", () => ({
  paddockThreadFacts: { factsAtom: (key: string) => ({ kind: "facts", key }) },
  threadAgentsAtom: (key: string) => ({ kind: "turn", key }),
}));
vi.mock("../../state/agentFiles", () => ({
  useAgentAccess: () => ({ canOperateThreads: harness.canOperateThreads }),
}));
vi.mock("./thread-inspector-navigation", () => ({ useOpenThreadInspector: () => () => false }));
vi.mock("./use-visible-second-clock", () => ({ useVisibleSecondClock: () => 0 }));
vi.mock("./SubagentRow", () => ({
  SubagentRow: (props: { subagent: OrchestrationV2Subagent }) => (
    <span>{`agent:${props.subagent.title}`}</span>
  ),
}));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => null,
  useThreadShell: (ref: { threadId: string } | null) =>
    ref?.threadId === "ses_1" || ref?.threadId === "listed" ? ref : null,
}));
vi.mock("../../state/paddockSessions", () => ({
  agentSessionTargetAtom: (environmentId: string, sessionId: string) => ({
    target: environmentId === "agt_1" && sessionId === "ses_1" ? "available" : "missing",
  }),
}));
vi.mock("../../components/ui/ListSection", () => ({ ListSection: Slot }));
vi.mock("../../components/ui/ListRowLayout", () => ({ ListRowLayout: () => null }));
vi.mock("../../components/ui/Chip", () => ({
  Chip: (props: { label: string; onPress: () => void }) => (
    <button onClick={props.onPress}>{props.label}</button>
  ),
}));
vi.mock("../../components/ui/RowPressable", () => ({
  RowPressable: (props: { accessibilityLabel: string; disabled: boolean; onPress: () => void }) => (
    <button disabled={props.disabled} onClick={props.onPress}>
      {props.accessibilityLabel}
    </button>
  ),
}));
vi.mock("../../components/ui/SheetHeader", () => ({
  SheetHeader: (props: { title: string }) => <h1>{props.title}</h1>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Slot }));
vi.mock("../../components/ui/SegmentedControl", () => ({
  SegmentedControl: (props: {
    options: ReadonlyArray<{ value: string; label: string }>;
    selected: string;
    onSelect: (value: string) => void;
  }) => (
    <div role="tablist">
      {props.options.map((option) => (
        <button
          key={option.value}
          role="tab"
          aria-selected={option.value === props.selected}
          onClick={() => props.onSelect(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: { label: string; disabled?: boolean; onPress: () => void }) => (
    <button disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../../components/ui/IconButton", () => ({
  IconButton: (props: { accessibilityLabel: string; disabled?: boolean; onPress: () => void }) => (
    <button disabled={props.disabled} onClick={props.onPress}>
      {props.accessibilityLabel}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: (title: string) => harness.alerts.push(title),
  confirm: (options: { title: string; onConfirm: () => void }) => {
    harness.confirms.push(options.title);
    harness.confirm(options.onConfirm);
  },
}));

import { ThreadAgentsSheet, type ThreadAgentsTab } from "./ThreadAgentsSheet";

const stamp = (iso: string) => ({ occurredAt: iso, recordedAt: iso });
const time = (iso: string) => DateTime.makeUnsafe(iso);
const backgroundAgent = {
  id: "agent_bg",
  kind: "subagent",
  parentThreadId: "main",
  agentType: "general-purpose",
  description: "BG sleeper",
  prompt: "Run sleep 120",
  background: true,
  state: "running",
  startedAt: stamp("2026-12-14T10:01:00.000Z"),
  endedAt: null,
  position: "0002",
} as unknown as Thread;
const task = (id: string, edit: Partial<Task> = {}) =>
  ({
    id,
    threadId: "main",
    kind: "shell",
    command: `run ${id}`,
    description: null,
    state: "running",
    startedAt: stamp("2026-12-14T10:02:00.000Z"),
    endedAt: null,
    output: null,
    ...edit,
  }) as unknown as Task;
const subagent = (id: string, title: string, status: OrchestrationV2Subagent["status"]) =>
  ({
    id,
    threadId: "ses_1",
    childThreadId: `ses_1~${id}`,
    title,
    prompt: title,
    model: null,
    status,
    result: null,
    startedAt: time("2026-12-14T10:01:00.000Z"),
    completedAt: status === "running" ? null : time("2026-12-14T10:03:00.000Z"),
    updatedAt: time("2026-12-14T10:03:00.000Z"),
  }) as unknown as OrchestrationV2Subagent;
const turn = (subagents: ReadonlyArray<OrchestrationV2Subagent>): ThreadTurnSubagents => ({
  runId: null,
  turnActive: false,
  latestTurn: true,
  subagents,
  liveCount: subagents.filter((row) => row.status === "running").length,
  settledCount: subagents.filter((row) => row.status !== "running").length,
});

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.assign(harness, {
    turn: turn([
      subagent("agent_bg", "BG sleeper", "running"),
      subagent("a2", "Lint", "completed"),
    ]),
    facts: {
      threads: new Map([[backgroundAgent.id, backgroundAgent]]),
      tasks: [
        task("task_dev", { command: "npm run dev" }),
        task("task_watch", { kind: "monitor", command: "watch logs" }),
        task("task_done", { state: "completed", command: "make" }),
      ],
    },
    canOperateThreads: true,
    sessions: [],
    stops: [],
    alerts: [],
    confirms: [],
  });
  harness.stop.mockReset().mockResolvedValue(undefined);
  harness.confirm.mockReset().mockImplementation((confirm) => confirm());
  harness.dispatch.mockClear();
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
});

const renderSheet = (params: { threadId?: string; tab?: ThreadAgentsTab } = {}) =>
  act(() =>
    root.render(
      <ThreadAgentsSheet
        {...({
          route: {
            params: {
              environmentId: "agt_1",
              threadId: params.threadId ?? "ses_1",
              ...(params.tab === undefined ? {} : { tab: params.tab }),
            },
          },
        } as unknown as Parameters<typeof ThreadAgentsSheet>[0])}
      />,
    ),
  );
const tabs = () =>
  Array.from(container.querySelectorAll<HTMLButtonElement>("[role=tab]")).map((tab) => ({
    label: tab.textContent,
    selected: tab.getAttribute("aria-selected") === "true",
  }));
const button = (label: string) =>
  Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
    (candidate) => candidate.textContent === label,
  );

it("opens on the tab it is given, with a count on each tab", () => {
  renderSheet({ tab: "commands" });
  expect(container.querySelector("h1")?.textContent).toBe("Agents and commands");
  expect(tabs()).toEqual([
    { label: "Agents · 2", selected: false },
    { label: "Commands · 2", selected: true },
  ]);
  expect(container.textContent).toContain("npm run dev");
  expect(container.textContent).not.toContain("agent:");

  act(() => root.unmount());
  root = createRoot(container);
  renderSheet({ tab: "agents" });
  expect(tabs().find((tab) => tab.selected)?.label).toBe("Agents · 2");
});

it("opens without a tab on one that has running work, agents first", () => {
  renderSheet();
  expect(tabs().find((tab) => tab.selected)?.label).toBe("Agents · 2");

  act(() => root.unmount());
  root = createRoot(container);
  harness.turn = turn([subagent("a2", "Lint", "completed")]);
  harness.facts = { threads: new Map(), tasks: [task("task_dev", { command: "npm run dev" })] };
  renderSheet();
  expect(tabs().find((tab) => tab.selected)?.label).toBe("Commands · 1");

  act(() => root.unmount());
  root = createRoot(container);
  harness.facts = { threads: new Map(), tasks: [] };
  renderSheet();
  expect(tabs().find((tab) => tab.selected)?.label).toBe("Agents · 1");
});

it("lists each subagent once, on the Agents tab, and only running tasks with their kind on Commands", () => {
  renderSheet({ tab: "agents" });
  expect(container.textContent?.match(/agent:BG sleeper/g)).toHaveLength(1);
  expect(container.textContent).toContain("agent:Lint");
  expect(container.textContent).not.toContain("npm run dev");

  act(() => button("Commands · 2")!.click());
  const text = container.textContent ?? "";
  expect(text).not.toContain("BG sleeper");
  expect(text).toContain("npm run devCommand");
  expect(text).toContain("watch logsMonitor");
  expect(text).not.toContain("make");
});

it("shows a short empty state on an empty tab", () => {
  harness.turn = null;
  harness.facts = { threads: new Map(), tasks: [] };
  renderSheet({ tab: "agents" });
  expect(container.textContent).toContain("No agents in this turn.");
  act(() => button("Commands · 0")!.click());
  expect(container.textContent).toContain("Nothing running in the background.");
  expect(button("Stop all")).toBeUndefined();
});

it.each(["main", "parent"])("opens members and scopes Stop all on %s", async (parentThreadId) => {
  const workflow = {
    ...backgroundAgent,
    id: "wf",
    kind: "workflow",
    parentThreadId,
    spawnedBy: null,
    result: null,
  } as const;
  const members = ["planner", "builder"].map((id) => ({
    ...workflow,
    id,
    description: id,
    kind: "workflow_agent" as const,
    parentThreadId: "wf",
  }));
  const threadId = parentThreadId === "main" ? "ses_1" : "ses_1~parent";
  harness.canOperateThreads = false;
  harness.turn = turn([paddockWorkflowSubagent("ses_1", "claude-code", workflow, members)]);
  harness.facts = {
    threads: new Map([workflow, ...members].map((thread) => [thread.id, thread])),
    tasks: [task("main-task"), task("parent-task", { threadId: "parent" })],
  };
  renderSheet({ threadId });
  expect(button("Stop all")).toBeUndefined();
  act(() => button("0/2 Agents")!.click());
  for (const member of members) act(() => button(`${member.id}, Working`)!.click());
  expect(harness.dispatch.mock.calls.map(([action]) => action.params)).toEqual([
    { environmentId: "agt_1", threadId: "ses_1~planner" },
    { environmentId: "agt_1", threadId: "ses_1~builder" },
  ]);

  harness.canOperateThreads = true;
  renderSheet({ threadId });
  await act(async () => button("Stop all")!.click());
  expect(harness.stops).toEqual([
    ...(parentThreadId === "main"
      ? [{ target: { threadId: "wf" } }, { target: { taskId: "main-task" } }]
      : []),
    { target: { taskId: "parent-task" } },
  ]);
});

it("keeps unavailable workflow targets disabled and requires the actual shell outside Paddock", () => {
  const workflow = {
    ...subagent("wf", "workflow", "running"),
    driver: PADDOCK_DRIVER,
    workflow: {
      phases: [],
      agents: ["ses_2~child", "listed", null].map((id, index) => ({
        index,
        label: `member ${index}`,
        state: "running" as const,
        ...(id === null ? {} : { childThreadId: ThreadId.make(id) }),
      })),
    },
  };
  harness.turn = turn([workflow]);
  renderSheet();
  act(() => button("0/3 Agents")!.click());
  const disabled = () => [0, 1, 2].map((i) => button(`member ${i}, Working`)!.disabled);
  expect(disabled()).toEqual([true, true, true]);
  harness.turn = turn([{ ...workflow, threadId: ThreadId.make("ses_2") }]);
  renderSheet({ threadId: "ses_2" });
  expect(disabled()).toEqual([true, true, true]);
  harness.turn = turn([{ ...workflow, driver: ProviderDriverKind.make("claudeAgent") }]);
  renderSheet();
  expect(disabled()).toEqual([true, false, true]);
});

it("stops one task by its id through the thread's session", async () => {
  renderSheet({ tab: "commands" });
  await act(async () => button("Stop npm run dev")!.click());
  expect(harness.confirms).toEqual(["Stop npm run dev?"]);
  expect(harness.sessions).toEqual(["ses_1"]);
  expect(harness.stops).toEqual([{ target: { taskId: "task_dev" } }]);
  expect(button("Stopping npm run dev")?.disabled).toBe(true);
});

it("allows Stop all to retry a child's individual stop after the acceptance window", async () => {
  vi.useFakeTimers({ now: 0 });
  try {
    harness.facts = {
      threads: new Map([[backgroundAgent.id, backgroundAgent]]),
      tasks: [task("task_sub", { threadId: "agent_bg", command: "sleep 240" })],
    };
    renderSheet({ threadId: "ses_1~agent_bg", tab: "commands" });
    await act(async () => button("Stop sleep 240")!.click());
    expect(harness.sessions).toEqual(["ses_1"]);
    expect(harness.stops).toEqual([{ target: { taskId: "task_sub" } }]);
    act(() => {
      vi.advanceTimersByTime(9_999);
    });
    expect(button("Stopping...")?.disabled).toBe(true);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    await act(async () => button("Stop all")!.click());
    expect(harness.sessions).toEqual(["ses_1", "ses_1"]);
    expect(harness.stops[1]).toEqual({ target: { taskId: "task_sub" } });
    act(() => {
      vi.runAllTimers();
    });
  } finally {
    vi.useRealTimers();
  }
});

it("says when a task could not be stopped and lets it be stopped again", async () => {
  harness.stop.mockRejectedValueOnce(new Error("gone"));
  renderSheet({ tab: "commands" });
  await act(async () => button("Stop npm run dev")!.click());
  expect(harness.alerts).toEqual(["Could not stop npm run dev"]);
  expect(button("Stop npm run dev")?.disabled).toBe(false);
});

it("stops every running background item with Stop all: subagents by thread, the rest by task", async () => {
  renderSheet({ tab: "agents" });
  await act(async () => button("Stop all")!.click());
  expect(harness.confirms).toEqual(["Stop all background work?"]);
  expect(harness.stops).toEqual([
    { target: { threadId: "agent_bg" } },
    { target: { taskId: "task_dev" } },
    { target: { taskId: "task_watch" } },
  ]);
  expect(button("Stopping...")?.disabled).toBe(true);
  expect(button("Stopping agent BG sleeper")?.disabled).toBe(true);
});

it("does not resend an individual stop through Stop all, and keeps a total failure retryable", async () => {
  renderSheet();
  harness.stop.mockRejectedValue(new Error("gone"));
  await act(async () => button("Stop all")!.click());
  expect(harness.alerts).toEqual(["Could not stop background work"]);
  harness.stop.mockResolvedValue(undefined);
  await act(async () => button("Stop agent BG sleeper")!.click());
  await act(async () => button("Retry")!.click());
  expect(harness.stops.slice(3)).toEqual([
    { target: { threadId: "agent_bg" } },
    { target: { taskId: "task_dev" } },
    { target: { taskId: "task_watch" } },
  ]);
});

it("protects an unanswered stop after an early failure, then retries just the failed agent", async () => {
  const pending = Promise.withResolvers<void>();
  harness.stop.mockRejectedValueOnce(new Error("gone")).mockReturnValueOnce(pending.promise);
  renderSheet({ tab: "commands" });
  const stopAll = button("Stop all")!;
  await act(async () => stopAll.click());
  await act(async () => stopAll.click());
  expect(harness.stops).toHaveLength(3);
  expect(stopAll.disabled).toBe(true);
  expect(button("Stopping npm run dev")?.disabled).toBe(true);
  expect(button("Stopping watch logs")?.disabled).toBe(true);
  await act(async () => pending.resolve());
  expect(harness.alerts).toEqual(["Could not stop 1 of 3: BG sleeper"]);
  await act(async () => button("Retry")!.click());
  expect(harness.confirms.at(-1)).toBe("Stop BG sleeper?");
  expect(harness.stops.slice(3)).toEqual([{ target: { threadId: "agent_bg" } }]);
  expect(stopAll.disabled).toBe(true);
});

it("restricts a delayed confirmation to work still listed in the same authorized thread", async () => {
  harness.confirm.mockImplementation(() => {});
  renderSheet();
  act(() => button("Stop all")!.click());
  harness.facts = { threads: new Map(), tasks: [task("task_watch"), task("new")] };
  renderSheet();
  const confirm = harness.confirm.mock.calls[0]![0];
  await act(async () => {
    confirm();
    confirm();
  });
  expect(harness.stops).toEqual([{ target: { taskId: "task_watch" } }]);

  renderSheet({ threadId: "ses_2" });
  act(() => button("Stop all")!.click());
  renderSheet();
  await act(async () => harness.confirm.mock.calls[1]![0]());
  expect(harness.sessions).toEqual(["ses_1"]);

  renderSheet({ threadId: "ses_2" });
  act(() => button("Stop all")!.click());
  harness.canOperateThreads = false;
  renderSheet({ threadId: "ses_2" });
  await act(async () => harness.confirm.mock.calls[2]![0]());
  expect(harness.sessions).toEqual(["ses_1"]);
});

it("offers no stop without access to operate the agent", () => {
  harness.canOperateThreads = false;
  renderSheet({ tab: "commands" });
  expect(container.textContent).toContain("npm run dev");
  expect(button("Stop all")).toBeUndefined();
  expect(button("Stop npm run dev")).toBeUndefined();
});
