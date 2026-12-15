import "~/index.css";
import type { Thread } from "@paddockai/client";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  threads: [] as unknown[],
  access: null as unknown,
  stops: [] as unknown[],
}));

vi.mock(import("../../state/paddockThread"), async (original) => ({
  ...(await original()),
  usePaddockThread: (() => ({
    session: { id: "ses_1" },
    stop: async (target: unknown) => {
      state.stops.push(target);
    },
  })) as never,
}));

vi.mock(import("../../state/paddockChildThreads"), () => ({
  usePaddockChildThreads: (() => state.threads) as never,
}));

vi.mock(import("../../state/agents"), async (original) => ({
  ...(await original()),
  agentAccessAtom: (() => state.access) as never,
}));

import { render } from "../../../test/render";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";

const environmentId = EnvironmentId.make("agt_1");
const stamp = { occurredAt: "2026-12-14T10:01:00.000Z", recordedAt: "2026-12-14T10:01:00.000Z" };

const thread = (overrides: Partial<Thread>) =>
  ({
    id: "a8cb",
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
  state.stops = [];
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

it("stops a running subagent from its Lineage row, through the session", async () => {
  setup([thread({})]);
  await using screen = await renderLineage();
  await screen.getByRole("button", { name: "Stop subagent BG sleeper" }).click({ force: true });
  await vi.waitFor(() => expect(state.stops).toEqual([{ threadId: "a8cb" }]));
});

it("stops a running workflow as a whole from its row", async () => {
  setup([thread({ id: "wf1", kind: "workflow", description: "Review" })]);
  await using screen = await renderLineage();
  await screen.getByRole("button", { name: "Stop workflow Review" }).click({ force: true });
  await vi.waitFor(() => expect(state.stops).toEqual([{ threadId: "wf1" }]));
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
