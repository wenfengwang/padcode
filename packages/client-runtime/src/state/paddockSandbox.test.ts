// @effect-diagnostics globalDate:off -- Tests move the wall clock past the sandbox state cache.
import type { PaddockClient } from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { backgroundRead, createPaddockSandboxActivity } from "./paddockSandbox.ts";
import { toGitError } from "./paddockVcs.ts";

const agentId = EnvironmentId.make("agt_1");

function fakeAgents(initial = "sleeping") {
  const state = { value: initial, gets: 0 };
  const client = {
    agent: () => ({
      get: async () => {
        state.gets += 1;
        return { sandbox: { state: state.value } };
      },
    }),
  } as unknown as PaddockClient;
  return { state, sandbox: createPaddockSandboxActivity(() => client) };
}

function countingRead(sandbox: ReturnType<typeof fakeAgents>["sandbox"], key = "read") {
  const reads = { count: 0 };
  const atom = Atom.make((get) =>
    backgroundRead(
      sandbox,
      get,
      agentId,
      key,
      Effect.sync(() => {
        reads.count += 1;
        return reads.count;
      }).pipe(Effect.mapError((cause) => toGitError("status", "/", cause))),
    ),
  );
  return { atom, reads };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("createPaddockSandboxActivity", () => {
  it("treats only an awake sandbox as awake, and caches the answer for a few seconds", async () => {
    vi.useFakeTimers();
    const { state, sandbox } = fakeAgents("lost");
    expect(await sandbox.isAwake(agentId)).toBe(false);
    state.value = "awake";
    expect(await sandbox.isAwake(agentId)).toBe(false);
    expect(state.gets).toBe(1);
    vi.advanceTimersByTime(5_000);
    expect(await sandbox.isAwake(agentId)).toBe(true);
    expect(state.gets).toBe(2);
  });

  it("lets reads run for one minute after a user action on the agent", async () => {
    vi.useFakeTimers();
    const { state, sandbox } = fakeAgents();
    sandbox.userAction(agentId);
    expect(await sandbox.isAwake(agentId)).toBe(true);
    expect(state.gets).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(await sandbox.isAwake(agentId)).toBe(false);
    expect(state.gets).toBe(1);
  });

  it("tells listeners when the user acts and stops rechecking once nobody listens", async () => {
    vi.useFakeTimers();
    const { state, sandbox } = fakeAgents();
    const woken = vi.fn();
    const stop = sandbox.onAwake(agentId, woken);
    sandbox.userAction(agentId);
    expect(woken).toHaveBeenCalledTimes(1);
    stop();
    vi.advanceTimersByTime(60_000);
    expect(state.gets).toBe(0);
  });
});

describe("backgroundRead", () => {
  it("keeps the last value while the sandbox sleeps and reads again when the user acts", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { state, sandbox } = fakeAgents("awake");
    const { atom, reads } = countingRead(sandbox);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);
    await expect.poll(() => AsyncResult.getOrElse(registry.get(atom), () => 0)).toBe(1);

    state.value = "sleeping";
    vi.setSystemTime(Date.now() + 6_000);
    registry.refresh(atom);
    await expect.poll(() => state.gets).toBe(2);
    await expect.poll(() => AsyncResult.isWaiting(registry.get(atom))).toBe(false);
    expect(AsyncResult.getOrElse(registry.get(atom), () => 0)).toBe(1);
    expect(reads.count).toBe(1);

    sandbox.userAction(agentId);
    await expect.poll(() => AsyncResult.getOrElse(registry.get(atom), () => 0)).toBe(2);
    unmount();
  });

  it("shows offline without reading while the sandbox sleeps and nothing is known yet, and loads after a user action", async () => {
    const { state, sandbox } = fakeAgents();
    const { atom, reads } = countingRead(sandbox);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);
    await expect.poll(() => state.gets).toBe(1);
    expect(reads.count).toBe(0);
    expect(AsyncResult.isInitial(registry.get(atom))).toBe(true);
    expect(sandbox.isAsleep(agentId)).toBe(true);

    const changes = vi.fn();
    sandbox.subscribe(changes);
    sandbox.userAction(agentId);
    expect(sandbox.isAsleep(agentId)).toBe(false);
    expect(changes).toHaveBeenCalled();
    await expect.poll(() => reads.count).toBe(1);
    unmount();
  });

  it("shows the last value of an earlier atom for the same key while the sandbox sleeps", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { state, sandbox } = fakeAgents("awake");
    const first = countingRead(sandbox, "shared");
    const registry = AtomRegistry.make();
    const unmount = registry.mount(first.atom);
    await expect.poll(() => AsyncResult.getOrElse(registry.get(first.atom), () => 0)).toBe(1);
    unmount();

    state.value = "sleeping";
    vi.setSystemTime(Date.now() + 6_000);
    const second = countingRead(sandbox, "shared");
    const unmountSecond = registry.mount(second.atom);
    await expect.poll(() => AsyncResult.getOrElse(registry.get(second.atom), () => 0)).toBe(1);
    expect(second.reads.count).toBe(0);
    unmountSecond();
  });
});
