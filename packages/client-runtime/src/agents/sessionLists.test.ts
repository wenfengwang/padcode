import { PaddockClient, type Session, type SessionsUpdate } from "@paddockai/client";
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
import { createAgentSessionLists } from "./sessionLists.ts";

const PAGE = 50;
const ONE = EnvironmentId.make("agt_one");
const TWO = EnvironmentId.make("agt_two");

function session(index: number): Session {
  return {
    agentId: ONE,
    id: `ses_${String(100_000 - index)}`,
    createdAt: String(100_000 - index).padStart(7, "0"),
    summary: {},
  } as unknown as Session;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fakeWatch() {
  let pending: {
    resolve: (result: IteratorResult<SessionsUpdate>) => void;
    reject: (error: unknown) => void;
  } | null = null;
  const queued: Array<() => Promise<IteratorResult<SessionsUpdate>>> = [];
  const take = () => {
    const next = queued.shift();
    return next === undefined
      ? new Promise<IteratorResult<SessionsUpdate>>((resolve, reject) => {
          pending = { resolve, reject };
        })
      : next();
  };
  const deliver = (next: () => Promise<IteratorResult<SessionsUpdate>>) => {
    const waiting = pending;
    pending = null;
    if (waiting === null) queued.push(next);
    else next().then(waiting.resolve, waiting.reject);
  };
  return {
    reconnects: 0,
    push(update: SessionsUpdate) {
      deliver(async () => ({ value: update, done: false }));
    },
    stop(error: Error) {
      deliver(async () => {
        throw error;
      });
    },
    subscription() {
      const watch = this;
      return {
        close: () => undefined,
        reconnect: () => {
          watch.reconnects += 1;
        },
        [Symbol.asyncIterator]: () => ({ next: take }),
      };
    },
  };
}

function fakeAgent(pages: number) {
  const all = Array.from({ length: pages * PAGE }, (_, index) => session(index));
  return {
    all,
    reads: [] as Array<string>,
    follows: 0,
    failOnce: new Map<string, Error>(),
    hold: new Map<string, Promise<void>>(),
    watches: [] as Array<ReturnType<typeof fakeWatch>>,
    async list(cursor: string | null | undefined) {
      const key = cursor ?? "first";
      this.reads.push(key);
      const failure = this.failOnce.get(key);
      if (failure !== undefined) {
        this.failOnce.delete(key);
        throw failure;
      }
      const held = this.hold.get(key);
      if (held !== undefined) {
        this.hold.delete(key);
        await held;
      }
      const start = cursor ? Number(cursor) : 0;
      const end = start + PAGE;
      return {
        data: this.all.slice(start, end),
        nextCursor: end < this.all.length ? String(end) : null,
        watchCursor: "w",
      };
    },
    watch() {
      const watch = fakeWatch();
      this.watches.push(watch);
      return watch.subscription();
    },
  };
}

function harness(agents: Record<string, ReturnType<typeof fakeAgent>>) {
  const real = new PaddockClient({
    baseUrl: "http://paddock.invalid",
    token: async () => ({ token: "t", expiresAt: "2099-01-01T00:00:00.000Z" }) as never,
  });
  const probe = vi.fn(async (_id: string, _sessionId: string) => session(0));
  const client = {
    agent: (id: string) => {
      const fake = agents[id]!;
      const handle = real.agent(id);
      handle.session = (sessionId) => ({ get: () => probe(id, sessionId) }) as never;
      const follow = handle.sessions.follow.bind(handle.sessions);
      Object.assign(handle.sessions, {
        list: ({ cursor }: { readonly cursor?: string | null }) =>
          fake.list(cursor).then((page) => ({
            ...page,
            data: page.data.map((entry) => (id === ONE ? entry : { ...entry, agentId: id })),
          })),
        watch: () => fake.watch(),
        follow: (params: Parameters<typeof follow>[0]) => {
          fake.follows += 1;
          return follow(params);
        },
      });
      return handle;
    },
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
  it("checks a deep link with the requested agent before any watch, even before paging finishes", async () => {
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
    const one = fakeAgent(1);
    one.all[1] = { ...one.all[1]!, agentId: TWO };
    const two = fakeAgent(1);
    const h = harness({ [ONE]: one, [TWO]: two });
    h.listAgents(ONE, TWO);
    h.registry.mount(h.lists.agentSessionListsAtom);
    await vi.waitFor(() => expect(h.registry.get(h.lists.allAgentSessionsReadAtom)).toBe(true));
    expect(h.registry.get(h.lists.agentSessionsAtom(ONE))).toHaveLength(PAGE - 1);
    expect(h.registry.get(h.scopes(ONE)).sessions.has(one.all[1]!.id)).toBe(false);
    h.listAgents(TWO);
    expect(two.follows).toBe(1);
    h.registry.dispose();
  });

  it("retires only the lost listing and never publishes its late page after switching accounts", async () => {
    vi.useFakeTimers();
    const one = fakeAgent(1);
    const two = fakeAgent(1);
    const late = deferred();
    one.hold.set("first", late.promise);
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
    expect(two.follows).toBe(1);
    expect(registry.get(lists.agentSessionsReadAtom(ONE))).toBe("unlisted");
    registry.set(identity, "two");
    expect(registry.get(lists.agentSessionsAtom(TWO))).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    late.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(two.follows).toBe(2);
    expect(registry.get(lists.agentSessionsAtom(ONE))).toBeNull();
    expect(registry.get(lists.agentSessionsReadAtom(TWO))).toBe("read");
    registry.set(identity, null);
    expect(registry.get(lists.agentSessionsAtom(TWO))).toBeNull();
    registry.dispose();
  });

  it("reports an agent's sandbox awake while one of its sessions runs a turn, asking nothing", async () => {
    const one = fakeAgent(1);
    const two = fakeAgent(1);
    one.all[3] = { ...one.all[3]!, summary: { running: true } } as unknown as Session;
    const h = harness({ [ONE]: one, [TWO]: two });
    h.listAgents(ONE, TWO);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    await vi.waitFor(() =>
      expect(h.registry.get(h.lists.agentSessionListAtom(TWO)).read.state).toBe("read"),
    );
    await vi.waitFor(() =>
      expect(h.registry.get(h.lists.agentSessionListAtom(ONE)).read.state).toBe("read"),
    );
    expect(new Set(h.awake)).toEqual(new Set([ONE]));
    expect(one.reads).toEqual(["first"]);
    unmount();
  });

  it("reads every page in turn and only then counts as read", async () => {
    const one = fakeAgent(5);
    const h = harness({ [ONE]: one });
    h.listAgents(ONE);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    expect(h.registry.get(h.lists.agentSessionsReadAtom(ONE))).toBe("unread");
    await vi.waitFor(() =>
      expect(h.registry.get(h.lists.agentSessionListAtom(ONE)).read.state).toBe("read"),
    );
    expect(h.registry.get(h.lists.agentSessionsAtom(ONE))).toHaveLength(5 * PAGE);
    expect(one.reads).toEqual(["first", "50", "100", "150", "200"]);
    expect(h.registry.get(h.lists.agentSessionsReadAtom(ONE))).toBe("read");
    expect(h.registry.get(h.lists.allAgentSessionsReadAtom)).toBe(true);
    expect(h.seen.at(-1)).toHaveLength(5 * PAGE);
    unmount();
  });

  it("reads a list whose follow has its pages before the list subscribes", async () => {
    const sessions = [session(0), session(1)];
    const agentListAtom = Atom.make<EnvironmentListState>({
      isReady: true,
      entries: new Map([[ONE, { enabled: true }]]),
    });
    const lists = createAgentSessionLists({
      client: () =>
        ({
          agent: () => ({
            sessions: {
              follow: () => ({
                sessions,
                loading: false,
                hasMore: false,
                loadingMore: false,
                error: null,
                loadMore: async () => {},
                subscribe: () => () => {},
                reconnect: () => {},
                close: () => {},
              }),
            },
          }),
        }) as unknown as PaddockClient,
      directory: {
        agentListAtom,
        agentEntryAtom: () => Atom.make(null),
        agentScopeAtom: () =>
          Atom.make({
            userId: "user",
            environmentId: ONE,
            role: "owner" as const,
            signal: new AbortController().signal,
            sessions: new Set<string>(),
          }),
        agentUnavailableAtom: () => Atom.make(false),
      },
      onSessions: () => {},
      sandbox: { observe: () => {} },
      label: "test",
    });
    const registry = AtomRegistry.make();
    const unmount = registry.mount(lists.agentSessionListsAtom);
    await vi.waitFor(() =>
      expect(registry.get(lists.agentSessionListAtom(ONE))).toEqual({
        sessions,
        read: { state: "read" },
      }),
    );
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

  it("stays failed through the retry of a failed page, then reads on from its cursor", async () => {
    vi.useFakeTimers();
    const one = fakeAgent(4);
    one.failOnce.set("100", new Error("page 3 failed"));
    const h = harness({ [ONE]: one });
    h.listAgents(ONE);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    await vi.waitFor(() =>
      expect(h.registry.get(h.lists.agentSessionListAtom(ONE)).read).toEqual({
        state: "failed",
        error: "page 3 failed",
      }),
    );
    expect(h.registry.get(h.lists.agentSessionsAtom(ONE))).toHaveLength(2 * PAGE);
    expect(h.registry.get(h.lists.agentSessionsReadAtom(ONE))).toBe("unread");
    expect(h.registry.get(h.lists.failedAgentSessionListsAtom)).toEqual([
      { environmentId: ONE, agentName: `Agent ${ONE}`, error: "page 3 failed" },
    ]);

    const retried = deferred();
    one.hold.set("100", retried.promise);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(one.reads.at(-1)).toBe("100");
    expect(h.registry.get(h.lists.agentSessionListAtom(ONE)).read.state).toBe("failed");

    retried.resolve();
    await vi.waitFor(() =>
      expect(h.registry.get(h.lists.agentSessionListAtom(ONE)).read.state).toBe("read"),
    );
    expect(one.reads).toEqual(["first", "50", "100", "100", "150"]);
    expect(h.registry.get(h.lists.agentSessionsAtom(ONE))).toHaveLength(4 * PAGE);
    expect(h.registry.get(h.lists.failedAgentSessionListsAtom)).toEqual([]);
    expect(one.watches).toHaveLength(1);
    expect(one.watches[0]!.reconnects).toBe(0);
    unmount();
  });

  it("reads the list again from its first page when the watch stops while a page is read", async () => {
    vi.useFakeTimers();
    const one = fakeAgent(4);
    const third = deferred();
    one.hold.set("100", third.promise);
    const h = harness({ [ONE]: one });
    h.listAgents(ONE);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    await vi.waitFor(() => expect(one.reads).toEqual(["first", "50", "100"]));

    one.watches[0]!.stop(new Error("watch lost"));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.registry.get(h.lists.agentSessionListAtom(ONE)).read.state).toBe("reading");
    third.resolve();
    await vi.waitFor(() =>
      expect(h.registry.get(h.lists.agentSessionListAtom(ONE)).read).toEqual({
        state: "failed",
        error: "watch lost",
      }),
    );

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() =>
      expect(h.registry.get(h.lists.agentSessionListAtom(ONE)).read.state).toBe("read"),
    );
    expect(one.reads.slice(3)).toEqual(["first", "50", "100", "150"]);
    expect(h.registry.get(h.lists.agentSessionsAtom(ONE))).toHaveLength(4 * PAGE);
    unmount();
  });

  it("fails a read list whose watch stops, and keeps every session in view while it is read again", async () => {
    vi.useFakeTimers();
    const one = fakeAgent(3);
    const h = harness({ [ONE]: one });
    h.listAgents(ONE);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    await vi.waitFor(() =>
      expect(h.registry.get(h.lists.agentSessionListAtom(ONE)).read.state).toBe("read"),
    );
    const ids = () => h.registry.get(h.lists.agentSessionsAtom(ONE))?.map((session) => session.id);
    const all = one.all.map((session) => session.id);
    one.watches[0]!.stop(new Error("watch lost"));
    await vi.waitFor(() =>
      expect(h.registry.get(h.lists.failedAgentSessionListsAtom)).toEqual([
        { environmentId: ONE, agentName: `Agent ${ONE}`, error: "watch lost" },
      ]),
    );
    expect(ids()).toEqual(all);
    expect(h.registry.get(h.lists.readAgentIdsAtom).has(ONE)).toBe(false);

    const [first, second, third] = [deferred(), deferred(), deferred()];
    one.hold.set("first", first.promise);
    one.hold.set("50", second.promise);
    one.hold.set("100", third.promise);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(one.reads.at(-1)).toBe("first"));
    expect(ids()).toEqual(all);
    first.resolve();
    await vi.waitFor(() => expect(one.reads.at(-1)).toBe("50"));
    expect(ids()).toEqual(all);
    second.resolve();
    await vi.waitFor(() => expect(one.reads.at(-1)).toBe("100"));
    expect(ids()).toEqual(all);
    expect(h.registry.get(h.lists.agentSessionListAtom(ONE)).read.state).toBe("failed");
    third.resolve();
    await vi.waitFor(() => expect(h.registry.get(h.lists.readAgentIdsAtom).has(ONE)).toBe(true));
    expect(ids()).toEqual(all);
    expect(one.reads.slice(3)).toEqual(["first", "50", "100"]);
    unmount();
  });

  it("keeps a first page that failed as no sessions, and reads it on retry", async () => {
    vi.useFakeTimers();
    const one = fakeAgent(1);
    one.failOnce.set("first", new Error("unavailable"));
    const h = harness({ [ONE]: one });
    h.listAgents(ONE);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    await vi.waitFor(() =>
      expect(h.registry.get(h.lists.agentSessionListAtom(ONE))).toEqual({
        sessions: null,
        read: { state: "failed", error: "unavailable" },
      }),
    );
    expect(h.registry.get(h.lists.agentSessionListsAnsweredAtom)).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() =>
      expect(h.registry.get(h.lists.agentSessionListAtom(ONE)).read.state).toBe("read"),
    );
    unmount();
  });

  it("retries a failed list at once on reconnect, and only resumes the watch of a read one", async () => {
    vi.useFakeTimers();
    const one = fakeAgent(2);
    const two = fakeAgent(2);
    two.failOnce.set("50", new Error("page 2 failed"));
    const h = harness({ [ONE]: one, [TWO]: two });
    h.listAgents(ONE, TWO);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    await vi.waitFor(() => {
      expect(h.registry.get(h.lists.agentSessionListAtom(ONE)).read.state).toBe("read");
      expect(h.registry.get(h.lists.agentSessionListAtom(TWO)).read.state).toBe("failed");
    });
    const reads = one.reads.length;
    h.lists.reconnectAgentSessionLists();
    await vi.advanceTimersByTimeAsync(0);
    expect(two.reads.at(-1)).toBe("50");
    expect(h.registry.get(h.lists.agentSessionListAtom(TWO)).read.state).toBe("read");
    expect(one.reads).toHaveLength(reads);
    expect(one.watches[0]!.reconnects).toBe(1);
    expect(two.watches[0]!.reconnects).toBe(0);
    unmount();
  });

  it("retries only the failed lists on Retry, leaving a healthy watch alone", async () => {
    vi.useFakeTimers();
    const one = fakeAgent(1);
    const two = fakeAgent(2);
    two.failOnce.set("50", new Error("page 2 failed"));
    const h = harness({ [ONE]: one, [TWO]: two });
    h.listAgents(ONE, TWO);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    await vi.waitFor(() =>
      expect(h.registry.get(h.lists.agentSessionListAtom(TWO)).read.state).toBe("failed"),
    );
    h.lists.retryFailedAgentSessionLists();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.registry.get(h.lists.agentSessionListAtom(TWO)).read.state).toBe("read");
    expect(one.watches[0]!.reconnects).toBe(0);
    expect(two.watches[0]!.reconnects).toBe(0);
    unmount();
  });

  it("answers an agent's sessions as a result: initial, failed with nothing read, else waiting until read", async () => {
    vi.useFakeTimers();
    const one = fakeAgent(2);
    one.failOnce.set("first", new Error("unavailable"));
    const h = harness({ [ONE]: one });
    h.listAgents(ONE);
    expect(h.registry.get(h.lists.agentSessionsResultAtom(ONE))._tag).toBe("Initial");
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    await vi.waitFor(() =>
      expect(h.registry.get(h.lists.agentSessionsResultAtom(ONE))._tag).toBe("Failure"),
    );
    const second = deferred();
    one.hold.set("50", second.promise);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() =>
      expect(h.registry.get(h.lists.agentSessionsResultAtom(ONE))).toMatchObject({
        _tag: "Success",
        waiting: true,
      }),
    );
    second.resolve();
    await vi.waitFor(() =>
      expect(h.registry.get(h.lists.agentSessionsResultAtom(ONE))).toMatchObject({
        _tag: "Success",
        waiting: false,
      }),
    );
    unmount();
  });

  it("opens a list per agent without reopening the others, and resets the lists it closes", async () => {
    const one = fakeAgent(1);
    const two = fakeAgent(1);
    const h = harness({ [ONE]: one, [TWO]: two });
    h.listAgents(ONE);
    const unmount = h.registry.mount(h.lists.agentSessionListsAtom);
    await vi.waitFor(() => expect(h.registry.get(h.lists.allAgentSessionsReadAtom)).toBe(true));

    h.listAgents(ONE, TWO);
    expect(h.registry.get(h.lists.allAgentSessionsReadAtom)).toBe(false);
    await vi.waitFor(() => expect(h.registry.get(h.lists.allAgentSessionsReadAtom)).toBe(true));
    expect(one.follows).toBe(1);
    expect(two.follows).toBe(1);

    h.listAgents(TWO);
    await vi.waitFor(() =>
      expect(h.registry.get(h.lists.agentSessionListAtom(ONE))).toEqual({
        sessions: null,
        read: { state: "reading" },
      }),
    );
    expect(h.registry.get(h.lists.readAgentIdsAtom)).toEqual(new Set([TWO]));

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
    one.watches[0]!.push({
      kind: "session",
      session: session(-1),
      cursor: "w2",
    } as unknown as SessionsUpdate);
    await vi.waitFor(() =>
      expect(h.registry.get(h.lists.agentSessionsAtom(ONE))).toHaveLength(PAGE + 1),
    );
    expect(h.registry.get(h.lists.agentSessionListAtom(ONE)).read.state).toBe("read");
    unmount();
  });
});
