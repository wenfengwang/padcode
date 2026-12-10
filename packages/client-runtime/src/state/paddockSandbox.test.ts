import type { PaddockClient } from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { backgroundRead, createPaddockSandboxActivity } from "./paddockSandbox.ts";
import { toGitError } from "./paddockVcs.ts";

const agentId = EnvironmentId.make("agt_1");

function fakeAgents() {
  const state = { value: "sleeping", gets: 0 };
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

describe("createPaddockSandboxActivity", () => {
  it("asks for the agent, which never wakes the sandbox, and treats only sleeping as asleep", async () => {
    const { state, sandbox } = fakeAgents();
    expect(await sandbox.isAwake(agentId)).toBe(false);
    state.value = "awake";
    expect(await sandbox.isAwake(agentId)).toBe(true);
    expect(state.gets).toBe(2);
    const other = fakeAgents();
    other.state.value = "lost";
    expect(await other.sandbox.isAwake(agentId)).toBe(true);
  });

  it("lets reads run for a minute after a user action on the agent", async () => {
    const { state, sandbox } = fakeAgents();
    sandbox.userAction(agentId);
    expect(await sandbox.isAwake(agentId)).toBe(true);
    expect(state.gets).toBe(0);
  });
});

describe("backgroundRead", () => {
  it("keeps the last value while the sandbox sleeps and reads once it is awake", async () => {
    const { state, sandbox } = fakeAgents();
    state.value = "awake";
    let reads = 0;
    const atom = Atom.make((get) =>
      backgroundRead(
        sandbox,
        get,
        agentId,
        Effect.sync(() => {
          reads += 1;
          return reads;
        }),
        (cause) => toGitError("status", "/", cause),
      ),
    );
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);
    await expect.poll(() => AsyncResult.getOrElse(registry.get(atom), () => 0)).toBe(1);

    state.value = "sleeping";
    registry.refresh(atom);
    await expect.poll(() => state.gets).toBe(2);
    await expect.poll(() => AsyncResult.isWaiting(registry.get(atom))).toBe(false);
    expect(AsyncResult.getOrElse(registry.get(atom), () => 0)).toBe(1);
    expect(reads).toBe(1);

    sandbox.userAction(agentId);
    registry.refresh(atom);
    await expect.poll(() => AsyncResult.getOrElse(registry.get(atom), () => 0)).toBe(2);
    unmount();
  });

  it("waits for the sandbox to wake when there is no value yet", async () => {
    const { state, sandbox } = fakeAgents();
    let reads = 0;
    const atom = Atom.make((get) =>
      backgroundRead(
        sandbox,
        get,
        agentId,
        Effect.sync(() => {
          reads += 1;
          return reads;
        }),
        (cause) => toGitError("status", "/", cause),
      ),
    );
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);
    await expect.poll(() => state.gets).toBe(1);
    expect(reads).toBe(0);
    expect(AsyncResult.isInitial(registry.get(atom))).toBe(true);
    unmount();
  });
});
