// @effect-diagnostics globalDate:off -- Tests move the wall clock past the sandbox state cache.
import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  backgroundRead,
  createPaddockSandboxActivity,
  execInAwakeSandbox,
  inAwakeSandbox,
  type SandboxReport,
  type SandboxState,
  sandboxWakeFailure,
} from "./paddockSandbox.ts";
import { toGitError } from "./paddockVcs.ts";

const agentId = EnvironmentId.make("agt_1");

function fakeAgents(initial = "sleeping", active: () => boolean = () => true) {
  const state = { value: initial, gets: 0, fails: false };
  const sandbox = createPaddockSandboxActivity({
    readAgents: async () => {
      state.gets += 1;
      if (state.fails) throw new Error("network");
      return [{ id: agentId, sandbox: { state: state.value as SandboxState } }];
    },
    isActive: active,
  });
  return { state, sandbox };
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
      reason: "wake_failed",
      message: "the sandbox did not wake",
      retryAt: Date.parse(RETRY_AT),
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

  it("reads Paddock's 503 forking answer, which carries no retry time", () => {
    expect(
      sandboxWakeFailure({
        status: 503,
        code: "unavailable",
        reason: "forking",
        message: "agent is forking",
        retryAfterMs: null,
      }),
    ).toEqual({ reason: "forking", message: "agent is forking", retryAt: null });
    expect(
      sandboxWakeFailure({ status: 503, code: "forking", message: "agent is forking" })?.reason,
    ).toBe("forking");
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

function forking(message = "agent is forking") {
  return { status: 503, code: "unavailable", reason: "forking", message };
}

describe("createPaddockSandboxActivity", () => {
  it("answers from the last report without reading: awake only while a recent report says so", async () => {
    vi.useFakeTimers();
    const { state, sandbox } = fakeAgents("awake");
    expect(await sandbox.isAwake(agentId)).toBe(false);
    sandbox.observe(agentId, "lost");
    expect(await sandbox.isAwake(agentId)).toBe(false);
    sandbox.observe(agentId, "awake");
    expect(await sandbox.isAwake(agentId)).toBe(true);
    vi.advanceTimersByTime(89_000);
    expect(await sandbox.isAwake(agentId)).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(await sandbox.isAwake(agentId)).toBe(false);
    expect(state.gets).toBe(0);
  });

  it("reads every agent's state in one request, and at most once a minute whatever asks", async () => {
    vi.useFakeTimers();
    const other = EnvironmentId.make("agt_2");
    let reads = 0;
    const sandbox = createPaddockSandboxActivity({
      readAgents: async () => {
        reads += 1;
        return [
          { id: agentId, sandbox: { state: "awake" } },
          { id: other, sandbox: { state: "sleeping" } },
        ];
      },
    });
    const stops = [sandbox.watchStatus(agentId), sandbox.watchStatus(other)];
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toBe(1);
    expect(await Promise.all([sandbox.isAwake(agentId), sandbox.isAwake(other)])).toEqual([
      true,
      false,
    ]);
    expect(sandbox.status(other)).toEqual({ state: "asleep" });
    stops.push(sandbox.onAwake(other, () => {}));
    sandbox.userAction(other);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(reads).toBe(1);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(reads).toBeLessThanOrEqual(5);
    for (const stop of stops) stop();
  });

  it("counts a listing someone else asked for as its own read", async () => {
    vi.useFakeTimers();
    const { state, sandbox } = fakeAgents("awake");
    await sandbox.listing();
    state.value = "sleeping";
    const stop = sandbox.watchStatus(agentId);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(state.gets).toBe(1);
    expect(sandbox.status(agentId)).toEqual({ state: "awake" });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(state.gets).toBe(2);
    expect(sandbox.status(agentId)).toEqual({ state: "asleep" });
    stop();
  });

  it("lets reads run for one minute after a user action, then reads the states once", async () => {
    vi.useFakeTimers();
    const { state, sandbox } = fakeAgents();
    sandbox.userAction(agentId);
    expect(await sandbox.isAwake(agentId)).toBe(true);
    expect(state.gets).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.gets).toBe(1);
    expect(await sandbox.isAwake(agentId)).toBe(false);
    expect(state.gets).toBe(1);
  });

  it("tells listeners when the user acts and stops rechecking once nobody listens", async () => {
    vi.useFakeTimers();
    const { state, sandbox } = fakeAgents();
    const woken = vi.fn();
    const stop = sandbox.onAwake(agentId, woken);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.gets).toBe(1);
    sandbox.userAction(agentId);
    expect(woken).toHaveBeenCalledTimes(1);
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.gets).toBe(2);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(state.gets).toBe(2);
  });

  it("reads again a minute after a failed read, and keeps the last report for the status", async () => {
    vi.useFakeTimers();
    const { state, sandbox } = fakeAgents("awake");
    const stop = sandbox.watchStatus(agentId);
    await vi.advanceTimersByTimeAsync(0);
    expect(await sandbox.isAwake(agentId)).toBe(true);
    state.fails = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.gets).toBe(2);
    expect(sandbox.status(agentId)).toEqual({ state: "awake" });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(state.gets).toBe(2);
    expect(await sandbox.isAwake(agentId)).toBe(false);
    state.fails = false;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(state.gets).toBe(3);
    expect(await sandbox.isAwake(agentId)).toBe(true);
    stop();
  });
});

describe("an agent that is gone", () => {
  const other = EnvironmentId.make("agt_2");

  function listedAgents(ids: { value: ReadonlyArray<EnvironmentId> }) {
    const reads = { count: 0 };
    const sandbox = createPaddockSandboxActivity({
      readAgents: async () => {
        reads.count += 1;
        return ids.value.map((id) => ({ id, sandbox: { state: "awake" as const } }));
      },
    });
    return { reads, sandbox };
  }

  it("is dropped by a list that no longer has it: its reads stop, also in the user's minute", async () => {
    vi.useFakeTimers({ now: 1_000 });
    const ids = { value: [agentId, other] };
    const { sandbox } = listedAgents(ids);
    await sandbox.listing();
    sandbox.userAction(agentId);
    expect(await sandbox.isAwake(agentId)).toBe(true);
    const changes = vi.fn();
    sandbox.subscribe(changes);

    ids.value = [other];
    vi.advanceTimersByTime(1);
    await sandbox.listing();
    expect(sandbox.status(agentId)).toEqual({ state: "unknown" });
    expect(await sandbox.isAwake(agentId)).toBe(false);
    expect(await sandbox.isAwake(other)).toBe(true);
    expect(changes).toHaveBeenCalled();
  });

  it("keeps a report newer than the list that does not have it", async () => {
    vi.useFakeTimers({ now: 1_000 });
    const answer = Promise.withResolvers<ReadonlyArray<SandboxReport>>();
    const sandbox = createPaddockSandboxActivity({ readAgents: () => answer.promise });
    const listing = sandbox.listing();
    vi.advanceTimersByTime(1);
    sandbox.observe(agentId, "awake");
    answer.resolve([]);
    await listing;
    expect(sandbox.status(agentId)).toEqual({ state: "awake" });
  });

  it("is not brought back by a report of a request that started before it was found gone", async () => {
    vi.useFakeTimers({ now: 1_000 });
    const { sandbox } = listedAgents({ value: [] });
    sandbox.observe(agentId, "awake", 0);
    sandbox.reportGone(agentId, 1_000);
    sandbox.observe(agentId, "awake", 500);
    expect(sandbox.status(agentId)).toEqual({ state: "unknown" });
    expect(await sandbox.isAwake(agentId)).toBe(false);
    sandbox.observe(agentId, "awake", 2_000);
    expect(sandbox.status(agentId)).toEqual({ state: "awake" });
  });

  it("tells listeners each list it reads on its own, and not one someone else asked for", async () => {
    vi.useFakeTimers();
    const ids = { value: [agentId] };
    const { sandbox } = listedAgents(ids);
    const lists = vi.fn();
    sandbox.onListing(lists);
    await sandbox.listing();
    const stop = sandbox.watchStatus(agentId);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(lists).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(lists).toHaveBeenCalledExactlyOnceWith([{ id: agentId, sandbox: { state: "awake" } }]);
    stop();
  });

  it("is forgotten when Paddock answers it is not found, and the list is read again at most once a minute", async () => {
    vi.useFakeTimers({ now: 0 });
    const ids = { value: [agentId] };
    const { reads, sandbox } = listedAgents(ids);
    const stop = sandbox.watchStatus(agentId);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads.count).toBe(1);
    sandbox.userAction(agentId);

    await vi.advanceTimersByTimeAsync(30_000);
    sandbox.reportGone(agentId);
    expect(await sandbox.isAwake(agentId)).toBe(false);
    expect(sandbox.status(agentId)).toEqual({ state: "unknown" });
    expect(reads.count).toBe(1);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads.count).toBe(2);
    expect(sandbox.status(agentId)).toEqual({ state: "awake" });
    sandbox.reportGone(agentId, 59_000);
    expect(sandbox.status(agentId)).toEqual({ state: "awake" });

    ids.value = [];
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reads.count).toBe(3);
    sandbox.reportGone(agentId);
    expect(reads.count).toBe(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reads.count).toBe(4);
    stop();
  });

  it("is reported by an exec the Padcode API answers 404 not_found, and not by a program the sandbox lacks", async () => {
    vi.useFakeTimers({ now: 1_000 });
    const { reads, sandbox } = listedAgents({ value: [] });
    sandbox.observe(agentId, "awake", 0);
    const missing = { status: 404, code: "command_not_found", message: "rg is not installed" };
    await expect(execInAwakeSandbox(sandbox, agentId, () => Promise.reject(missing))).rejects.toBe(
      missing,
    );
    expect(sandbox.status(agentId)).toEqual({ state: "awake" });

    const gone = { status: 404, code: "not_found", message: "Not found" };
    await expect(execInAwakeSandbox(sandbox, agentId, () => Promise.reject(gone))).rejects.toBe(
      gone,
    );
    expect(sandbox.status(agentId)).toEqual({ state: "unknown" });
    expect(await sandbox.isAwake(agentId)).toBe(false);
    expect(reads.count).toBe(1);
  });
});

describe("status", () => {
  it("is unknown until Paddock reports the state, then follows its reports", () => {
    const { state, sandbox } = fakeAgents();
    expect(sandbox.status(agentId)).toEqual({ state: "unknown" });
    sandbox.observe(agentId, "awake");
    expect(sandbox.status(agentId)).toEqual({ state: "awake" });
    sandbox.observe(agentId, "sleeping");
    expect(sandbox.status(agentId)).toEqual({ state: "asleep" });
    sandbox.observe(agentId, "lost");
    expect(sandbox.status(agentId)).toEqual({ state: "lost" });
    expect(state.gets).toBe(0);
  });

  it("orders reports by the time their request started", async () => {
    const answers: Array<(state: SandboxState) => void> = [];
    vi.useFakeTimers({ now: 10_000 });
    const sandbox = createPaddockSandboxActivity({
      readAgents: () =>
        new Promise<ReadonlyArray<SandboxReport>>((resolve) =>
          answers.push((state) => resolve([{ id: agentId, sandbox: { state } }])),
        ),
    });
    const stop = sandbox.watchStatus(agentId);
    await vi.advanceTimersByTimeAsync(0);
    sandbox.observe(agentId, "awake", 10_001);
    answers[0]!("sleeping");
    await vi.advanceTimersByTimeAsync(0);
    stop();
    expect(sandbox.status(agentId)).toEqual({ state: "awake" });
    sandbox.observe(agentId, "sleeping", 0);
    expect(sandbox.status(agentId)).toEqual({ state: "awake" });
  });

  it("is the same object until it changes", () => {
    const { sandbox } = fakeAgents();
    sandbox.reportFailure(agentId, wakeFailed(), 1_000);
    const first = sandbox.status(agentId);
    expect(sandbox.status(agentId)).toBe(first);
    sandbox.observe(agentId, "awake", 2_000);
    expect(sandbox.status(agentId)).not.toBe(first);
  });

  it("does not show the user's minute as awake, and reads the states once it ends", async () => {
    vi.useFakeTimers();
    const { state, sandbox } = fakeAgents();
    sandbox.observe(agentId, "lost");
    sandbox.userAction(agentId);
    expect(sandbox.status(agentId)).toEqual({ state: "lost" });
    state.value = "awake";
    await vi.advanceTimersByTimeAsync(59_000);
    expect(state.gets).toBe(0);
    expect(sandbox.status(agentId)).toEqual({ state: "lost" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.gets).toBe(1);
    expect(sandbox.status(agentId)).toEqual({ state: "awake" });
  });

  it("reads the states while a view shows one that is a minute old, only while active and out of the user's minute", async () => {
    vi.useFakeTimers();
    const active = { value: true };
    const { state, sandbox } = fakeAgents("sleeping", () => active.value);
    sandbox.observe(agentId, "awake");
    const stop = sandbox.watchStatus(agentId);
    const again = sandbox.watchStatus(agentId);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(state.gets).toBe(0);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(state.gets).toBe(1);
    expect(sandbox.status(agentId)).toEqual({ state: "asleep" });

    active.value = false;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(state.gets).toBe(1);
    active.value = true;
    sandbox.userAction(agentId);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(state.gets).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(state.gets).toBe(2);

    stop();
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.gets).toBe(3);
    again();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(state.gets).toBe(3);
  });
});

describe("wake failures", () => {
  const FAILED_AT = Date.parse(RETRY_AT) - 30_000;

  it("shows a failed wake with its reason and drops the retry time once it passes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(FAILED_AT);
    const { sandbox } = fakeAgents();
    sandbox.reportFailure(agentId, wakeFailed("no capacity"));
    expect(sandbox.status(agentId)).toEqual({
      state: "wakeFailed",
      failure: { reason: "wake_failed", message: "no capacity", retryAt: Date.parse(RETRY_AT) },
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sandbox.status(agentId)).toEqual({
      state: "wakeFailed",
      failure: { reason: "wake_failed", message: "no capacity", retryAt: null },
    });
  });

  it("ends a failed wake on a newer awake or lost report, or a newer sleeping one after retryAt", () => {
    const failedThen = (state: SandboxState, at: number) => {
      const { sandbox } = fakeAgents();
      sandbox.reportFailure(agentId, wakeFailed(), FAILED_AT);
      sandbox.observe(agentId, state, at);
      return sandbox.status(agentId).state;
    };
    expect(failedThen("awake", FAILED_AT + 1)).toBe("awake");
    expect(failedThen("lost", FAILED_AT + 1)).toBe("lost");
    expect(failedThen("sleeping", FAILED_AT + 1)).toBe("wakeFailed");
    expect(failedThen("sleeping", Date.parse(RETRY_AT))).toBe("asleep");
    expect(failedThen("awake", FAILED_AT - 1)).toBe("wakeFailed");
  });

  it("ends a fork only on a newer awake or lost report", () => {
    const forkedThen = (state: SandboxState) => {
      const { sandbox } = fakeAgents();
      sandbox.reportFailure(agentId, forking(), FAILED_AT);
      sandbox.observe(agentId, state, Date.parse(RETRY_AT) + 60_000);
      return sandbox.status(agentId).state;
    };
    expect(forkedThen("sleeping")).toBe("wakeFailed");
    expect(forkedThen("awake")).toBe("awake");
    expect(forkedThen("lost")).toBe("lost");
  });

  it("orders failures by the time their request started", () => {
    const { sandbox } = fakeAgents();
    sandbox.observe(agentId, "awake", FAILED_AT + 10);
    sandbox.reportFailure(agentId, wakeFailed(), FAILED_AT);
    expect(sandbox.status(agentId)).toEqual({ state: "awake" });
    sandbox.reportFailure(agentId, wakeFailed("later"), FAILED_AT + 20);
    sandbox.reportFailure(agentId, wakeFailed("earlier"), FAILED_AT + 15);
    expect(sandbox.status(agentId)).toMatchObject({
      state: "wakeFailed",
      failure: { message: "later" },
    });
  });

  it("ends the user's window so background reads never wake the sandbox, and rechecks at retryAt", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(FAILED_AT);
    const { state, sandbox } = fakeAgents();
    const woken = vi.fn();
    const changes = vi.fn();
    sandbox.onAwake(agentId, woken);
    sandbox.subscribe(changes);
    sandbox.userAction(agentId);
    woken.mockClear();

    expect(sandbox.reportFailure(agentId, new Error("boom"))).toBe(false);
    expect(sandbox.reportFailure(agentId, wakeFailed())).toBe(true);
    expect(changes).toHaveBeenCalled();
    expect(await sandbox.isAwake(agentId)).toBe(false);
    expect(state.gets).toBe(1);

    state.value = "awake";
    await vi.advanceTimersByTimeAsync(30_000);
    expect(woken).toHaveBeenCalledTimes(1);
    expect(await sandbox.isAwake(agentId)).toBe(false);
    expect(state.gets).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(state.gets).toBe(2);
    expect(woken).toHaveBeenCalledTimes(2);
    expect(await sandbox.isAwake(agentId)).toBe(true);
    expect(sandbox.status(agentId)).toEqual({ state: "awake" });
  });

  it("keeps showing a failed wake through a user action, which still lets reads run", async () => {
    const { sandbox } = fakeAgents();
    sandbox.reportFailure(agentId, wakeFailed());
    sandbox.userAction(agentId);
    expect(sandbox.status(agentId).state).toBe("wakeFailed");
    expect(await sandbox.isAwake(agentId)).toBe(true);
  });
});

describe("inAwakeSandbox", () => {
  it("reports the sandbox awake as of the request's start once an exec answers, asking nothing", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { state, sandbox } = fakeAgents("sleeping");
    const stop = sandbox.watchStatus(agentId);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.gets).toBe(1);
    expect(sandbox.status(agentId)).toEqual({ state: "asleep" });

    const startedAt = 1_000_000;
    const answer = Promise.withResolvers<{ readonly exitCode: number }>();
    const exec = inAwakeSandbox(sandbox, agentId, () => answer.promise);
    vi.advanceTimersByTime(2_000);
    answer.resolve({ exitCode: 0 });
    await exec;
    expect(sandbox.status(agentId)).toEqual({ state: "awake" });
    expect(await sandbox.isAwake(agentId)).toBe(true);
    expect(state.gets).toBe(1);
    // A read that started before the exec does not undo it; one after it does.
    sandbox.observe(agentId, "sleeping", startedAt - 1);
    expect(sandbox.status(agentId)).toEqual({ state: "awake" });
    sandbox.observe(agentId, "sleeping", startedAt + 1);
    expect(sandbox.status(agentId)).toEqual({ state: "asleep" });
    stop();
  });

  it("records a failed wake for the request, and reports nothing for another failure", async () => {
    const { state, sandbox } = fakeAgents("sleeping");
    await expect(
      inAwakeSandbox(sandbox, agentId, () => Promise.reject(new Error("boom"))),
    ).rejects.toThrow("boom");
    expect(sandbox.status(agentId)).toEqual({ state: "unknown" });
    await expect(
      inAwakeSandbox(sandbox, agentId, () => Promise.reject(wakeFailed())),
    ).rejects.toMatchObject({ reason: "wake_failed" });
    expect(sandbox.status(agentId).state).toBe("wakeFailed");
    expect(state.gets).toBe(0);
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
    expect(sandbox.status(agentId).state).not.toBe("wakeFailed");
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
    expect(sandbox.status(agentId).state).toBe("wakeFailed");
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
    expect(sandbox.status(agentId).state).toBe("wakeFailed");
    unmount();
  });

  it("keeps the last value while the sandbox sleeps and reads again when the user acts", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { state, sandbox } = fakeAgents("awake");
    const { atom, reads } = countingRead(sandbox);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);
    await expect.poll(() => AsyncResult.getOrElse(registry.get(atom), () => 0)).toBe(1);

    sandbox.observe(agentId, "sleeping");
    registry.refresh(atom);
    await expect.poll(() => AsyncResult.isWaiting(registry.get(atom))).toBe(false);
    expect(state.gets).toBe(1);
    expect(AsyncResult.getOrElse(registry.get(atom), () => 0)).toBe(1);
    expect(reads.count).toBe(1);

    sandbox.userAction(agentId);
    await expect.poll(() => AsyncResult.getOrElse(registry.get(atom), () => 0)).toBe(2);
    unmount();
  });

  it("reports the sandbox awake once a read the user's action let run answers", async () => {
    const { state, sandbox } = fakeAgents("sleeping");
    const { atom, reads } = countingRead(sandbox);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);
    await expect.poll(() => sandbox.status(agentId)).toEqual({ state: "asleep" });
    sandbox.userAction(agentId);
    await expect.poll(() => reads.count).toBe(1);
    expect(sandbox.status(agentId)).toEqual({ state: "awake" });
    expect(state.gets).toBe(1);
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
    expect(sandbox.status(agentId)).toEqual({ state: "asleep" });

    sandbox.userAction(agentId);
    expect(sandbox.status(agentId)).toEqual({ state: "asleep" });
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
    const sandbox = createPaddockSandboxActivity({
      readAgents: async () => {
        gets += 1;
        await answer.promise;
        return [{ id: agentId, sandbox: { state: "sleeping" } }];
      },
    });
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

  function flakyAgents(state: { fails: boolean; value: SandboxState }) {
    const asked = { count: 0 };
    const sandbox = createPaddockSandboxActivity({
      readAgents: async () => {
        asked.count += 1;
        if (state.fails) throw new Error("network");
        return [{ id: agentId, sandbox: { state: state.value } }];
      },
    });
    return { asked, sandbox };
  }

  it("never reads while the sandbox states cannot be read, and reads once the sandbox is seen awake", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const state = { fails: true, value: "awake" as SandboxState };
    const { asked, sandbox } = flakyAgents(state);
    const { atom, reads } = countingRead(sandbox);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(asked.count).toBe(1));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked.count).toBe(2);
    expect(reads.count).toBe(0);
    expect(AsyncResult.isInitial(registry.get(atom))).toBe(true);

    state.fails = false;
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(reads.count).toBe(1));
    unmount();
  });

  it("never reads when the states cannot be read, also after the sandbox was seen awake", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const state = { fails: false, value: "awake" as SandboxState };
    const { sandbox } = flakyAgents(state);
    const first = countingRead(sandbox, "first");
    const registry = AtomRegistry.make();
    const unmountFirst = registry.mount(first.atom);
    await vi.waitFor(() => expect(first.reads.count).toBe(1));

    state.fails = true;
    vi.setSystemTime(Date.now() + 90_000);
    const second = countingRead(sandbox, "second");
    const unmountSecond = registry.mount(second.atom);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(second.reads.count).toBe(0);

    state.fails = false;
    state.value = "sleeping";
    await vi.advanceTimersByTimeAsync(60_000);
    expect(second.reads.count).toBe(0);

    state.value = "awake";
    await vi.advanceTimersByTimeAsync(120_000);
    await vi.waitFor(() => expect(second.reads.count).toBe(1));
    unmountFirst();
    unmountSecond();
  });

  it("runs at most four of an agent's reads at once, so a wake drains the waiting reads a few at a time", async () => {
    const other = EnvironmentId.make("agt_2");
    const sandbox = createPaddockSandboxActivity({
      readAgents: async () => [
        { id: agentId, sandbox: { state: "sleeping" as const } },
        { id: other, sandbox: { state: "awake" as const } },
      ],
    });
    await sandbox.listing();
    const running = new Map<string, number>();
    const most = new Map<string, number>();
    const started = new Map<string, number>();
    const waiting = new Map<string, Array<() => void>>();
    const reads = (environmentId: EnvironmentId, count: number) =>
      Array.from({ length: count }, (_, index) =>
        Atom.make((get) =>
          backgroundRead(
            sandbox,
            get,
            environmentId,
            `${environmentId}:${index}`,
            Effect.promise(() => {
              const now = (running.get(environmentId) ?? 0) + 1;
              running.set(environmentId, now);
              most.set(environmentId, Math.max(most.get(environmentId) ?? 0, now));
              started.set(environmentId, (started.get(environmentId) ?? 0) + 1);
              return new Promise<number>((resolve) => {
                const queue = waiting.get(environmentId) ?? [];
                queue.push(() => {
                  running.set(environmentId, running.get(environmentId)! - 1);
                  resolve(index);
                });
                waiting.set(environmentId, queue);
              });
            }),
          ),
        ),
      );
    const registry = AtomRegistry.make();
    const parked = reads(agentId, 10);
    const unmounts = [...parked, ...reads(other, 6)].map((atom) => registry.mount(atom));
    await expect.poll(() => running.get(other)).toBe(4);
    expect(started.get(agentId)).toBeUndefined();

    sandbox.observe(agentId, "awake");
    await expect.poll(() => running.get(agentId)).toBe(4);
    for (let finished = 1; finished <= 10; finished += 1) {
      waiting.get(agentId)!.shift()!();
      await expect.poll(() => started.get(agentId)).toBe(Math.min(10, 4 + finished));
    }
    await expect
      .poll(() => parked.every((atom) => AsyncResult.isSuccess(registry.get(atom))))
      .toBe(true);
    expect(most.get(agentId)).toBe(4);
    expect(most.get(other)).toBe(4);
    for (const unmount of unmounts) unmount();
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
    vi.setSystemTime(Date.now() + 90_000);
    const second = countingRead(sandbox, "shared");
    const unmountSecond = registry.mount(second.atom);
    await expect.poll(() => AsyncResult.getOrElse(registry.get(second.atom), () => 0)).toBe(1);
    expect(second.reads.count).toBe(0);
    unmountSecond();
  });
});
