import { RegistryContext } from "@effect/atom-react";
import type { PaddockClient, Thread } from "@paddockai/client";
import { PaddockProvider, SessionScope } from "@paddockai/react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import { usePaddockThreadTimeline, usePublishPaddockThreadFacts } from "../../state/paddockThread";
import { ThreadAgentsSheet } from "./ThreadAgentsSheet";

const { Slot } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("react-native", () => ({ Pressable: Slot, ScrollView: Slot, View: Slot }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: () => {} }) }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("expo-constants", () => ({ default: { expoConfig: {} } }));
vi.mock("../../state/shell", () => ({ environmentShell: {} }));
vi.mock("../../state/agents", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    agentListAtom: Atom.make({ isReady: true, entries: new Map([["agt_1", {}]]) }),
    agentConnectionPhaseAtom: Atom.family(() => Atom.make("connected")),
  };
});
vi.mock("../../state/paddockSessions", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    agentShellSnapshotAtom: Atom.family(() => Atom.make(null)),
    agentSessionTargetAtom: () => Atom.make("available"),
  };
});
vi.mock("../../state/agentFiles", () => ({
  useAgentAccess: () => ({ canOperateThreads: false }),
}));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => null,
  useThreadShell: () => null,
}));
vi.mock("./useOpenSubagentThread", () => ({ useOpenSubagentThread: () => () => {} }));
vi.mock("./use-visible-second-clock", () => ({ useVisibleSecondClock: () => 0 }));
vi.mock("./SubagentRow", () => ({ SubagentRow: () => null }));
vi.mock("./SubagentStopButton", () => ({ SubagentStopButton: () => null }));
vi.mock("../../components/ui/ListSection", () => ({
  ListSection: ({ children }: { children?: ReactNode }) => <section>{children}</section>,
}));
vi.mock("../../components/ui/ListRowLayout", () => ({
  ListRowLayout: (props: { label: string }) => <h2>{props.label}</h2>,
}));
vi.mock("../../components/ui/Chip", () => ({
  Chip: (props: { label: string }) => <i>{props.label}</i>,
}));
vi.mock("../../components/ui/RowPressable", () => ({ RowPressable: Slot }));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
}));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Slot }));
vi.mock("../../components/ui/SegmentedControl", () => ({ SegmentedControl: () => null }));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: { label: string; onPress: () => void }) => (
    <button onClick={props.onPress}>{props.label}</button>
  ),
}));
vi.mock("../../components/ui/IconButton", () => ({ IconButton: () => null }));
vi.mock("../../components/ui/Dialog", () => ({}));

const PAGE = 20;
const at = { occurredAt: "2027-01-01T10:00:00.000Z", recordedAt: "2027-01-01T10:00:00.000Z" };
const place = (n: number) => String(n).padStart(6, "0");

function thread(id: string, position: number, fields: Partial<Thread> = {}) {
  const state = fields.state ?? "completed";
  return {
    id,
    generation: 1,
    kind: "subagent",
    parentThreadId: "main",
    spawnedBy: null,
    agentType: null,
    description: id,
    prompt: null,
    background: true,
    harnessSessionId: null,
    state,
    reason: null,
    startedAt: at,
    endedAt: state === "running" ? null : at,
    openTurnId: null,
    model: null,
    usage: null,
    totalTokens: null,
    phases: null,
    phase: null,
    result: null,
    error: null,
    plan: null,
    position: place(position),
    ...fields,
  } as Thread;
}
const main = thread("main", 0, { kind: "main", parentThreadId: null, state: "idle" });
const workflow = (id: string, position: number, parentThreadId = "main") =>
  thread(id, position, { kind: "workflow", state: "running", reason: null, parentThreadId });
const members = (of: string, from: number, count: number, done: number) =>
  Array.from({ length: count }, (_, n) =>
    thread(`${of}_${n}`, from + n, {
      kind: "workflow_agent",
      parentThreadId: of,
      state: n < done ? "completed" : "running",
    }),
  );
const unrelated = (from: number, count: number) =>
  Array.from({ length: count }, (_, n) => thread(`other_${n}`, from + n));

const settle = (ms = 30) => act(() => vi.advanceTimersByTimeAsync(ms));

/** A session whose snapshot holds only its open child threads, as Paddock's does. */
function session(id: string, children: readonly Thread[]) {
  const updates: unknown[] = [];
  const watches: unknown[] = [];
  const pages: (string | null)[] = [];
  let wake = () => {};
  let busy = 0;
  const server = {
    id,
    pages,
    watches,
    fails: false,
    /** Set to hold each page until it is called. */
    gate: null as (() => Promise<void>) | null,
    push: async (...next: unknown[]) => {
      updates.push(...next);
      wake();
      await settle();
    },
    snapshot: () => ({
      kind: "snapshot",
      cursor: "c0",
      session: {
        id,
        agentId: "agt_1",
        externalId: null,
        harness: "claude-code",
        cwd: null,
        metadata: {},
        config: {},
        createdAt: at.occurredAt,
        deleted: false,
        summary: {
          running: false,
          lastTurn: null,
          queued: 0,
          pendingQuestions: [],
          background: [],
          turns: 0,
          turnsDurationMs: 0,
          lastActivityAt: at.occurredAt,
        },
        live: null,
        threads: [main, ...children.filter((child) => child.state === "running")],
        turns: [],
        items: [],
        queue: [],
        tasks: [],
        markers: [],
        nextCursor: null,
      },
    }),
    handle: {
      id,
      threads: async ({ cursor = null }: { cursor?: string | null }) => {
        pages.push(cursor);
        expect(++busy).toBe(1);
        await server.gate?.();
        busy--;
        if (server.fails) throw new Error("offline");
        const older = children
          .filter((child) => cursor === null || child.position < cursor)
          .sort((a, b) => (a.position < b.position ? 1 : -1));
        const data = older.slice(0, PAGE);
        return { data, nextCursor: older.length > PAGE ? data.at(-1)!.position : null };
      },
      watch: (from: unknown) => {
        watches.push(from);
        const connection = { open: true };
        return {
          state: "open",
          cursor: "c0",
          close: () => {
            connection.open = false;
            wake();
          },
          reconnect: () => {},
          async *[Symbol.asyncIterator]() {
            while (connection.open) {
              if (updates.length > 0) yield updates.shift();
              else await new Promise<void>((resolve) => (wake = resolve));
            }
          },
        };
      },
    },
  };
  return server;
}
type Server = ReturnType<typeof session>;

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
let seen: string[];
let observer: MutationObserver;

function Route() {
  const timeline = usePaddockThreadTimeline();
  usePublishPaddockThreadFacts(timeline, { liveModel: null, pullRequestStatuses: [] });
  return timeline.sources;
}

const client = (servers: readonly Server[]) =>
  ({
    session: (id: string) => servers.find((server) => server.id === id)!.handle,
  }) as unknown as PaddockClient;

const show = (paddock: PaddockClient, id: string | null, sheet = true) =>
  act(async () =>
    root.render(
      <RegistryContext value={appAtomRegistry}>
        <PaddockProvider client={paddock}>
          {id === null ? null : (
            <SessionScope key={id} sessionId={id}>
              <Route />
            </SessionScope>
          )}
          {id !== null && sheet ? (
            <ThreadAgentsSheet
              {...({
                route: {
                  params: {
                    environmentId: EnvironmentId.make("agt_1"),
                    threadId: ThreadId.make(id),
                    tab: "agents",
                  },
                },
              } as unknown as Parameters<typeof ThreadAgentsSheet>[0])}
            />
          ) : null}
        </PaddockProvider>
      </RegistryContext>,
    ),
  );

async function open(server: Server) {
  const paddock = client([server]);
  await show(paddock, server.id);
  await server.push(server.snapshot(), { kind: "synced", cursor: "c0" });
  return paddock;
}

const groups = () =>
  Object.fromEntries(
    Array.from(container.querySelectorAll("section"), (group) => [
      group.querySelector("h2")?.textContent,
      Array.from(group.querySelectorAll("i, p"), (line) => line.textContent),
    ]),
  );

beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  seen = [];
  observer = new MutationObserver(() => {
    for (const ratio of container.textContent?.match(/\d+\/\d+/g) ?? []) seen.push(ratio);
  });
  observer.observe(container, { childList: true, characterData: true, subtree: true });
});
afterEach(async () => {
  await act(async () => root.unmount());
  observer.disconnect();
  vi.useRealTimers();
});

it("counts a workflow's ended members that later pages hold", async () => {
  const server = session("ses_1", [workflow("wf", 1), ...members("wf", 2, 60, 30)]);
  await open(server);
  await settle(100);
  expect(groups()).toEqual({ wf: ["30/60 Agents"] });
  expect(new Set(seen)).toEqual(new Set(["30/60"]));
  expect(server.pages).toHaveLength(4);
});

it("counts only a workflow's own members among unrelated, other and nested ones", async () => {
  const server = session("ses_1", [
    workflow("wf", 1),
    ...members("wf", 2, 12, 6),
    workflow("second", 20),
    ...members("second", 21, 3, 1),
    workflow("nested", 30, "wf_11"),
    ...members("nested", 31, 4, 2),
    ...unrelated(40, 50),
  ]);
  await open(server);
  await settle(100);
  expect(groups()).toEqual({ wf: ["6/12 Agents"], second: ["1/3 Agents"] });
  expect(new Set(seen).size).toBeLessThanOrEqual(2);
});

it("finds the members that a resumed workflow took over, which sit before it", async () => {
  const reused = members("wf", 1, 30, 30);
  const server = session("ses_1", [
    ...reused,
    ...unrelated(40, 50),
    workflow("wf", 100),
    ...members("wf", 101, 40, 10).slice(30),
  ]);
  await open(server);
  await settle(100);
  expect(groups()).toEqual({ wf: ["30/40 Agents"] });
});

it("gives no total until the last page, one page at a time", async () => {
  const server = session("ses_1", [workflow("wf", 1), ...members("wf", 2, 60, 30)]);
  let release = () => {};
  server.gate = () => new Promise((resolve) => (release = resolve));
  await open(server);
  expect(groups()).toEqual({ wf: ["Loading agents, 30 so far", "30+ Agents"] });
  expect(server.pages).toHaveLength(1);
  release();
  await settle();
  release();
  await settle();
  expect(groups()).toEqual({ wf: ["Loading agents, 40 so far", "40+ Agents"] });
  expect(server.pages).toHaveLength(3);
  release();
  await settle();
  release();
  await settle();
  expect(groups()).toEqual({ wf: ["30/60 Agents"] });
});

it("stops at a failed page and goes on when retried", async () => {
  const server = session("ses_1", [workflow("wf", 1), ...members("wf", 2, 60, 30)]);
  server.gate = async () => {
    server.fails = server.pages.length === 3;
  };
  await open(server);
  await settle(100);
  expect(server.pages).toHaveLength(3);
  expect(groups()).toEqual({ wf: ["Could not load all agents, 40 so far", "40+ Agents"] });
  await act(async () => container.querySelector("button")!.click());
  await settle(100);
  expect(groups()).toEqual({ wf: ["30/60 Agents"] });
  expect(server.pages[3]).toBe(server.pages[2]);
  expect(server.pages).toHaveLength(5);
});

it("loads nothing without a workflow on view, and stops when it leaves or the session changes", async () => {
  const plain = session("ses_plain", unrelated(1, 50));
  await open(plain);
  expect(plain.pages).toEqual([]);

  for (const next of [null, "ses_plain"]) {
    await show(client([plain]), null);
    const server = session("ses_1", [workflow("wf", 1), ...members("wf", 2, 60, 30)]);
    const paddock = client([server, plain]);
    let release = () => {};
    server.gate = () => new Promise((resolve) => (release = resolve));
    await show(paddock, "ses_1");
    await server.push(server.snapshot(), { kind: "synced", cursor: "c0" });
    expect(server.pages).toHaveLength(1);
    await show(paddock, next ?? "ses_1", next !== null);
    release();
    await settle(100);
    expect(server.pages).toHaveLength(1);
  }
});

it("keeps the roster when the app comes back and the watch resumes", async () => {
  const server = session("ses_1", [workflow("wf", 1), ...members("wf", 2, 60, 30)]);
  const paddock = await open(server);
  await settle(100);
  seen.length = 0;
  for (let n = 0; n < 5; n++) {
    await server.push(
      { kind: "connection", state: "reconnecting", retryInMs: 0, error: null },
      { kind: "connection", state: "open", retryInMs: null, error: null },
      { kind: "synced", cursor: "c0" },
    );
  }
  await server.push({
    kind: "thread",
    thread: { ...members("wf", 2, 60, 31)[30]! },
    cursor: "c1",
  });
  expect(groups()).toEqual({ wf: ["31/60 Agents"] });
  expect(new Set(seen)).toEqual(new Set(["31/60"]));
  expect(server.pages).toHaveLength(4);

  await show(paddock, null);
  await settle(1_500);
  await show(paddock, "ses_1");
  await server.push({ kind: "synced", cursor: "c1" });
  expect(server.watches).toEqual([{}, { since: "c0" }]);
  expect(groups()).toEqual({ wf: ["31/60 Agents"] });
  expect(server.pages).toHaveLength(4);
});

it("pages again after a new snapshot without showing a wrong total", async () => {
  const server = session("ses_1", [workflow("wf", 1), ...members("wf", 2, 60, 30)]);
  await open(server);
  await settle(100);
  seen.length = 0;
  let release = () => {};
  server.gate = () => new Promise((resolve) => (release = resolve));
  await server.push(server.snapshot(), { kind: "synced", cursor: "c0" });
  expect(groups()).toEqual({ wf: ["Loading agents, 30 so far", "30+ Agents"] });
  server.gate = null;
  release();
  await settle(100);
  expect(groups()).toEqual({ wf: ["30/60 Agents"] });
  expect(new Set(seen)).toEqual(new Set(["30/60"]));
  expect(server.pages).toHaveLength(8);
});
