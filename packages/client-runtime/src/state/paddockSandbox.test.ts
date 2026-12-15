// @effect-diagnostics globalDate:off -- Tests move the wall clock past the sandbox state cache.
import type { PaddockClient } from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  backgroundRead,
  createPaddockSandboxActivity,
  sandboxConnectionPhase,
  sandboxWakeFailure,
  sandboxWakeFailureText,
} from "./paddockSandbox.ts";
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

const RETRY_AT = "2030-01-01T00:00:30.000Z";

function wakeFailed(message = "the sandbox did not wake") {
  return {
    status: 503,
    code: "unavailable",
    reason: "wake_failed",
    message,
    details: { retryAt: RETRY_AT },
  };
}

describe("sandboxWakeFailure", () => {
  it("reads Paddock's wake_failed answer, the Padcode API's pass-through and wrapped causes", () => {
    const expected = {
      message: "the sandbox did not wake",
      retryAt: Date.parse(RETRY_AT),
      forking: false,
    };
    expect(sandboxWakeFailure(wakeFailed())).toEqual(expected);
    expect(
      sandboxWakeFailure({
        status: 503,
        code: "wake_failed",
        message: "the sandbox did not wake",
        retryAt: RETRY_AT,
      }),
    ).toEqual(expected);
    expect(sandboxWakeFailure({ detail: "read failed", cause: wakeFailed() })).toEqual(expected);
  });

  it("reads Paddock's 503 forking answer, which carries no retry time, as retryable at once", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-14T06:00:00.000Z"));
    expect(
      sandboxWakeFailure({
        status: 503,
        code: "unavailable",
        reason: "forking",
        message: "agent is forking",
        retryAfterMs: null,
      }),
    ).toEqual({
      message: "agent is forking",
      retryAt: Date.parse("2026-12-14T06:00:00.000Z"),
      forking: true,
    });
    expect(
      sandboxWakeFailure({ status: 503, code: "forking", message: "agent is forking" })?.forking,
    ).toBe(true);
    vi.useRealTimers();
  });

  it("shows the retry time only while it is ahead", () => {
    const failure = { message: "quota", retryAt: Date.parse(RETRY_AT), forking: false };
    expect(sandboxWakeFailureText(failure, false)).toMatch(/^启动失败 · quota · .+/);
    expect(sandboxWakeFailureText(failure, true)).toBe("启动失败 · quota");
    expect(sandboxWakeFailureText({ ...failure, forking: true }, true)).toBe("Forking · quota");
  });

  it("ignores other failures", () => {
    expect(sandboxWakeFailure({ status: 503, code: "unavailable", reason: "sleeping" })).toBeNull();
    expect(
      sandboxWakeFailure({ status: 503, reason: "wake_failed", details: { retryAt: "soon" } }),
    ).toBeNull();
    expect(sandboxWakeFailure(new Error("boom"))).toBeNull();
    expect(sandboxWakeFailure(null)).toBeNull();
  });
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

describe("sandboxConnectionPhase", () => {
  it("is connected until the sandbox is seen asleep, offline then, and an error after a failed wake", async () => {
    vi.useFakeTimers();
    const { state, sandbox } = fakeAgents("awake");
    expect(sandboxConnectionPhase(sandbox, agentId)).toBe("connected");
    expect(state.gets).toBe(0);
    state.value = "sleeping";
    await sandbox.isAwake(agentId);
    expect(sandboxConnectionPhase(sandbox, agentId)).toBe("offline");
    sandbox.reportFailure(agentId, wakeFailed());
    expect(sandboxConnectionPhase(sandbox, agentId)).toBe("error");
    sandbox.userAction(agentId);
    expect(sandboxConnectionPhase(sandbox, agentId)).toBe("connected");
    expect(state.gets).toBe(1);
  });
});

describe("wake failures", () => {
  it("ends the user's window so background reads never wake the sandbox, and rechecks at retryAt", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(RETRY_AT) - 30_000);
    const { state, sandbox } = fakeAgents();
    const woken = vi.fn();
    const changes = vi.fn();
    sandbox.onAwake(agentId, woken);
    sandbox.subscribe(changes);
    sandbox.userAction(agentId);
    woken.mockClear();

    expect(sandbox.reportFailure(agentId, new Error("boom"))).toBe(false);
    expect(sandbox.reportFailure(agentId, wakeFailed())).toBe(true);
    expect(sandbox.wakeFailure(agentId)).toEqual({
      message: "the sandbox did not wake",
      retryAt: Date.parse(RETRY_AT),
      forking: false,
    });
    expect(changes).toHaveBeenCalled();
    expect(await sandbox.isAwake(agentId)).toBe(false);
    expect(state.gets).toBe(0);

    vi.advanceTimersByTime(30_000);
    expect(woken).toHaveBeenCalledTimes(1);
    expect(sandbox.wakeFailure(agentId)).not.toBeNull();
    expect(await sandbox.isAwake(agentId)).toBe(false);
  });

  it("clears the failure when the user acts again or the sandbox is seen awake", async () => {
    vi.useFakeTimers();
    const { state, sandbox } = fakeAgents();
    sandbox.reportFailure(agentId, wakeFailed());
    sandbox.userAction(agentId);
    expect(sandbox.wakeFailure(agentId)).toBeNull();

    sandbox.reportFailure(agentId, wakeFailed());
    state.value = "awake";
    vi.advanceTimersByTime(5_000);
    expect(await sandbox.isAwake(agentId)).toBe(true);
    expect(sandbox.wakeFailure(agentId)).toBeNull();
  });
});

describe("backgroundRead", () => {
  function failingRead(sandbox: ReturnType<typeof fakeAgents>["sandbox"], fail: { on: boolean }) {
    const reads = { count: 0 };
    const atom = Atom.make((get) =>
      backgroundRead(
        sandbox,
        get,
        agentId,
        "failing",
        Effect.suspend(() => {
          reads.count += 1;
          return fail.on ? Effect.fail(wakeFailed()) : Effect.succeed(reads.count);
        }),
      ),
    );
    return { atom, reads };
  }

  it("passes an ordinary failure through without recording a failed wake", async () => {
    const { sandbox } = fakeAgents("awake");
    const atom = Atom.make((get) =>
      backgroundRead(sandbox, get, agentId, "unrelated", Effect.fail("not a repo")),
    );
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);
    await expect.poll(() => AsyncResult.isFailure(registry.get(atom))).toBe(true);
    const result = registry.get(atom);
    expect(AsyncResult.isFailure(result) ? Cause.squash(result.cause) : null).toBe("not a repo");
    expect(sandbox.wakeFailure(agentId)).toBeNull();
    unmount();
  });

  it("stays failed, not loading, when it rechecks at retryAt with nothing known", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "setInterval", "clearTimeout", "clearInterval"],
    });
    vi.setSystemTime(Date.parse(RETRY_AT) - 30_000);
    const { sandbox } = fakeAgents("awake");
    const { atom } = failingRead(sandbox, { on: true });
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isFailure(registry.get(atom))).toBe(true));
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(AsyncResult.isWaiting(registry.get(atom))).toBe(false));
    expect(AsyncResult.isFailure(registry.get(atom))).toBe(true);
    unmount();
  });

  it("fails at once on a failed wake when nothing is known, instead of waiting", async () => {
    const { sandbox } = fakeAgents("awake");
    const { atom } = failingRead(sandbox, { on: true });
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);
    await expect.poll(() => AsyncResult.isFailure(registry.get(atom))).toBe(true);
    expect(sandbox.wakeFailure(agentId)).not.toBeNull();
    unmount();
  });

  it("keeps the last value on a failed wake", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { sandbox } = fakeAgents("awake");
    const fail = { on: false };
    const { atom, reads } = failingRead(sandbox, fail);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);
    await expect.poll(() => AsyncResult.getOrElse(registry.get(atom), () => 0)).toBe(1);

    fail.on = true;
    registry.refresh(atom);
    await expect.poll(() => reads.count).toBe(2);
    await expect.poll(() => AsyncResult.isWaiting(registry.get(atom))).toBe(false);
    expect(AsyncResult.getOrElse(registry.get(atom), () => 0)).toBe(1);
    expect(sandbox.wakeFailure(agentId)).not.toBeNull();
    unmount();
  });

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

  it("builds each waiting read once when the first check sees the sandbox awake", async () => {
    const { sandbox } = fakeAgents("awake");
    const builds = { count: 0 };
    const reads = { count: 0 };
    const atoms = ["first", "second"].map((key) =>
      Atom.make((get) => {
        builds.count += 1;
        return backgroundRead(
          sandbox,
          get,
          agentId,
          key,
          Effect.sync(() => {
            reads.count += 1;
            return reads.count;
          }),
        );
      }),
    );
    const registry = AtomRegistry.make();
    const unmounts = atoms.map((atom) => registry.mount(atom));
    await expect.poll(() => reads.count).toBe(2);
    expect(builds.count).toBe(2);
    for (const unmount of unmounts) unmount();
  });

  it("reads when the user acts while the sandbox state is still being asked for", async () => {
    const answer = Promise.withResolvers<void>();
    let gets = 0;
    const client = {
      agent: () => ({
        get: async () => {
          gets += 1;
          await answer.promise;
          return { sandbox: { state: "sleeping" } };
        },
      }),
    } as unknown as PaddockClient;
    const sandbox = createPaddockSandboxActivity(() => client);
    const { atom, reads } = countingRead(sandbox, "pending-check");
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);
    await expect.poll(() => gets).toBe(1);
    sandbox.userAction(agentId);
    answer.resolve();
    await expect.poll(() => reads.count).toBe(1);
    expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true);
    unmount();
  });

  function flakyAgents(state: { ready: boolean; fails: boolean; value: string }) {
    const asked = { count: 0 };
    const client = {
      agent: () => ({
        get: async () => {
          if (state.fails) throw new Error("network");
          return { sandbox: { state: state.value } };
        },
      }),
    } as unknown as PaddockClient;
    const sandbox = createPaddockSandboxActivity(() => {
      asked.count += 1;
      if (!state.ready) throw new Error("The Paddock client is not ready before sign-in.");
      return client;
    });
    return { asked, sandbox };
  }

  it("never reads while the sandbox state cannot be read, and reads once the sandbox is seen awake", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const state = { ready: false, fails: false, value: "awake" };
    const { asked, sandbox } = flakyAgents(state);
    const { atom, reads } = countingRead(sandbox);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(asked.count).toBe(1));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(asked.count).toBe(2);
    expect(reads.count).toBe(0);
    expect(AsyncResult.isInitial(registry.get(atom))).toBe(true);

    state.ready = true;
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(reads.count).toBe(1));
    unmount();
  });

  it("never reads when asking for the state fails, also after the sandbox was seen awake", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const state = { ready: true, fails: false, value: "awake" };
    const { sandbox } = flakyAgents(state);
    const first = countingRead(sandbox, "first");
    const registry = AtomRegistry.make();
    const unmountFirst = registry.mount(first.atom);
    await vi.waitFor(() => expect(first.reads.count).toBe(1));

    state.fails = true;
    vi.setSystemTime(Date.now() + 6_000);
    const second = countingRead(sandbox, "second");
    const unmountSecond = registry.mount(second.atom);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(second.reads.count).toBe(0);

    state.fails = false;
    state.value = "sleeping";
    await vi.advanceTimersByTimeAsync(10_000);
    expect(second.reads.count).toBe(0);

    state.value = "awake";
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(second.reads.count).toBe(1));
    unmountFirst();
    unmountSecond();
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
