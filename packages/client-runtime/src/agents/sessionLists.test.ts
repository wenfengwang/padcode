import type {
  ConnectionUpdate,
  PaddockClient,
  Session,
  SessionList,
  SessionsFollow,
} from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentListState } from "../state/connections.ts";
import {
  createAgentDirectory,
  agentReports,
  type AgentEntry,
  type ListedAgent,
} from "./directory.ts";
import { createPaddockSandboxActivity } from "../state/paddockSandbox.ts";
import { paddockShellSnapshot } from "../paddockSessions.ts";
import { presentThreadShell } from "../state/models.ts";
import { createInboxReturnTracker, isThreadWorking } from "../state/threadInbox.ts";
import { createAgentSessionLists } from "./sessionLists.ts";

const ONE = EnvironmentId.make("agt_one");
const TWO = EnvironmentId.make("agt_two");

function session(index: number, agentId = ONE): Session {
  return {
    agentId,
    id: `ses_${String(100_000 - index)}`,
    createdAt: String(100_000 - index).padStart(7, "0"),
    summary: { lastTurn: null, background: [] },
  } as unknown as Session;
}

/** The SDK's follow of one agent's sessions, given its lists and its connection by the test. */
function fakeFollow() {
  const updates: Array<SessionList | ConnectionUpdate> = [];
  let refusal: Error | null = null;
  let wake = () => {};
  const follow = {
    state: "open" as SessionsFollow["state"],
    reconnects: 0,
    closed: false,
    give(sessions: ReadonlyArray<Session>) {
      follow.connect("open");
      updates.push({ kind: "list", sessions, hasMore: false });
      wake();
    },
    connect(state: ConnectionUpdate["state"]) {
      follow.state = state;
      updates.push({ kind: "connection", state, retryInMs: null, error: null });
      wake();
    },
    refuse(error: Error) {
      refusal = error;
      wake();
    },
    reconnect() {
      follow.reconnects += 1;
    },
    close() {
      follow.closed = true;
      wake();
    },
    async *[Symbol.asyncIterator]() {
      while (!follow.closed) {
        const update = updates.shift();
        if (update !== undefined) {
          yield update;
          continue;
        }
        if (refusal !== null) throw refusal;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
  };
  return follow;
}

function fakeAgent(count: number, agentId = ONE) {
  const agent = {
    all: Array.from({ length: count }, (_, index) => session(index, agentId)),
    /** What the server does with a new follow: gives every session, refuses it, or nothing yet. */
    answer: "sessions" as "sessions" | Error | null,
    follows: [] as Array<ReturnType<typeof fakeFollow>>,
    follow() {
      const follow = fakeFollow();
      agent.follows.push(follow);
      if (agent.answer === "sessions") follow.give(agent.all);
      else if (agent.answer !== null) follow.refuse(agent.answer);
      return follow;
    },
  };
  return agent;
}

function harness(agents: Record<string, ReturnType<typeof fakeAgent>>) {
  const probe = vi.fn(async (_id: string, _sessionId: string) => session(0));
  const client = {
    agent: (id: string) => ({
      session: (sessionId: string) => ({ get: () => probe(id, sessionId) }),
      sessions: { follow: () => agents[id]!.follow() },
    }),
  } as unknown as PaddockClient;
  const agentListAtom = Atom.make<EnvironmentListState>({ isReady: false, entries: new Map() });
  const agentEntryAtom = Atom.family((id: EnvironmentId) =>
    Atom.make({ displayName: `Agent ${id}` } as AgentEntry | null),
  );
  const scopes = Atom.family((id: EnvironmentId) =>
    Atom.make({
      environmentId: id,
      userId: "user",
      role: "member" as const,
      signal: new AbortController().signal,
      sessions: new Set<string>(),
    }),
  );
  const seen: Array<ReadonlyArray<Session>> = [];
  const awake: Array<EnvironmentId> = [];
  const lists = createAgentSessionLists({
    client: () => client,
    directory: {
      agentListAtom,
      agentEntryAtom,
      agentScopeAtom: scopes,
      agentUnavailableAtom: () => Atom.make(false),
    },
    onSessions: (_registry, sessions) => seen.push(sessions),
    sandbox: {
      observe: (environmentId, state) => {
        if (state === "awake") awake.push(environmentId);
      },
    },
    label: "test",
  });
  const registry = AtomRegistry.make();
  const listAgents = (...ids: ReadonlyArray<EnvironmentId>) =>
    registry.set(agentListAtom, {
      isReady: true,
      entries: new Map(ids.map((id) => [id, { enabled: true }])),
    });
  return { lists, registry, listAgents, seen, awake, probe, scopes, client };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("agent session lists", () => {
  it("checks a deep link with the requested agent before any list is read", async () => {
    const h = harness({ [ONE]: fakeAgent(0), [TWO]: fakeAgent(0) });
    const id = session(0).id;
    const valid = h.lists.agentSessionTargetAtom(ONE, `${id}~child`);
    const wrong = h.lists.agentSessionTargetAtom(TWO, id);
    h.registry.mount(wrong);
    expect(h.registry.get(wrong)).toBe("pending");
    expect(h.probe).not.toHaveBeenCalled();
    h.listAgents(ONE, TWO);
    h.registry.mount(valid);
    await vi.waitFor(() => expect(h.registry.get(valid)).toBe("available"));
    expect(h.registry.get(wrong)).toBe("missing");
    expect(h.registry.get(h.scopes(TWO)).sessions.size).toBe(0);
    expect(h.registry.get(h.scopes(ONE)).sessions.has(id)).toBe(true);
    expect(h.probe).toHaveBeenCalledWith(ONE, id);
    h.listAgents(TWO);
    expect(h.registry.get(valid)).toBe("missing");
    h.registry.dispose();
  });

  it("does not publish foreign sessions in a server's list or re-open its sibling's watch", async () => {
    const one = fakeAgent(3);
    one.all[1] = { ...one.all[1]!, agentId: TWO };
    const two = fakeAgent(1, TWO);
    const h = harness({ [ONE]: one, [TWO]: two });
    h.listAgents(ONE, TWO);
    h.registry.mount(h.lists.agentSessionListsAtom);
    await vi.waitFor(() => expect(h.registry.get(h.lists.allAgentSessionsReadAtom)).toBe(true));
    expect(h.registry.get(h.lists.agentSessionsAtom(ONE))).toEqual([one.all[0], one.all[2]]);
    expect(h.registry.get(h.scopes(ONE)).sessions.has(one.all[1]!.id)).toBe(false);
    h.listAgents(TWO);
    expect(two.follows).toHaveLength(1);
    h.registry.dispose();
  });

  it("retires only the lost listing and never publishes its late list after switching accounts", async () => {
    vi.useFakeTimers();
    const one = fakeAgent(1);
    const two = fakeAgent(1, TWO);
    one.answer = null;
    const { client, registry } = harness({ [ONE]: one, [TWO]: two });
    const identity = Atom.make<string | null>("one");
    const report = (id: EnvironmentId, name: string) =>
      ({
        id,
        role: id === ONE ? "member" : "owner",
        grants: ["sessions:manage"],
        metadata: { name },
        sandbox: { state: "awake" },
      }) as unknown as ListedAgent;
    let data = [report(ONE, "work"), report(TWO, "work")];
    const sandbox = createPaddockSandboxActivity({
      readAgents: async () => agentReports({ data, unavailableAgentIds: [] }),
    });
    const directory = createAgentDirectory({
      label: "test",
      sandbox,
      userIdAtom: identity,
      toError: String,
    });
    const lists = createAgentSessionLists({
      client: () => client,
      directory,
      sandbox,
      onSessions: () => {},
      label: "active",
    });
    registry.mount(lists.agentSessionListsAtom);
    await vi.advanceTimersByTimeAsync(0);
    expect(registry.get(lists.agentSessionsReadAtom(TWO))).toBe("read");
    expect(registry.get(lists.agentSessionsReadAtom(ONE))).toBe("unread");
    data = [report(TWO, "renamed")];
    directory.refreshAgentDirectory(registry);
    await vi.advanceTimersByTimeAsync(0);
    expect(two.follows).toHaveLength(1);
    expect(registry.get(lists.agentSessionsReadAtom(ONE))).toBe("unlisted");
    registry.set(identity, "two");
    expect(registry.get(lists.agentSessionsAtom(TWO))).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    one.follows[0]!.give(one.all);
    await vi.advanceTimersByTimeAsync(0);
    expect(two.follows).toHaveLength(2);
    expect(registry.get(lists.agentSessionsAtom(ONE))).toBeNull();
    expect(registry.get(lists.agentSessionsReadAtom(TWO))).toBe("read");
    registry.set(identity, null);
    expect(registry.get(lists.agentSessionsAtom(TWO))).toBeNull();
    registry.dispose();
  });

  it("reports an agent's sandbox awake while one of its sessions runs a turn, asking nothing", async () => {
    const one = fakeAgent(4);
    const two = fakeAgent(2, TWO);
    const open = (state: string, ...pendingQuestions: ReadonlyArray<object>) =>
      ({ running: true, lastTurn: { state }, pendingQuestions, background: [] }) as never;
    one.all[3] = { ...one.all[3]!, summary: open("running") };
    two.all[0] = { ...two.all[0]!, summary: open("unknown") };
    two.all[1] = { ...two.all[1]!, summary: open("running", { id: "question" }) };
    const h = harness({ [ONE]: one, [TWO]: two });
    h.listAgents(ONE, TWO);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    await vi.waitFor(() => expect(h.registry.get(h.lists.allAgentSessionsReadAtom)).toBe(true));
    expect(new Set(h.awake)).toEqual(new Set([ONE]));
    unmount();
  });

  it("counts as read once the server has given the list", async () => {
    const one = fakeAgent(5);
    one.answer = null;
    const h = harness({ [ONE]: one });
    h.listAgents(ONE);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    expect(h.registry.get(h.lists.agentSessionListAtom(ONE))).toEqual({
      sessions: null,
      read: { state: "reading" },
    });
    expect(h.registry.get(h.lists.agentSessionsReadAtom(ONE))).toBe("unread");
    one.follows[0]!.give(one.all);
    await vi.waitFor(() => expect(h.registry.get(h.lists.agentSessionsReadAtom(ONE))).toBe("read"));
    expect(h.registry.get(h.lists.agentSessionsAtom(ONE))).toEqual(one.all);
    expect(h.registry.get(h.lists.allAgentSessionsReadAtom)).toBe(true);
    expect(h.seen).toEqual([one.all]);
    unmount();
  });

  it("answers for null, an unread directory and an agent that is not listed", () => {
    const h = harness({});
    expect(h.registry.get(h.lists.agentSessionsReadAtom(null))).toBe("unlisted");
    expect(h.registry.get(h.lists.agentSessionsReadAtom(ONE))).toBe("unread");
    expect(h.registry.get(h.lists.allAgentSessionsReadAtom)).toBe(false);
    h.listAgents();
    expect(h.registry.get(h.lists.agentSessionsReadAtom(ONE))).toBe("unlisted");
    expect(h.registry.get(h.lists.allAgentSessionsReadAtom)).toBe(true);
    expect(h.registry.get(h.lists.agentSessionListsAnsweredAtom)).toBe(true);
  });

  it("keeps a refused list failed until a retry is answered", async () => {
    vi.useFakeTimers();
    const one = fakeAgent(2);
    one.answer = new Error("unavailable");
    const h = harness({ [ONE]: one });
    h.listAgents(ONE);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    const refused = { sessions: null, read: { state: "failed", error: "unavailable" } };
    await vi.advanceTimersByTimeAsync(0);
    expect(h.registry.get(h.lists.agentSessionListAtom(ONE))).toEqual(refused);
    expect(h.registry.get(h.lists.agentSessionsReadAtom(ONE))).toBe("unread");
    expect(h.registry.get(h.lists.agentSessionListsAnsweredAtom)).toBe(true);
    expect(h.registry.get(h.lists.failedAgentSessionListsAtom)).toEqual([
      { environmentId: ONE, agentName: `Agent ${ONE}`, error: "unavailable" },
    ]);

    one.answer = null;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(one.follows).toHaveLength(2);
    expect(h.registry.get(h.lists.agentSessionListAtom(ONE))).toEqual(refused);
    one.follows[1]!.give(one.all);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.registry.get(h.lists.agentSessionListAtom(ONE))).toEqual({
      sessions: one.all,
      read: { state: "read" },
    });
    expect(h.registry.get(h.lists.failedAgentSessionListsAtom)).toEqual([]);
    unmount();
  });

  it("fails a read list whose watch stops, and keeps every session in view while it is read again", async () => {
    vi.useFakeTimers();
    const one = fakeAgent(3);
    const h = harness({ [ONE]: one });
    h.listAgents(ONE);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.registry.get(h.lists.readAgentIdsAtom).has(ONE)).toBe(true);

    one.answer = null;
    one.follows[0]!.refuse(new Error("watch lost"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(one.follows).toHaveLength(2);
    expect(h.registry.get(h.lists.agentSessionListAtom(ONE))).toEqual({
      sessions: one.all,
      read: { state: "failed", error: "watch lost" },
    });
    expect(h.registry.get(h.lists.readAgentIdsAtom).has(ONE)).toBe(false);

    const [, ...kept] = one.all;
    one.follows[1]!.give(kept);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.registry.get(h.lists.agentSessionListAtom(ONE))).toEqual({
      sessions: kept,
      read: { state: "read" },
    });
    unmount();
  });

  it("says when Paddock cannot be reached, and reads on once the SDK is connected again", async () => {
    vi.useFakeTimers();
    const one = fakeAgent(2);
    one.answer = null;
    const h = harness({ [ONE]: one });
    h.listAgents(ONE);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    const read = () => h.registry.get(h.lists.agentSessionListAtom(ONE)).read;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read()).toEqual({ state: "reading" });
    one.follows[0]!.connect("reconnecting");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(read()).toEqual({ state: "failed", error: "no connection to Paddock" });
    h.lists.retryFailedAgentSessionLists();
    expect(one.follows[0]!.reconnects).toBe(1);
    one.follows[0]!.give(one.all);
    await vi.advanceTimersByTimeAsync(0);
    expect(read()).toEqual({ state: "read" });
    unmount();
  });

  it("says when a read list stays cut off, keeping its sessions, until the watch is open again", async () => {
    vi.useFakeTimers();
    const one = fakeAgent(2);
    const h = harness({ [ONE]: one });
    h.listAgents(ONE);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    await vi.advanceTimersByTimeAsync(0);
    const follow = one.follows[0]!;
    const list = () => h.registry.get(h.lists.agentSessionListAtom(ONE));
    const read = { sessions: one.all, read: { state: "read" } };
    follow.connect("reconnecting");
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await vi.advanceTimersByTimeAsync(2_000);
      follow.connect("connecting");
      await vi.advanceTimersByTimeAsync(400);
      expect(list()).toEqual(read);
      follow.connect("reconnecting");
    }
    await vi.advanceTimersByTimeAsync(400);
    expect(list()).toEqual({
      sessions: one.all,
      read: { state: "failed", error: "no connection to Paddock" },
    });
    expect(h.registry.get(h.lists.failedAgentSessionListsAtom)).toHaveLength(1);
    h.lists.retryFailedAgentSessionLists();
    expect(follow.reconnects).toBe(1);
    follow.connect("open");
    await vi.advanceTimersByTimeAsync(0);
    expect(list()).toEqual(read);
    expect(h.registry.get(h.lists.failedAgentSessionListsAtom)).toEqual([]);
    expect(one.follows).toHaveLength(1);
    unmount();
  });

  it("says nothing of a reconnect that is soon done, however often", async () => {
    vi.useFakeTimers();
    const one = fakeAgent(1);
    const h = harness({ [ONE]: one });
    h.listAgents(ONE);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    const failed = vi.fn();
    h.registry.subscribe(h.lists.failedAgentSessionListsAtom, failed);
    await vi.advanceTimersByTimeAsync(0);
    for (let foreground = 0; foreground < 5; foreground += 1) {
      one.follows[0]!.connect("reconnecting");
      await vi.advanceTimersByTimeAsync(6_000);
      one.follows[0]!.connect("open");
      await vi.advanceTimersByTimeAsync(6_000);
    }
    expect(failed).not.toHaveBeenCalled();
    unmount();
  });

  it("does not count the time the app was suspended as time without a connection", async () => {
    vi.useFakeTimers();
    const one = fakeAgent(1);
    const h = harness({ [ONE]: one });
    h.listAgents(ONE);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    await vi.advanceTimersByTimeAsync(0);
    const read = () => h.registry.get(h.lists.agentSessionListAtom(ONE)).read.state;
    one.follows[0]!.connect("reconnecting");
    await vi.advanceTimersByTimeAsync(5_000);
    vi.setSystemTime(vi.getMockedSystemTime()!.getTime() + 3_600_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read()).toBe("read");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(read()).toBe("failed");
    unmount();
  });

  it("retries a failed list at once on reconnect, and only resumes the watch of a read one", async () => {
    vi.useFakeTimers();
    const one = fakeAgent(1);
    const two = fakeAgent(1, TWO);
    two.answer = new Error("unavailable");
    const h = harness({ [ONE]: one, [TWO]: two });
    h.listAgents(ONE, TWO);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.registry.get(h.lists.readAgentIdsAtom)).toEqual(new Set([ONE]));
    two.answer = "sessions";
    h.lists.reconnectAgentSessionLists();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.registry.get(h.lists.allAgentSessionsReadAtom)).toBe(true);
    expect(one.follows.map((follow) => follow.reconnects)).toEqual([1]);
    expect(two.follows.map((follow) => follow.reconnects)).toEqual([0, 0]);
    unmount();
  });

  it("retries only the failed lists on Retry, leaving a healthy watch alone", async () => {
    vi.useFakeTimers();
    const one = fakeAgent(1);
    const two = fakeAgent(1, TWO);
    two.answer = new Error("unavailable");
    const h = harness({ [ONE]: one, [TWO]: two });
    h.listAgents(ONE, TWO);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    await vi.advanceTimersByTimeAsync(0);
    two.answer = "sessions";
    h.lists.retryFailedAgentSessionLists();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.registry.get(h.lists.allAgentSessionsReadAtom)).toBe(true);
    expect(one.follows.map((follow) => follow.reconnects)).toEqual([0]);
    expect(two.follows).toHaveLength(2);
    unmount();
  });

  it("answers an agent's sessions as a result: initial, failed with nothing read, else waiting until read", async () => {
    vi.useFakeTimers();
    const one = fakeAgent(2);
    one.answer = new Error("unavailable");
    const h = harness({ [ONE]: one });
    h.listAgents(ONE);
    const result = () => h.registry.get(h.lists.agentSessionsResultAtom(ONE));
    expect(result()._tag).toBe("Initial");
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    await vi.advanceTimersByTimeAsync(0);
    expect(result()._tag).toBe("Failure");
    one.answer = "sessions";
    await vi.advanceTimersByTimeAsync(1_000);
    expect(result()).toMatchObject({ _tag: "Success", waiting: false });
    one.follows[1]!.refuse(new Error("watch lost"));
    await vi.advanceTimersByTimeAsync(0);
    expect(result()).toMatchObject({ _tag: "Success", waiting: true });
    unmount();
  });

  it("opens a list per agent without reopening the others, and resets the lists it closes", async () => {
    const one = fakeAgent(1);
    const two = fakeAgent(1, TWO);
    const h = harness({ [ONE]: one, [TWO]: two });
    h.listAgents(ONE);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    await vi.waitFor(() => expect(h.registry.get(h.lists.allAgentSessionsReadAtom)).toBe(true));

    h.listAgents(ONE, TWO);
    expect(h.registry.get(h.lists.allAgentSessionsReadAtom)).toBe(false);
    await vi.waitFor(() => expect(h.registry.get(h.lists.allAgentSessionsReadAtom)).toBe(true));
    expect(one.follows).toHaveLength(1);
    expect(two.follows).toHaveLength(1);

    h.listAgents(TWO);
    await vi.waitFor(() =>
      expect(h.registry.get(h.lists.agentSessionListAtom(ONE))).toEqual({
        sessions: null,
        read: { state: "reading" },
      }),
    );
    expect(h.registry.get(h.lists.readAgentIdsAtom)).toEqual(new Set([TWO]));
    expect(one.follows[0]!.closed).toBe(true);

    unmount();
    await vi.waitFor(() =>
      expect(h.registry.get(h.lists.agentSessionListAtom(TWO)).sessions).toBeNull(),
    );
  });

  it("keeps a read list read when the watch adds a session", async () => {
    const one = fakeAgent(1);
    const h = harness({ [ONE]: one });
    h.listAgents(ONE);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    await vi.waitFor(() =>
      expect(h.registry.get(h.lists.agentSessionListAtom(ONE)).read.state).toBe("read"),
    );
    const added = [session(-1), ...one.all];
    one.follows[0]!.give(added);
    await vi.waitFor(() => expect(h.registry.get(h.lists.agentSessionsAtom(ONE))).toEqual(added));
    expect(h.registry.get(h.lists.agentSessionListAtom(ONE)).read.state).toBe("read");
    unmount();
  });

  describe("background work Paddock cannot tell", () => {
    type Running = number | null;
    const at = { occurredAt: "2026-12-09T10:00:00.000Z", recordedAt: null };
    const working = (subagents: Running, shells: Running = 0, agentId = ONE) =>
      ({
        ...session(0, agentId),
        createdAt: at.occurredAt,
        cwd: "/home/user/workspace",
        externalId: null,
        harness: "claude-code",
        metadata: {},
        config: { model: null, effort: null, permissionMode: null },
        deleted: false,
        summary: {
          running: false,
          lastTurn: {
            id: "trn_1",
            state: "completed",
            reason: null,
            startedAt: at,
            endedAt: at,
          },
          queued: 0,
          pendingQuestions: [],
          background: [
            { kind: "subagent", direct: true, running: subagents, total: 7 },
            { kind: "shell", direct: true, running: shells, total: 2 },
          ],
          lastActivityAt: at.occurredAt,
        },
      }) as unknown as Session;

    async function open() {
      const one = fakeAgent(0);
      one.answer = null;
      const h = harness({ [ONE]: one, [TWO]: fakeAgent(0, TWO) });
      h.listAgents(ONE);
      h.registry.mount(h.lists.agentSessionListsAtom);
      const give = async (...sessions: ReadonlyArray<Session>) => {
        one.follows.at(-1)!.give(sessions);
        await vi.advanceTimersByTimeAsync(0);
      };
      const row = () => {
        const sessions = h.registry.get(h.lists.agentSessionsAtom(ONE)) ?? [];
        const [shell] = paddockShellSnapshot(sessions).threads;
        return presentThreadShell(ONE, shell!);
      };
      const count = (kind = "subagent") =>
        row().pendingBackgroundTasks.filter((task) => task.kind === kind).length;
      return { ...h, give, row, count };
    }

    it("keeps the last known count and the row in Working until a count is told again", async () => {
      vi.useFakeTimers();
      const { give, row, count, registry } = await open();
      const tracker = createInboxReturnTracker();
      const place = () => tracker.observe([row()]).isWorking(row());
      await give(working(7));
      expect([count(), isThreadWorking(row()), place()]).toEqual([7, true, true]);
      for (let update = 0; update < 3; update += 1) {
        await give(working(null));
        await vi.advanceTimersByTimeAsync(5_000);
        expect([count(), isThreadWorking(row()), place()]).toEqual([7, true, true]);
      }
      await give(working(7));
      expect([count(), place()]).toEqual([7, true]);
      expect(tracker.returnedAt(row())).toBeUndefined();
      tracker.observe(null);
      registry.dispose();
    });

    it("takes a told count at once, zero included, each kind by itself", async () => {
      vi.useFakeTimers();
      const { give, row, count, registry } = await open();
      await give(working(7, 2));
      await give(working(null, 1));
      expect([count(), count("command")]).toEqual([7, 1]);
      await give(working(3, null));
      expect([count(), count("command")]).toEqual([3, 1]);
      await give(working(0, 0));
      expect([count(), count("command"), isThreadWorking(row())]).toEqual([0, 0, false]);
      await give(working(null, null));
      expect([count(), count("command")]).toEqual([0, 0]);
      registry.dispose();
    });

    it("shows no count that was never told", async () => {
      vi.useFakeTimers();
      const { give, count, registry } = await open();
      await give(working(null));
      expect(count()).toBe(0);
      await give(working(2));
      expect(count()).toBe(2);
      registry.dispose();
    });

    it("forgets the count with its session and with its list", async () => {
      vi.useFakeTimers();
      const { give, count, registry, listAgents } = await open();
      await give(working(7));
      await give();
      await give(working(null));
      expect(count()).toBe(0);
      await give(working(7));
      listAgents(TWO);
      await vi.advanceTimersByTimeAsync(0);
      listAgents(ONE);
      await vi.advanceTimersByTimeAsync(0);
      await give(working(null));
      expect(count()).toBe(0);
      registry.dispose();
    });
  });
});
