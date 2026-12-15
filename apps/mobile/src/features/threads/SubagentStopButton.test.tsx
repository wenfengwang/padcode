import {
  EnvironmentId,
  NodeId,
  ThreadId,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItemStatus,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  canOperateThreads: true,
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

function render(element: ReactNode) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(element));
  return container;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.canOperateThreads = true;
  harness.sessions = [];
  harness.stops = [];
  harness.stopFails = false;
  harness.alerts = [];
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

it("stops a running subagent's child thread through its session", async () => {
  const view = render(<SubagentStopButton environmentId={environmentId} subagent={subagent()} />);
  const button = view.querySelector("button")!;
  expect(button.textContent).toBe("Stop agent BG sleeper");
  await act(async () => button.click());
  expect(harness.sessions).toEqual(["ses_01m9"]);
  expect(harness.stops).toEqual([{ target: { threadId: "a8cb" } }]);
  expect(harness.alerts).toEqual([]);
});

it("stops a workflow as a whole through its thread", async () => {
  const workflow = subagent({
    childThreadId: ThreadId.make("ses_01m9~wf1"),
    workflow: { name: "Review" } as OrchestrationV2Subagent["workflow"],
  });
  const view = render(<SubagentStopButton environmentId={environmentId} subagent={workflow} />);
  const button = view.querySelector("button")!;
  expect(button.textContent).toBe("Stop workflow Review");
  await act(async () => button.click());
  expect(harness.stops).toEqual([{ target: { threadId: "wf1" } }]);
});

it("says so when the stop fails", async () => {
  harness.stopFails = true;
  const view = render(<SubagentStopButton environmentId={environmentId} subagent={subagent()} />);
  await act(async () => view.querySelector("button")!.click());
  expect(harness.alerts).toEqual(["Could not stop agent"]);
});

it("shows only to a user who may operate the agent's threads", () => {
  harness.canOperateThreads = false;
  const view = render(<SubagentStopButton environmentId={environmentId} subagent={subagent()} />);
  expect(view.querySelector("button")).toBeNull();
});

it.each<OrchestrationV2TurnItemStatus>(["completed", "idle", "failed", "interrupted"])(
  "offers no Stop for a %s subagent",
  (status) => {
    const view = render(
      <SubagentStopButton environmentId={environmentId} subagent={subagent({ status })} />,
    );
    expect(view.querySelector("button")).toBeNull();
  },
);

it("offers no Stop for a row without a child thread of the session", () => {
  const view = render(
    <SubagentStopButton
      environmentId={environmentId}
      subagent={subagent({ childThreadId: null })}
    />,
  );
  expect(view.querySelector("button")).toBeNull();
});
