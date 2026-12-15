import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import type { ThreadFeedActivity } from "../../lib/threadActivity";

const { passthrough, projections } = vi.hoisted(() => ({
  passthrough: (props: { children?: ReactNode }) => props.children ?? null,
  projections: new Map<string, ReadonlyArray<{ readonly id: string; readonly model: string }>>(),
}));

vi.mock("react-native", () => ({ Pressable: passthrough, View: passthrough }));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: () => ({}) },
  useNavigation: () => ({ dispatch: () => {} }),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: { readonly key?: string }, select?: (value: unknown) => unknown) => {
    const value =
      atom.key === undefined
        ? null
        : { projection: { subagents: projections.get(atom.key) ?? [] } };
    return select ? select(value) : value;
  },
}));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: {
    threadAtom: (ref: { readonly threadId: string }) => ({ key: ref.threadId }),
  },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { configValueAtom: () => ({}) },
}));
vi.mock("../../state/entities", () => ({ useServerConfigs: () => new Map() }));
vi.mock("../../components/ui/AppText", () => ({ AppText: passthrough }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ProviderIcon", () => ({
  ProviderIcon: () => null,
  ProviderInstanceIcon: () => null,
}));
vi.mock("./work-log-layout", () => ({ WorkLogBlock: passthrough }));
vi.mock("./thread-inspector-navigation", () => ({ useOpenThreadInspector: () => () => false }));
vi.mock("./use-visible-second-clock", () => ({ useVisibleSecondClock: () => 0 }));
vi.mock("./SubagentRow", () => ({
  SubagentRow: (props: { readonly subagent: { readonly model: string | null } }) => (
    <span>{props.subagent.model ?? "Not reported"}</span>
  ),
}));

import { ThreadSubagentGroup } from "./thread-subagent-group";

const session = ThreadId.make("ses_1");
const nestedRow = {
  id: "row-nested",
  projectedItem: {
    item: {
      id: "item-nested",
      type: "subagent",
      threadId: session,
      subagentId: "nested",
      childThreadId: "ses_1~nested",
      status: "completed",
      startedAt: null,
      completedAt: null,
      result: null,
      driver: "paddock",
      providerInstanceId: "paddock",
    },
  },
} as unknown as ThreadFeedActivity;

let root: ReturnType<typeof createRoot> | null = null;

afterEach(() => {
  act(() => root?.unmount());
  projections.clear();
});

function renderedText(threadId: string): string {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  root = createRoot(container);
  act(() =>
    root!.render(
      <ThreadSubagentGroup
        activities={[nestedRow]}
        environmentId={EnvironmentId.make("agt_1")}
        threadId={ThreadId.make(threadId)}
        anchorKey="anchor"
        expandedRows={{}}
        iconSubtleColor="#000"
        onToggleRow={() => {}}
      />,
    ),
  );
  return container.textContent ?? "";
}

it("names a nested subagent's model from the projection of the thread the feed shows", () => {
  projections.set("ses_1~a", [{ id: "nested", model: "claude-haiku-4-5" }]);
  expect(renderedText("ses_1~a")).toContain("claude-haiku-4-5");
});

it("reads the session's projection on the session's own screen", () => {
  projections.set("ses_1", [{ id: "nested", model: "claude-sonnet-5" }]);
  projections.set("ses_1~a", [{ id: "nested", model: "claude-haiku-4-5" }]);
  expect(renderedText("ses_1")).toContain("claude-sonnet-5");
});
