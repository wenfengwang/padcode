import type { Thread } from "@paddockai/client";
import { EnvironmentId, NodeId, ThreadId, type OrchestrationV2Subagent } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  canOperateThreads: true,
  threads: new Map<string, unknown>(),
  factsKeys: [] as string[],
  sessions: [] as string[],
  stops: [] as unknown[],
  stopFails: false,
  alerts: [] as string[],
}));

vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/IconButton", () => ({
  IconButton: (props: { accessibilityLabel: string; disabled?: boolean; onPress: () => void }) => (
    <button type="button" disabled={props.disabled} onClick={props.onPress}>
      {props.accessibilityLabel}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: (title: string) => harness.alerts.push(title),
  confirm: (options: { onConfirm: () => void }) => options.onConfirm(),
}));
vi.mock("../../state/agentFiles", () => ({
  useAgentAccess: () => ({ canOperateThreads: harness.canOperateThreads }),
}));
vi.mock("../../state/threads", () => ({
  paddockThreadFacts: {
    factsAtom: (key: string) => {
      harness.factsKeys.push(key);
      return { threads: harness.threads };
    },
  },
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (facts: unknown, select: (facts: unknown) => unknown) => select(facts),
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

import { SubagentStopButton } from "./SubagentStopButton";

const environmentId = EnvironmentId.make("agt_1");

const thread = (overrides: Partial<Thread> = {}) =>
  ({
    id: "a8cb",
    kind: "subagent",
    state: "running",
    generation: 1,
    openTurnId: "trn_child",
    ...overrides,
  }) as Thread;

const subagent = (overrides: Partial<OrchestrationV2Subagent> = {}) =>
  ({
    id: NodeId.make("a8cb"),
    threadId: ThreadId.make("ses_01m9"),
    childThreadId: ThreadId.make("ses_01m9~a8cb"),
    origin: "provider_native",
    status: "running",
    title: "BG sleeper",
    prompt: "Run sleep 120",
    ...overrides,
  }) as OrchestrationV2Subagent;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function render(row: OrchestrationV2Subagent = subagent()) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(<SubagentStopButton environmentId={environmentId} subagent={row} />));
  return container;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.assign(harness, {
    canOperateThreads: true,
    threads: new Map([["a8cb", thread()]]),
    factsKeys: [],
    sessions: [],
    stops: [],
    stopFails: false,
    alerts: [],
  });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

it.each(["ses_01m9", "ses_01m9~parent"])(
  "reads the agent from %s and stops it through its owning session",
  async (parentId) => {
    const view = render(subagent({ threadId: ThreadId.make(parentId) }));
    const button = view.querySelector("button")!;
    expect(button.textContent).toBe("Stop agent BG sleeper");
    await act(async () => button.click());
    expect(harness.factsKeys).toContain(`agt_1\u0000${parentId}`);
    expect(harness.sessions).toEqual(["ses_01m9"]);
    expect(harness.stops).toEqual([{ target: { threadId: "a8cb" } }]);
    expect(harness.alerts).toEqual([]);
  },
);

it("keeps the stop in flight while the subagent still runs, so a second press sends nothing", async () => {
  const view = render();
  await act(async () => view.querySelector("button")!.click());
  const button = view.querySelector("button")!;
  expect(button.textContent).toBe("Stopping agent BG sleeper");
  expect(button.disabled).toBe(true);
  await act(async () => button.click());
  expect(harness.stops).toHaveLength(1);
});

it("names a Paddock workflow by its thread, and stops it as a whole", async () => {
  harness.threads = new Map([["wf1", thread({ id: "wf1", kind: "workflow" })]]);
  const view = render(
    subagent({
      id: NodeId.make("wf1"),
      childThreadId: ThreadId.make("ses_01m9~wf1"),
      title: "Review",
    }),
  );
  const button = view.querySelector("button")!;
  expect(button.textContent).toBe("Stop workflow Review");
  await act(async () => button.click());
  expect(harness.stops).toEqual([{ target: { threadId: "wf1" } }]);
});

it("says so when the stop was not taken, and lets it be tried again", async () => {
  harness.stopFails = true;
  const view = render();
  await act(async () => view.querySelector("button")!.click());
  expect(harness.alerts).toEqual(["Could not stop agent"]);
  const button = view.querySelector("button")!;
  expect(button.textContent).toBe("Stop agent BG sleeper");
  expect(button.disabled).toBe(false);
});

it("shows only to a user who may operate the agent's threads", () => {
  harness.canOperateThreads = false;
  expect(render().querySelector("button")).toBeNull();
});

it.each([
  ["an ended subagent", thread({ state: "completed" })],
  ["an idle subagent", thread({ state: "idle" })],
  ["one agent of a workflow", thread({ kind: "workflow_agent" })],
])("offers no Stop for %s", (_name, child) => {
  harness.threads = new Map([["a8cb", child]]);
  expect(render().querySelector("button")).toBeNull();
});

it("offers no Stop for a row whose thread the session has not reported", () => {
  harness.threads = new Map();
  expect(render().querySelector("button")).toBeNull();
});
