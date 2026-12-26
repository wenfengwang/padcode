import "~/index.css";
import type { Thread } from "@paddockai/client";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  threads: [] as unknown[],
  access: null as unknown,
  sessions: [] as string[],
  stops: [] as unknown[],
  stopFails: false,
  toasts: [] as string[],
}));

vi.mock(import("../../state/paddockThread"), async (original) => ({
  ...(await original()),
  usePaddockThread: (() => ({ session: { id: "ses_1" } })) as never,
}));

vi.mock(import("@paddockai/react"), async (original) => ({
  ...(await original()),
  usePaddock: (() => ({
    session: (sessionId: string) => {
      state.sessions.push(sessionId);
      return {
        stop: async (request: unknown) => {
          state.stops.push(request);
          if (state.stopFails) throw new Error("gone");
          return {};
        },
      };
    },
  })) as never,
}));

vi.mock(import("../../state/paddockChildThreads"), async (original) => ({
  ...(await original()),
  usePaddockChildThreads: (() => ({ threads: state.threads })) as never,
}));

vi.mock(import("../../state/agents"), async (original) => ({
  ...(await original()),
  agentAccessAtom: (() => state.access) as never,
}));

vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: ((toast: { title: string }) => {
        state.toasts.push(toast.title);
        return "toast";
      }) as never,
    },
  };
});

import { render } from "../../../test/render";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";

const environmentId = EnvironmentId.make("agt_1");
const stamp = { occurredAt: "2026-12-14T10:01:00.000Z", recordedAt: "2026-12-14T10:01:00.000Z" };

const thread = (overrides: Partial<Thread>) =>
  ({
    id: "a8cb",
    generation: 1,
    kind: "subagent",
    parentThreadId: "main",
    agentType: "general-purpose",
    description: "BG sleeper",
    prompt: "Run sleep 120",
    state: "running",
    startedAt: stamp,
    endedAt: null,
    openTurnId: "trn_child",
    model: null,
    totalTokens: null,
    position: "0002",
    ...overrides,
  }) as Thread;

function setup(threads: ReadonlyArray<Thread>, canOperateThreads = true) {
  state.threads = [...threads];
  state.access = Atom.make({ canOperateThreads });
  state.sessions = [];
  state.stops = [];
  state.stopFails = false;
  state.toasts = [];
}

const renderLineage = () =>
  render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={ThreadId.make("ses_1")}
      showLineage
      showSideChats={false}
    />,
    { router: "/agt_1/ses_1" },
  );

it("stops a running subagent from its Lineage row through the session, once", async () => {
  setup([thread({})]);
  await using screen = await renderLineage();
  const stop = screen.getByRole("button", { name: "Stop subagent BG sleeper" });
  await stop.click({ force: true });
  await vi.waitFor(() => expect(state.stops).toEqual([{ target: { threadId: "a8cb" } }]));
  expect(state.sessions).toEqual(["ses_1"]);
  // The subagent still runs, so its stop stays in flight and a second press sends nothing.
  await expect.element(stop).toBeDisabled();
  expect(state.stops).toHaveLength(1);
});

it("stops a running workflow as a whole from its row", async () => {
  setup([thread({ id: "wf1", kind: "workflow", description: "Review" })]);
  await using screen = await renderLineage();
  await screen.getByRole("button", { name: "Stop workflow Review" }).click({ force: true });
  await vi.waitFor(() => expect(state.stops).toEqual([{ target: { threadId: "wf1" } }]));
});

it("says so when the stop was not taken, and lets it be tried again", async () => {
  setup([thread({})]);
  state.stopFails = true;
  await using screen = await renderLineage();
  const stop = screen.getByRole("button", { name: "Stop subagent BG sleeper" });
  await stop.click({ force: true });
  await vi.waitFor(() => expect(state.toasts).toEqual(["Could not stop subagent"]));
  await expect.element(stop).toBeEnabled();
});

it("offers no Stop for an ended agent or to a user who may not operate threads", async () => {
  setup([thread({ id: "done", description: "Finished", state: "completed", endedAt: stamp })]);
  {
    await using screen = await renderLineage();
    await expect.element(screen.getByText("Lineage")).toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: /^Stop subagent/ }))
      .not.toBeInTheDocument();
  }
  setup([thread({})], false);
  await using screen = await renderLineage();
  await expect
    .element(screen.getByRole("button", { name: "Stop subagent BG sleeper" }))
    .not.toBeInTheDocument();
});
