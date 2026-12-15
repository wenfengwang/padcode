import type { Task, Thread } from "@paddockai/client";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { Slot, harness } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  harness: {
    facts: null as unknown,
    factsKeys: [] as string[],
    inspector: false,
    inspected: [] as unknown[],
    dispatch: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  Pressable: (props: {
    children: ReactNode;
    accessibilityLabel?: string;
    onPress?: () => void;
  }) => (
    <button aria-label={props.accessibilityLabel} onClick={props.onPress}>
      {props.children}
    </button>
  ),
  ScrollView: Slot,
  View: Slot,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { replace: (name: string, params: unknown) => ({ name, params }) },
  useNavigation: () => ({ dispatch: harness.dispatch, goBack: () => {} }),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => {} }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => harness.facts }));
vi.mock("../../state/threads", () => ({
  paddockThreadFacts: {
    factsAtom: (key: string) => {
      harness.factsKeys.push(key);
      return key;
    },
  },
}));
vi.mock("./thread-inspector-navigation", () => ({
  useOpenThreadInspector: () => (_source: unknown, target: unknown) => {
    if (!harness.inspector) return false;
    harness.inspected.push(target);
    return true;
  },
}));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Slot }));

import { ThreadBackgroundWorkSheet } from "./ThreadBackgroundWorkSheet";

const stamp = (iso: string) => ({ occurredAt: iso, recordedAt: iso });
const agent = {
  id: "agent_1",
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
    threadId: "agent_1",
    kind: "shell",
    command: "sleep 240",
    description: null,
    state: "running",
    startedAt: stamp("2026-12-14T10:02:00.000Z"),
    endedAt: null,
    output: null,
    ...edit,
  }) as unknown as Task;

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.assign(harness, {
    facts: {
      threads: new Map([[agent.id, agent]]),
      tasks: [task("task_sub"), task("task_done", { state: "completed", command: "make" })],
    },
    factsKeys: [],
    inspector: false,
    inspected: [],
  });
  harness.dispatch.mockClear();
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
});

const renderSheet = (threadId = "ses_1") =>
  act(() =>
    root.render(
      <ThreadBackgroundWorkSheet
        {...({
          route: { params: { environmentId: "agt_1", threadId } },
        } as unknown as Parameters<typeof ThreadBackgroundWorkSheet>[0])}
      />,
    ),
  );

it("lists only a subagent's own tasks on the subagent's sheet", () => {
  harness.facts = {
    threads: new Map([[agent.id, agent]]),
    tasks: [task("task_sub"), task("task_main", { threadId: "main", command: "npm test" })],
  };
  renderSheet("ses_1~agent_1");
  expect(container.textContent).toContain("sleep 240");
  expect(container.textContent).not.toContain("npm test");
  expect(container.textContent).not.toContain("BG sleeper");
});

it("lists the open thread's running subagent and the task it started, and opens the subagent", () => {
  renderSheet();
  expect(harness.factsKeys).toEqual(["agt_1\u0000ses_1"]);
  expect(container.textContent).toContain("BG sleeper");
  expect(container.textContent).toContain("sleep 240");
  expect(container.textContent).not.toContain("make");
  act(() => container.querySelector("button")!.click());
  expect(harness.dispatch).toHaveBeenCalledWith({
    name: "Thread",
    params: { environmentId: "agt_1", threadId: "ses_1~agent_1" },
  });
});

it("opens the subagent in the inspector where there is one", () => {
  harness.inspector = true;
  renderSheet();
  act(() => container.querySelector("button")!.click());
  expect(harness.inspected).toEqual([
    { type: "thread", environmentId: "agt_1", threadId: "ses_1~agent_1" },
  ]);
  expect(harness.dispatch).not.toHaveBeenCalled();
});
