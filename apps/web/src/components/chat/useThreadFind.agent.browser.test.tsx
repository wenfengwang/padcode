import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, type OrchestrationV2ProjectedTurnItem, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";

const harness = vi.hoisted(() => ({
  projection: { visibleTurnItems: [] as unknown[] },
  loadEarlier: vi.fn(async () => ({ _tag: "loaded" as const })),
}));

vi.mock("~/state/agents", async () => {
  const { Atom } = await import("effect/reactivity");
  return { isAgentAtom: () => Atom.make(true) };
});
vi.mock("~/state/entities", () => ({
  useThreadProjection: () => harness,
}));
const history = Atom.make<{
  hasMoreHistory: boolean;
  loading: boolean;
  historyCursor: string | null;
}>({ hasMoreHistory: true, loading: false, historyCursor: "turn_2" });
vi.mock("~/state/threads", () => ({
  environmentThreadDetails: { historyAtom: () => history },
  loadEarlierThreadHistory: harness.loadEarlier,
}));
vi.mock("~/state/orchestration", () => ({
  orchestrationEnvironment: { threadFind: vi.fn(), threadFindProgressive: vi.fn() },
}));

import { openThreadFindOnQuery, closeThreadFind } from "./threadFindStore";
import { useThreadFind } from "./useThreadFind";

const thread = { environmentId: EnvironmentId.make("agt_1"), threadId: ThreadId.make("ses_1") };
const message = (messageId: string, text: string) =>
  ({
    item: {
      id: `item_${messageId}`,
      type: "assistant_message",
      messageId,
      runId: "run_1",
      text,
      streaming: false,
    },
  }) as unknown as OrchestrationV2ProjectedTurnItem;

function Probe() {
  const { barProps } = useThreadFind({ thread, enabled: true });
  return (
    <p data-testid="find">
      {barProps.status ?? "ready"} {barProps.matchCount} {barProps.counting ? "counting" : "done"}
    </p>
  );
}

function findSession() {
  return {
    [Symbol.dispose]() {
      closeThreadFind();
      harness.loadEarlier.mockClear();
    },
  };
}

it("finds in an agent thread's loaded rows and reads older history while it searches", async () => {
  using _find = findSession();
  harness.projection = {
    visibleTurnItems: [message("m1", "alpha beta"), message("m2", "beta gamma beta")],
  };
  appAtomRegistry.set(history, { hasMoreHistory: true, loading: false, historyCursor: "turn_2" });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <Probe />
    </AppAtomRegistryProvider>,
  );
  await act(() => openThreadFindOnQuery(scopedThreadKey(thread), { query: "beta" }));

  await expect.element(screen.getByTestId("find")).toHaveTextContent("ready 3 counting");
  await vi.waitFor(() =>
    expect(harness.loadEarlier).toHaveBeenCalledWith(expect.anything(), thread, {}),
  );

  await act(() =>
    appAtomRegistry.set(history, { hasMoreHistory: false, loading: false, historyCursor: null }),
  );
  await expect.element(screen.getByTestId("find")).toHaveTextContent("ready 3 done");
});

it("reports a failed page as a failed search", async () => {
  using _find = findSession();
  harness.projection = { visibleTurnItems: [message("m1", "beta")] };
  harness.loadEarlier.mockResolvedValueOnce({
    _tag: "error",
    message: "Could not load history.",
  } as never);
  appAtomRegistry.set(history, { hasMoreHistory: true, loading: false, historyCursor: "turn_1" });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <Probe />
    </AppAtomRegistryProvider>,
  );
  await act(() => openThreadFindOnQuery(scopedThreadKey(thread), { query: "beta" }));

  await expect.element(screen.getByTestId("find")).toHaveTextContent("error 0 done");
  expect(harness.loadEarlier).toHaveBeenCalledOnce();
});
