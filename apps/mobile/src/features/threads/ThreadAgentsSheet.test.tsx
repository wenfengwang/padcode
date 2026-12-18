import type { Task, Thread } from "@paddockai/client";
import type { ThreadTurnSubagents } from "@t3tools/client-runtime/state/thread-subagents";
import type { OrchestrationV2Subagent } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { Slot, harness } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  harness: {
    turn: null as unknown,
    facts: null as unknown,
    canOperateThreads: true,
    sessions: [] as string[],
    stops: [] as unknown[],
    stopFails: false,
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
  useAtomValue: (atom: { readonly kind?: string }) =>
    atom.kind === "turn" ? harness.turn : atom.kind === "facts" ? harness.facts : null,
}));
vi.mock("@paddockai/react", () => ({
  usePaddock: () => ({
    session: (sessionId: string) => {
      harness.sessions.push(sessionId);
      return {
        stop: async (request: unknown) => {
          harness.stops.push(request);
          if (harness.stopFails) throw new Error("gone");
          return {};
        },
      };
    },
  }),
}));
vi.mock("../../state/threads", () => ({
  paddockThreadFacts: { factsAtom: (key: string) => ({ kind: "facts", key }) },
  threadTurnSubagentsAtom: (key: string) => ({ kind: "turn", key }),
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
vi.mock("./SubagentStopButton", () => ({ SubagentStopButton: () => null }));
vi.mock("./ThreadWorkflowGroup", () => ({
  ThreadWorkflowGroup: (props: { subagent: OrchestrationV2Subagent }) => (
    <span>{`workflow:${props.subagent.title}`}</span>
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
    options.onConfirm();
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
    stopFails: false,
    alerts: [],
    confirms: [],
  });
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

it("stops one task by its id through the thread's session", async () => {
  renderSheet({ tab: "commands" });
  await act(async () => button("Stop npm run dev")!.click());
  expect(harness.confirms).toEqual(["Stop npm run dev?"]);
  expect(harness.sessions).toEqual(["ses_1"]);
  expect(harness.stops).toEqual([{ target: { taskId: "task_dev" } }]);
  expect(button("Stopping npm run dev")?.disabled).toBe(true);
});

it("stops a subagent's own task through the session the subagent runs in", async () => {
  harness.facts = {
    threads: new Map([[backgroundAgent.id, backgroundAgent]]),
    tasks: [task("task_sub", { threadId: "agent_bg", command: "sleep 240" })],
  };
  renderSheet({ threadId: "ses_1~agent_bg", tab: "commands" });
  await act(async () => button("Stop sleep 240")!.click());
  expect(harness.sessions).toEqual(["ses_1"]);
  expect(harness.stops).toEqual([{ target: { taskId: "task_sub" } }]);
});

it("says when a task could not be stopped and lets it be stopped again", async () => {
  harness.stopFails = true;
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
});

it("offers no stop without access to operate the agent", () => {
  harness.canOperateThreads = false;
  renderSheet({ tab: "commands" });
  expect(container.textContent).toContain("npm run dev");
  expect(button("Stop all")).toBeUndefined();
  expect(button("Stop npm run dev")).toBeUndefined();
});
