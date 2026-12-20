import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { agentDisplayName, createAgentDirectory, type ListedAgent } from "./directory.ts";
import { createPaddockSandboxActivity } from "../state/paddockSandbox.ts";

function agent(
  id: string,
  metadata: Record<string, unknown> = {},
  state: "awake" | "sleeping" | "lost" = "awake",
): ListedAgent {
  return { id, metadata, grants: [], sandbox: { state } } as unknown as ListedAgent;
}

function harness(
  fetchAgents: () => Promise<ReadonlyArray<ListedAgent>>,
  userIdAtom?: Atom.Atom<string | null | undefined>,
) {
  const sandbox = createPaddockSandboxActivity({ readAgents: fetchAgents });
  const reads = { count: 0 };
  sandbox.onListing(() => {
    reads.count += 1;
  });
  const directory = createAgentDirectory({
    toError: (cause) => String(cause),
    sandbox,
    label: "test",
    ...(userIdAtom === undefined ? {} : { userIdAtom }),
  });
  const registry = AtomRegistry.make();
  return { directory, registry, sandbox, reads };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("agent labels", () => {
  it("uses the trimmed server name, then the machine name, then the id", () => {
    expect(agentDisplayName(agent("agt_1", { machineName: "box", name: " Main " }))).toBe("Main");
    expect(agentDisplayName(agent("agt_1", { machineName: "  box  ", name: " " }))).toBe("box");
    expect(agentDisplayName(agent("agt_1", { machineName: 3, name: "" }))).toBe("agt_1");
    expect(agentDisplayName(agent("agt_1"))).toBe("agt_1");
  });
});

describe("agent directory", () => {
  it("is ready once the list has been read, with entries per agent", async () => {
    let name = "One";
    const h = harness(async () => [agent("agt_1", { name, machineName: "box" })]);
    const stop = h.registry.mount(h.directory.agentDirectoryAtom);
    expect(h.registry.get(h.directory.agentListAtom).isReady).toBe(false);
    await vi.waitFor(() =>
      expect(AsyncResult.isSuccess(h.registry.get(h.directory.agentDirectoryAtom))).toBe(true),
    );
    const id = EnvironmentId.make("agt_1");
    expect(h.registry.get(h.directory.agentListAtom)).toEqual({
      isReady: true,
      entries: new Map([[id, { enabled: true }]]),
    });
    expect(h.registry.get(h.directory.agentEntryAtom(id))).toMatchObject({
      environmentId: id,
      displayName: "One",
    });
    name = "Renamed";
    h.directory.refreshAgentDirectory(h.registry);
    await vi.waitFor(() =>
      expect(h.registry.get(h.directory.agentEntryAtom(id))?.displayName).toBe("Renamed"),
    );
    expect(h.registry.get(h.directory.agentEnvironmentIdsAtom)).toEqual(new Set([id]));
    expect(h.registry.get(h.directory.agentEntryAtom(EnvironmentId.make("agt_2")))).toBeNull();
    stop();
  });

  it("seeds each agent's sandbox status from the list, and keeps the entries when it changes", async () => {
    const h = harness(async () => [
      agent("agt_1"),
      agent("agt_2", {}, "sleeping"),
      agent("agt_3", {}, "lost"),
    ]);
    const stop = h.registry.mount(h.directory.agentDirectoryAtom);
    await vi.waitFor(() =>
      expect(AsyncResult.isSuccess(h.registry.get(h.directory.agentDirectoryAtom))).toBe(true),
    );
    const status = (id: string) =>
      h.registry.get(h.directory.agentSandboxStatusAtom(EnvironmentId.make(id)));
    expect(status("agt_1")).toEqual({ state: "awake" });
    expect(status("agt_2")).toEqual({ state: "asleep" });
    expect(status("agt_3")).toEqual({ state: "lost" });
    expect(status("agt_4")).toBeNull();
    expect(h.registry.get(h.directory.agentSandboxStatusAtom(null))).toBeNull();
    expect(h.reads.count).toBe(0);

    const before = AsyncResult.getOrThrow(h.registry.get(h.directory.agentDirectoryAtom));
    const phase = h.directory.agentConnectionPhaseAtom(EnvironmentId.make("agt_2"));
    expect(h.registry.get(phase)).toBe("connected");
    expect(h.registry.get(h.directory.agentConnectionPhaseAtom(EnvironmentId.make("agt_3")))).toBe(
      "offline",
    );
    h.sandbox.reportFailure(EnvironmentId.make("agt_2"), {
      status: 503,
      reason: "wake_failed",
      message: "no capacity",
      details: { retryAt: "2099-01-01T00:00:00.000Z" },
    });
    expect(status("agt_2")).toMatchObject({ state: "wakeFailed" });
    expect(h.registry.get(phase)).toBe("error");
    expect(AsyncResult.getOrThrow(h.registry.get(h.directory.agentDirectoryAtom))).toBe(before);
    stop();
  });

  it("never reads the states for phases, and at most once a minute while views show them", async () => {
    vi.useFakeTimers();
    const ids = Array.from({ length: 8 }, (_, index) => EnvironmentId.make(`agt_${index}`));
    let listings = 0;
    const h = harness(async () => {
      listings += 1;
      return ids.map((id) => agent(id));
    });
    const stops = [h.registry.mount(h.directory.agentDirectoryAtom)];
    await vi.advanceTimersByTimeAsync(0);
    for (const id of ids) stops.push(h.registry.mount(h.directory.agentConnectionPhaseAtom(id)));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.reads.count).toBe(0);

    for (const id of ids) stops.push(h.registry.mount(h.directory.agentSandboxStatusAtom(id)));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.reads.count).toBe(1);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(h.reads.count).toBe(1);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(h.reads.count).toBeLessThanOrEqual(5);
    expect(listings).toBe(1 + h.reads.count);
    for (const stop of stops) stop();
  });

  it("takes a list the tracker reads on its own when more than states changed: a deleted agent leaves", async () => {
    vi.useFakeTimers();
    const one = EnvironmentId.make("agt_1");
    const two = EnvironmentId.make("agt_2");
    let agents = [agent(one), agent(two)];
    const h = harness(async () => agents);
    const stops = [
      h.registry.mount(h.directory.agentDirectoryAtom),
      h.registry.mount(h.directory.agentSandboxStatusAtom(one)),
      h.registry.mount(h.directory.agentSandboxStatusAtom(two)),
    ];
    await vi.advanceTimersByTimeAsync(0);
    const before = h.registry.get(h.directory.agentDirectoryAtom);

    agents = [agent(one, {}, "sleeping"), agent(two, {}, "sleeping")];
    await vi.advanceTimersByTimeAsync(75_000);
    expect(h.reads.count).toBe(1);
    expect(h.registry.get(h.directory.agentSandboxStatusAtom(two))).toEqual({ state: "asleep" });
    expect(h.registry.get(h.directory.agentDirectoryAtom)).toBe(before);

    agents = [agent(one, {}, "sleeping")];
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.reads.count).toBe(2);
    expect(h.registry.get(h.directory.agentEnvironmentIdsAtom)).toEqual(new Set([one]));
    expect(h.registry.get(h.directory.agentSandboxStatusAtom(two))).toBeNull();
    expect(h.sandbox.status(two)).toEqual({ state: "unknown" });
    for (const stop of stops) stop();
  });

  it("reports each agent's state as of the time its read started", async () => {
    vi.useFakeTimers();
    const answer = Promise.withResolvers<ReadonlyArray<ListedAgent>>();
    const h = harness(() => answer.promise);
    const stop = h.registry.mount(h.directory.agentDirectoryAtom);
    await vi.advanceTimersByTimeAsync(1_000);
    h.sandbox.observe(EnvironmentId.make("agt_1"), "lost");
    answer.resolve([agent("agt_1", {}, "awake")]);
    await vi.waitFor(() =>
      expect(AsyncResult.isSuccess(h.registry.get(h.directory.agentDirectoryAtom))).toBe(true),
    );
    expect(h.registry.get(h.directory.agentSandboxStatusAtom(EnvironmentId.make("agt_1")))).toEqual(
      { state: "lost" },
    );
    stop();
  });

  it("reports a failed read apart from no agents, and reads again", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const h = harness(async () => {
      calls += 1;
      if (calls === 1) throw new Error("down");
      return [agent("agt_1")];
    });
    const stop = h.registry.mount(h.directory.agentDirectoryAtom);
    await vi.advanceTimersByTimeAsync(0);
    const failed = h.registry.get(h.directory.agentDirectoryAtom);
    expect(AsyncResult.isFailure(failed)).toBe(true);
    expect(h.registry.get(h.directory.agentListAtom).isReady).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toBe(2);
    expect(AsyncResult.getOrThrow(h.registry.get(h.directory.agentDirectoryAtom))).toHaveLength(1);
    h.directory.refreshAgentDirectory(h.registry);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(3);
    stop();
  });

  it("a failed refresh keeps the entries and retries until the list answers", async () => {
    vi.useFakeTimers();
    let calls = 0;
    let down = false;
    const h = harness(async () => {
      calls += 1;
      if (down) throw new Error("down");
      return [agent("agt_1")];
    });
    const stop = h.registry.mount(h.directory.agentEnvironmentIdsAtom);
    await vi.advanceTimersByTimeAsync(0);
    const list = h.registry.get(h.directory.agentListAtom);
    const ids = h.registry.get(h.directory.agentEnvironmentIdsAtom);
    expect(list.isReady).toBe(true);
    down = true;
    h.directory.refreshAgentDirectory(h.registry);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(2);
    const refreshing = h.registry.get(h.directory.agentDirectoryAtom);
    expect(AsyncResult.isSuccess(refreshing) && refreshing.waiting).toBe(true);
    expect(AsyncResult.getOrThrow(refreshing)).toHaveLength(1);
    expect(h.registry.get(h.directory.agentListAtom)).toBe(list);
    expect(h.registry.get(h.directory.agentEnvironmentIdsAtom)).toBe(ids);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toBe(3);
    expect(AsyncResult.isSuccess(h.registry.get(h.directory.agentDirectoryAtom))).toBe(true);
    down = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toBe(3);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toBe(4);
    const settled = h.registry.get(h.directory.agentDirectoryAtom);
    expect(AsyncResult.isSuccess(settled) && !settled.waiting).toBe(true);
    expect(h.registry.get(h.directory.agentListAtom)).toBe(list);
    stop();
  });

  it("backs a failing read off to once a minute, and counts its listing as the tracker's read", async () => {
    vi.useFakeTimers();
    let calls = 0;
    let down = true;
    const h = harness(async () => {
      calls += 1;
      if (down) throw new Error("down");
      return [agent("agt_1")];
    });
    const stop = h.registry.mount(h.directory.agentDirectoryAtom);
    await vi.advanceTimersByTimeAsync(0);
    const times: number[] = [];
    for (let second = 1; second <= 300; second += 1) {
      const before = calls;
      await vi.advanceTimersByTimeAsync(1_000);
      if (calls > before) times.push(second);
    }
    expect(times).toEqual([5, 15, 35, 75, 135, 195, 255]);

    down = false;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(AsyncResult.isSuccess(h.registry.get(h.directory.agentDirectoryAtom))).toBe(true);
    const watch = h.registry.mount(h.directory.agentSandboxStatusAtom(EnvironmentId.make("agt_1")));
    await vi.advanceTimersByTimeAsync(59_000);
    expect(h.reads.count).toBe(0);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.reads.count).toBe(1);
    watch();
    stop();
  });

  it("ignores sandbox changes while the list has not been read", async () => {
    vi.useFakeTimers();
    const h = harness(async () => {
      throw new Error("down");
    });
    const stop = h.registry.mount(h.directory.agentDirectoryAtom);
    await vi.advanceTimersByTimeAsync(0);
    const failed = h.registry.get(h.directory.agentDirectoryAtom);
    expect(AsyncResult.isFailure(failed)).toBe(true);
    h.sandbox.observe(EnvironmentId.make("agt_1"), "sleeping");
    expect(h.registry.get(h.directory.agentDirectoryAtom)).toBe(failed);
    expect(
      h.registry.get(h.directory.agentSandboxStatusAtom(EnvironmentId.make("agt_1"))),
    ).toBeNull();
    stop();
  });

  it("waits for sign-in and lists nothing when signed out", async () => {
    const user = Atom.make<string | null | undefined>(undefined);
    let calls = 0;
    const h = harness(async () => {
      calls += 1;
      return [agent("agt_1")];
    }, user);
    const stop = h.registry.mount(h.directory.agentDirectoryAtom);
    await Promise.resolve();
    expect(AsyncResult.isInitial(h.registry.get(h.directory.agentDirectoryAtom))).toBe(true);
    h.registry.set(user, null);
    expect(AsyncResult.getOrThrow(h.registry.get(h.directory.agentDirectoryAtom))).toEqual([]);
    expect(h.registry.get(h.directory.agentListAtom).isReady).toBe(true);
    h.registry.set(user, "user_1");
    await vi.waitFor(() =>
      expect(AsyncResult.getOrThrow(h.registry.get(h.directory.agentDirectoryAtom))).toHaveLength(
        1,
      ),
    );
    expect(calls).toBe(1);
    stop();
  });

  it("reads each user's list on its own: a new user sees no list until theirs answers", async () => {
    const user = Atom.make<string | null | undefined>("user_1");
    const lists: Record<string, ReadonlyArray<ListedAgent>> = {
      user_1: [agent("agt_1")],
      user_2: [agent("agt_2")],
    };
    let answer: (() => void) | null = null;
    const h = harness(() => {
      const userId = h.registry.get(user) as string;
      return new Promise<ReadonlyArray<ListedAgent>>((resolve) => {
        answer = () => resolve(lists[userId]!);
      });
    }, user);
    const stop = h.registry.mount(h.directory.agentDirectoryAtom);
    answer!();
    await vi.waitFor(() =>
      expect(h.registry.get(h.directory.agentEnvironmentIdsAtom)).toEqual(
        new Set([EnvironmentId.make("agt_1")]),
      ),
    );
    h.registry.set(user, null);
    expect(h.registry.get(h.directory.agentListAtom).entries.size).toBe(0);
    h.registry.set(user, "user_2");
    expect(AsyncResult.isInitial(h.registry.get(h.directory.agentDirectoryAtom))).toBe(true);
    expect(h.registry.get(h.directory.agentListAtom).isReady).toBe(false);
    h.registry.set(user, undefined);
    expect(AsyncResult.isInitial(h.registry.get(h.directory.agentDirectoryAtom))).toBe(true);
    h.registry.set(user, "user_2");
    answer!();
    await vi.waitFor(() =>
      expect(h.registry.get(h.directory.agentEnvironmentIdsAtom)).toEqual(
        new Set([EnvironmentId.make("agt_2")]),
      ),
    );
    expect(h.registry.get(h.directory.isAgentAtom(EnvironmentId.make("agt_2")))).toBe(true);
    expect(h.registry.get(h.directory.isAgentAtom(EnvironmentId.make("agt_1")))).toBe(false);
    expect(h.registry.get(h.directory.isAgentAtom(null))).toBe(false);
    stop();
  });
});
