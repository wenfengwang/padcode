import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  agentDisplayName,
  agentMachineLabel,
  createAgentDirectory,
  type ListedAgent,
} from "./directory.ts";

function agent(id: string, metadata: Record<string, unknown> = {}): ListedAgent {
  return { id, metadata, grants: [] } as unknown as ListedAgent;
}

function fakeSandbox() {
  const asleep = new Set<string>();
  const watchers = new Set<() => void>();
  return {
    asleep,
    sleep(id: string) {
      asleep.add(id);
      for (const watcher of Array.from(watchers)) watcher();
    },
    sandbox: {
      isAsleep: (id: EnvironmentId) => asleep.has(id),
      wakeFailure: () => null,
      subscribe: (listener: () => void) => {
        watchers.add(listener);
        return () => watchers.delete(listener);
      },
    },
  };
}

function harness(
  fetchAgents: () => Promise<ReadonlyArray<ListedAgent>>,
  userIdAtom?: Atom.Atom<string | null | undefined>,
) {
  const sandbox = fakeSandbox();
  const directory = createAgentDirectory({
    fetchAgents,
    toError: (cause) => String(cause),
    sandbox: sandbox.sandbox,
    label: "test",
    ...(userIdAtom === undefined ? {} : { userIdAtom }),
  });
  const registry = AtomRegistry.make();
  return { directory, registry, sandbox };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("agent labels", () => {
  it("falls back from the machine name to the name to the id, trimmed", () => {
    expect(agentMachineLabel(agent("agt_1", { machineName: "  box  ", name: "Main" }))).toBe("box");
    expect(agentMachineLabel(agent("agt_1", { machineName: "  ", name: " Main " }))).toBe("Main");
    expect(agentMachineLabel(agent("agt_1", { machineName: 3, name: "" }))).toBe("agt_1");
    expect(agentDisplayName(agent("agt_1", { name: " Main " }))).toBe("Main");
    expect(agentDisplayName(agent("agt_1"))).toBe("agt_1");
  });
});

describe("agent directory", () => {
  it("is ready once the list has been read, with entries per agent", async () => {
    const h = harness(async () => [agent("agt_1", { name: "One", machineName: "box" })]);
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
      machineLabel: "box",
      connection: "connected",
    });
    expect(h.registry.get(h.directory.agentEnvironmentIdsAtom)).toEqual(new Set([id]));
    expect(h.registry.get(h.directory.agentEntryAtom(EnvironmentId.make("agt_2")))).toBeNull();
    stop();
  });

  it("takes an agent's connection from its sandbox and keeps unchanged entries", async () => {
    const h = harness(async () => [agent("agt_1"), agent("agt_2")]);
    const stop = h.registry.mount(h.directory.agentDirectoryAtom);
    await vi.waitFor(() =>
      expect(AsyncResult.isSuccess(h.registry.get(h.directory.agentDirectoryAtom))).toBe(true),
    );
    const before = AsyncResult.getOrThrow(h.registry.get(h.directory.agentDirectoryAtom));
    h.sandbox.sleep("agt_2");
    const after = AsyncResult.getOrThrow(h.registry.get(h.directory.agentDirectoryAtom));
    expect(after[0]).toBe(before[0]);
    expect(after[1]?.connection).toBe("offline");
    expect(h.registry.get(h.directory.agentConnectionPhaseAtom(EnvironmentId.make("agt_2")))).toBe(
      "offline",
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
    expect(calls).toBe(4);
    const settled = h.registry.get(h.directory.agentDirectoryAtom);
    expect(AsyncResult.isSuccess(settled) && !settled.waiting).toBe(true);
    expect(h.registry.get(h.directory.agentListAtom)).toBe(list);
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
    h.sandbox.sleep("agt_1");
    expect(h.registry.get(h.directory.agentDirectoryAtom)).toBe(failed);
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
