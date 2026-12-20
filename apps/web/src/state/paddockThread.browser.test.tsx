import type { PaddockClient, SessionSnapshot } from "@paddockai/client";
import { PaddockProvider } from "@paddockai/react";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const access = vi.hoisted(() => ({ atom: null as unknown }));
vi.mock(import("./agents"), async (original) => ({
  ...(await original()),
  agentAccessAtom: (() => access.atom) as never,
}));

import "~/index.css";

import { act, render } from "../../test/render";
import { OpeningThreadState } from "../components/OpeningThreadState";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { PaddockThreadScope, usePaddockThread, usePaddockThreadOpening } from "./paddockThread";
import { updateSessionList } from "./readState";

const environmentId = EnvironmentId.make("agt_opening");
const sessionId = "ses_opening";
const stamp = "2026-12-14T10:00:00.000Z";

const snapshot = {
  id: sessionId,
  agentId: environmentId,
  externalId: null,
  harness: "claude-code",
  cwd: null,
  metadata: { title: "Opened thread" },
  config: {},
  createdAt: stamp,
  deleted: false,
  summary: {
    running: false,
    lastTurn: null,
    queued: 0,
    pendingQuestions: [],
    background: { threads: [], tasks: [] },
    turns: 0,
    turnsDurationMs: 0,
    lastActivityAt: stamp,
  },
  threads: [],
  turns: [],
  nextCursor: null,
  items: [],
  tasks: [],
  queue: [],
  markers: [],
  cursor: "c",
} as unknown as SessionSnapshot;

type Watch = "hang" | "fail" | "open";

function fakeClient(watches: Watch[], opened: SessionSnapshot) {
  const watch = vi.fn(() => {
    const next = watches.shift() ?? "hang";
    return {
      close: () => {},
      reconnect: () => {},
      async *[Symbol.asyncIterator]() {
        if (next === "fail") throw new Error("watch refused");
        if (next === "open") {
          yield { kind: "snapshot", session: opened, cursor: "c" };
          yield { kind: "synced", cursor: "c" };
        }
        await new Promise(() => {});
      },
    };
  });
  const session = {
    watch,
    history: async () => ({ turns: [], items: [], markers: [], nextCursor: null }),
  };
  return { client: { session: () => session } as unknown as PaddockClient, watch };
}

function ThreadProbe() {
  const thread = usePaddockThread();
  const opening = usePaddockThreadOpening();
  if (opening !== null) return <OpeningThreadState opening={opening} />;
  return (
    <>
      <p>{thread?.shell.title}</p>
      {thread?.shell.pinnedAt != null ? <p>Pinned</p> : null}
      {thread?.shell.snoozedUntil != null ? <p>Snoozed</p> : null}
      {thread?.canStop ? <p>Can stop</p> : null}
      {thread?.backgroundTasks.map((task) => (
        <p key={task.taskId}>Running {task.description}</p>
      ))}
    </>
  );
}

function renderThread(
  watches: Watch[],
  opened: SessionSnapshot = snapshot,
  threadId: string = sessionId,
  canOperateThreads = true,
) {
  access.atom = Atom.make({ canOperateThreads });
  const fake = fakeClient(watches, opened);
  return {
    watch: fake.watch,
    screen: render(
      <PaddockProvider client={fake.client}>
        <PaddockThreadScope
          environmentId={environmentId}
          threadId={threadId}
          missing={<p>Unavailable target</p>}
        >
          <ThreadProbe />
        </PaddockThreadScope>
      </PaddockProvider>,
    ),
  };
}

it("does not publish a watched session on another agent under the route's identity", async () => {
  await using screen = await renderThread(["open"], { ...snapshot, agentId: "agt_other" }).screen;
  await expect.element(screen.getByText("Unavailable target")).toBeVisible();
  expect(screen.getByText("Opened thread").elements()).toHaveLength(0);
});

it("shows the thread opening while its first snapshot loads", async () => {
  await using screen = await renderThread(["hang"]).screen;
  await expect.element(screen.getByText("Opening session…")).toBeVisible();
  expect(screen.getByText("Pick a session to continue").elements()).toHaveLength(0);
});

it("offers a retry when the watch fails before a snapshot, and opens the thread on retry", async () => {
  const { watch, screen: rendering } = renderThread(["fail", "open"]);
  await using screen = await rendering;
  await expect.element(screen.getByText("Connection failed")).toBeVisible();

  await screen.getByRole("button", { name: "Retry" }).click();

  await expect.element(screen.getByText("Opened thread")).toBeVisible();
  expect(watch).toHaveBeenCalledTimes(2);
});

it("places the open session by the viewer's own read state and follows it while open", async () => {
  access.atom = Atom.make({ canOperateThreads: true });
  const shared = {
    title: "Opened thread",
    pinned: stamp,
    snoozedUntil: "2999-01-01T00:00:00.000Z",
  };
  const fake = fakeClient(["open"], { ...snapshot, metadata: shared } as never);
  await using screen = await render(
    <AppAtomRegistryProvider>
      <PaddockProvider client={fake.client}>
        <PaddockThreadScope environmentId={environmentId} threadId={sessionId} missing={null}>
          <ThreadProbe />
        </PaddockThreadScope>
      </PaddockProvider>
    </AppAtomRegistryProvider>,
  );
  await expect.element(screen.getByText("Opened thread")).toBeVisible();
  expect(screen.getByText("Pinned").elements()).toHaveLength(0);
  expect(screen.getByText("Snoozed").elements()).toHaveLength(0);

  await act(() => updateSessionList(sessionId, { pinned: true, pinOrder: "n" }));
  await expect.element(screen.getByText("Pinned")).toBeVisible();
  await act(() => updateSessionList(sessionId, { snoozedUntil: "2999-01-01T00:00:00.000Z" }));
  await expect.element(screen.getByText("Snoozed")).toBeVisible();
  await act(() => updateSessionList(sessionId, { pinned: false, pinOrder: null }));
  await expect.element(screen.getByText("Pinned")).not.toBeInTheDocument();
});

it("counts a task a subagent started as the thread's background work", async () => {
  const task = {
    id: "task_sub",
    threadId: "agent_1",
    startedBy: null,
    kind: "shell",
    command: "sleep 240",
    description: null,
    state: "running",
    reason: null,
    exitCode: null,
    output: null,
    startedAt: { occurredAt: stamp, recordedAt: stamp },
    endedAt: null,
    position: "0001",
  };
  await using screen = await renderThread(["open"], { ...snapshot, tasks: [task] } as never).screen;
  await expect.element(screen.getByText("Running sleep 240")).toBeVisible();
});

const childThread = (kind: string) => ({
  id: "a8cb",
  generation: 1,
  kind,
  parentThreadId: "main",
  spawnedBy: null,
  agentType: null,
  description: "BG sleeper",
  prompt: "Run sleep 120",
  background: true,
  harnessSessionId: null,
  state: "running",
  reason: null,
  startedAt: { occurredAt: stamp, recordedAt: stamp },
  endedAt: null,
  openTurnId: "trn_child",
  model: null,
  usage: null,
  totalTokens: null,
  phases: null,
  phase: null,
  result: null,
  error: null,
  plan: null,
  position: "0002",
});

it.each([
  { kind: "subagent", canOperateThreads: true, stoppable: true },
  { kind: "workflow_agent", canOperateThreads: true, stoppable: false },
  { kind: "subagent", canOperateThreads: false, stoppable: false },
])(
  "lets a child thread view stop it only as its Stop allows ($kind, access $canOperateThreads)",
  async ({ kind, canOperateThreads, stoppable }) => {
    const opened = { ...snapshot, threads: [childThread(kind)] } as never;
    await using screen = await renderThread(
      ["open"],
      opened,
      `${sessionId}~a8cb`,
      canOperateThreads,
    ).screen;
    await expect.element(screen.getByText("BG sleeper")).toBeVisible();
    if (stoppable) await expect.element(screen.getByText("Can stop")).toBeVisible();
    else expect(screen.getByText("Can stop").elements()).toHaveLength(0);
  },
);
