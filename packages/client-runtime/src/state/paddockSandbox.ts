// @effect-diagnostics globalTimers:off globalDate:off - The sandbox state is asked for outside an Effect runtime.
import type { Agent, PaddockClient } from "@paddockai/client";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, type Atom } from "effect/reactivity";

const STATE_FRESH_MS = 5_000;
const ASLEEP_RECHECK_MS = 10_000;
const USER_ACTION_MS = 60_000;
const STATUS_FRESH_MS = 60_000;
const STATUS_RECHECK_MS = 15_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

/** The state Paddock reports for an agent's sandbox. */
export type SandboxState = Agent["sandbox"]["state"];

/**
 * Paddock's answer to a request that waited on a sandbox wake that failed: 503 unavailable with
 * reason wake_failed, or reason forking while the agent is being forked. Until `retryAt` every
 * request gets the same answer at once; a request after it starts a new wake.
 */
export interface SandboxWakeFailure {
  readonly reason: "wake_failed" | "forking";
  /** Paddock's message for it. */
  readonly message: string;
  /** When a new wake may start (epoch ms); null once it has passed, and for forking. */
  readonly retryAt: number | null;
}

/** The one sandbox status every view of an agent shows. */
export type AgentSandboxStatus =
  | { readonly state: "unknown" | "awake" | "asleep" | "lost" }
  | { readonly state: "wakeFailed"; readonly failure: SandboxWakeFailure };

const UNKNOWN: AgentSandboxStatus = { state: "unknown" };
const AWAKE: AgentSandboxStatus = { state: "awake" };
const ASLEEP: AgentSandboxStatus = { state: "asleep" };
const LOST: AgentSandboxStatus = { state: "lost" };

export function sandboxWakeFailure(cause: unknown): SandboxWakeFailure | null {
  let current: unknown = cause;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth += 1) {
    const error = current as {
      readonly status?: unknown;
      readonly code?: unknown;
      readonly reason?: unknown;
      readonly message?: unknown;
      readonly retryAt?: unknown;
      readonly details?: { readonly retryAt?: unknown } | null;
      readonly cause?: unknown;
    };
    const forking = error.reason === "forking" || error.code === "forking";
    if (
      error.status === 503 &&
      (forking || error.reason === "wake_failed" || error.code === "wake_failed")
    ) {
      const retryAt = Date.parse(String(error.retryAt ?? error.details?.retryAt ?? ""));
      if (Number.isFinite(retryAt) || forking) {
        return {
          reason: forking ? "forking" : "wake_failed",
          message: typeof error.message === "string" ? error.message : "",
          retryAt: Number.isFinite(retryAt) ? retryAt : null,
        };
      }
    }
    current = error.cause;
  }
  return null;
}

/**
 * Whether background work may run in an agent's sandbox, and the one status every view shows.
 * Background reads (status polls, config reads, revalidations) run only while the sandbox is awake
 * and never wake it; only an explicit user action does. Asking Paddock for the state never wakes it.
 */
export interface PaddockSandboxActivity {
  /** True when the sandbox is awake or the user acted on the agent within the last minute. */
  readonly isAwake: (environmentId: EnvironmentId) => Promise<boolean>;
  /** Calls `listener` each time reads may run again: the sandbox was seen awake when it was not known to be, or the user acted. */
  readonly onAwake: (environmentId: EnvironmentId, listener: () => void) => () => void;
  /** The user acted on the agent: reads may run, and wake the sandbox, for the next minute. */
  readonly userAction: (environmentId: EnvironmentId) => void;
  /** Paddock reported the sandbox's state at `at` (epoch ms); a report older than the last one is ignored. */
  readonly observe: (environmentId: EnvironmentId, state: SandboxState, at?: number) => void;
  /**
   * Records a failed wake when `cause` is one: reads stop waking the sandbox until the user acts
   * again, and run again (without waking it) at its retryAt. Returns whether it was one.
   */
  readonly reportFailure: (environmentId: EnvironmentId, cause: unknown) => boolean;
  /**
   * The agent's sandbox status: a failed wake until the sandbox is seen awake or the user acts;
   * else awake during the user's minute; else the last state Paddock reported; else unknown.
   * The same object until `subscribe` fires.
   */
  readonly status: (environmentId: EnvironmentId) => AgentSandboxStatus;
  /** Keeps the status fresh while it is shown: asks Paddock again once it is a minute old and the app is active. */
  readonly watchStatus: (environmentId: EnvironmentId) => () => void;
  /** Calls `listener` whenever what `status` answers may have changed. */
  readonly subscribe: (listener: () => void) => () => void;
  /** The last value a background read produced, kept past the read's atom. */
  readonly lastValue: <A>(key: string) => Option.Option<A>;
  readonly keepValue: (key: string, value: unknown) => void;
  readonly isActive: () => boolean;
}

export function createPaddockSandboxActivity(
  client: () => PaddockClient,
  /** Asleep agents are rechecked only while this holds (the window is visible, the app is in the foreground). */
  isActive: () => boolean = () => true,
): PaddockSandboxActivity {
  const known = new Map<string, { readonly state: SandboxState; readonly at: number }>();
  const asking = new Map<string, Promise<boolean>>();
  const actedAt = new Map<string, number>();
  const actionEnds = new Map<string, ReturnType<typeof setTimeout>>();
  const listeners = new Map<string, Set<() => void>>();
  const rechecks = new Map<string, ReturnType<typeof setInterval>>();
  const watches = new Map<
    string,
    { count: number; readonly timer: ReturnType<typeof setInterval> }
  >();
  const values = new Map<string, unknown>();
  const failures = new Map<
    string,
    { readonly failure: SandboxWakeFailure; readonly timer: ReturnType<typeof setTimeout> }
  >();
  const statuses = new Map<string, AgentSandboxStatus>();
  const watchers = new Set<() => void>();
  const changed = () => {
    statuses.clear();
    for (const watcher of Array.from(watchers)) watcher();
  };

  const notify = (environmentId: string) => {
    for (const listener of Array.from(listeners.get(environmentId) ?? [])) listener();
  };

  const acted = (environmentId: string) =>
    Date.now() - (actedAt.get(environmentId) ?? -Infinity) < USER_ACTION_MS;

  const isKnownAwake = (environmentId: string) => known.get(environmentId)?.state === "awake";

  const clearFailure = (environmentId: string) => {
    const entry = failures.get(environmentId);
    if (entry === undefined) return false;
    clearTimeout(entry.timer);
    failures.delete(environmentId);
    return true;
  };

  const endAction = (environmentId: string) => {
    clearTimeout(actionEnds.get(environmentId));
    actionEnds.delete(environmentId);
  };

  const observe = (environmentId: EnvironmentId, state: SandboxState, at = Date.now()) => {
    const before = known.get(environmentId);
    if (before !== undefined && before.at > at) return;
    known.set(environmentId, { state, at });
    const cleared = state === "awake" && clearFailure(environmentId);
    if (before?.state !== state || cleared) changed();
    if (state === "awake" && before?.state !== "awake") notify(environmentId);
  };

  const ask = (environmentId: EnvironmentId) => {
    const pending = asking.get(environmentId);
    if (pending !== undefined) return pending;
    const request = client()
      .agent(environmentId)
      .get()
      .then((agent) => {
        observe(environmentId, agent.sandbox.state);
        return agent.sandbox.state === "awake";
      })
      .catch((cause: unknown) => {
        if (known.delete(environmentId)) changed();
        throw cause;
      })
      .finally(() => asking.delete(environmentId));
    asking.set(environmentId, request);
    return request;
  };

  const askQuietly = (environmentId: EnvironmentId) => {
    void (async () => ask(environmentId))().catch(() => undefined);
  };

  const isAwake = async (environmentId: EnvironmentId) => {
    if (acted(environmentId)) return true;
    const last = known.get(environmentId);
    if (last !== undefined && Date.now() - last.at < STATE_FRESH_MS) return last.state === "awake";
    return ask(environmentId);
  };

  const onAwake = (environmentId: EnvironmentId, listener: () => void) => {
    let set = listeners.get(environmentId);
    if (set === undefined) {
      set = new Set();
      listeners.set(environmentId, set);
    }
    set.add(listener);
    if (!rechecks.has(environmentId)) {
      rechecks.set(
        environmentId,
        setInterval(() => {
          if (isActive() && !isKnownAwake(environmentId)) askQuietly(environmentId);
        }, ASLEEP_RECHECK_MS),
      );
    }
    return () => {
      set.delete(listener);
      if (set.size > 0) return;
      listeners.delete(environmentId);
      clearInterval(rechecks.get(environmentId));
      rechecks.delete(environmentId);
    };
  };

  const userAction = (environmentId: EnvironmentId) => {
    const cleared = clearFailure(environmentId);
    const waiting = !acted(environmentId) && !isKnownAwake(environmentId);
    actedAt.set(environmentId, Date.now());
    endAction(environmentId);
    actionEnds.set(
      environmentId,
      setTimeout(() => {
        actionEnds.delete(environmentId);
        changed();
        if (isActive()) askQuietly(environmentId);
      }, USER_ACTION_MS),
    );
    if (waiting || cleared) {
      changed();
      notify(environmentId);
    }
  };

  const reportFailure = (environmentId: EnvironmentId, cause: unknown) => {
    const failure = sandboxWakeFailure(cause);
    if (failure === null) return false;
    clearFailure(environmentId);
    actedAt.delete(environmentId);
    endAction(environmentId);
    known.set(environmentId, { state: "sleeping", at: Date.now() });
    const timer = setTimeout(
      () => {
        changed();
        notify(environmentId);
      },
      Math.min(MAX_TIMER_MS, Math.max(0, (failure.retryAt ?? 0) - Date.now())),
    );
    failures.set(environmentId, { failure, timer });
    changed();
    return true;
  };

  const currentStatus = (environmentId: string): AgentSandboxStatus => {
    const failure = failures.get(environmentId)?.failure;
    if (failure !== undefined) {
      return {
        state: "wakeFailed",
        failure:
          failure.retryAt !== null && failure.retryAt <= Date.now()
            ? { ...failure, retryAt: null }
            : failure,
      };
    }
    if (acted(environmentId)) return AWAKE;
    switch (known.get(environmentId)?.state) {
      case "awake":
        return AWAKE;
      case "sleeping":
        return ASLEEP;
      case "lost":
        return LOST;
      case undefined:
        return UNKNOWN;
    }
  };

  const status = (environmentId: EnvironmentId) => {
    const cached = statuses.get(environmentId);
    if (cached !== undefined) return cached;
    const next = currentStatus(environmentId);
    statuses.set(environmentId, next);
    return next;
  };

  const refreshStale = (environmentId: EnvironmentId) => {
    if (!isActive() || acted(environmentId)) return;
    const last = known.get(environmentId);
    if (last === undefined || Date.now() - last.at >= STATUS_FRESH_MS) askQuietly(environmentId);
  };

  const watchStatus = (environmentId: EnvironmentId) => {
    let watch = watches.get(environmentId);
    if (watch === undefined) {
      watch = {
        count: 0,
        timer: setInterval(() => refreshStale(environmentId), STATUS_RECHECK_MS),
      };
      watches.set(environmentId, watch);
    }
    watch.count += 1;
    const current = watch;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      current.count -= 1;
      if (current.count > 0) return;
      clearInterval(current.timer);
      watches.delete(environmentId);
    };
  };

  return {
    isAwake,
    onAwake,
    userAction,
    observe,
    reportFailure,
    status,
    watchStatus,
    subscribe: (listener) => {
      watchers.add(listener);
      return () => watchers.delete(listener);
    },
    lastValue: <A>(key: string) =>
      values.has(key) ? Option.some(values.get(key) as A) : Option.none(),
    keepValue: (key, value) => {
      values.set(key, value);
    },
    isActive,
  };
}

/**
 * Completes once the sandbox is known to be awake (a failed state check counts as not awake, as
 * for backgroundRead): at once when it is, else when it is next seen awake or the user acts.
 * With `seenAsleep` (a read was just refused because it sleeps) only a new sighting or user
 * action counts. Asking never wakes it.
 */
export function whenSandboxAwake(
  sandbox: PaddockSandboxActivity,
  environmentId: EnvironmentId,
  options: { readonly seenAsleep?: boolean } = {},
): Effect.Effect<void> {
  return Effect.callback<void>((resume) => {
    let done = false;
    let release = () => {};
    const finish = () => {
      if (done) return;
      done = true;
      release();
      resume(Effect.void);
    };
    const check = () =>
      sandbox.isAwake(environmentId).then(
        (awake) => {
          if (awake) finish();
        },
        () => undefined,
      );
    release = sandbox.onAwake(environmentId, options.seenAsleep ? finish : () => void check());
    if (!options.seenAsleep) void check();
    return Effect.sync(() => {
      done = true;
      release();
    });
  });
}

/**
 * A background read in an atom: it runs only while the sandbox is known to be awake, never on an
 * unknown state. Until then it keeps its last value (also an earlier atom's) and reads once the
 * sandbox is seen awake or the user acts; after a failed wake it rechecks at retryAt.
 */
export function backgroundRead<A, E>(
  sandbox: PaddockSandboxActivity,
  get: Atom.AtomContext,
  environmentId: EnvironmentId,
  key: string,
  read: Effect.Effect<A, E>,
): Effect.Effect<A, E> {
  const self = get.self<AsyncResult.AsyncResult<A, E>>();
  const previous = Option.orElse(
    Option.flatMap(self, (result) => AsyncResult.value(result)),
    () => sandbox.lastValue<A>(key),
  );
  let phase: "checking" | "reading" | "skipped" = "checking";
  let noticed = false;
  const run = read.pipe(
    Effect.tap((value) => Effect.sync(() => sandbox.keepValue(key, value))),
    Effect.catch((error) => {
      if (!sandbox.reportFailure(environmentId, error)) return Effect.fail(error);
      phase = "skipped";
      return Effect.fromOption(previous).pipe(Effect.mapError(() => error));
    }),
  );
  get.addFinalizer(
    sandbox.onAwake(environmentId, () => {
      if (phase === "skipped") get.refreshSelf();
      else if (phase === "checking") noticed = true;
    }),
  );
  const check: Effect.Effect<A, E> = Effect.promise(() =>
    sandbox.isAwake(environmentId).then(
      (awake) => awake,
      () => false,
    ),
  ).pipe(
    Effect.flatMap((awake) => {
      if (awake) {
        phase = "reading";
        return run;
      }
      if (noticed) {
        noticed = false;
        return Effect.suspend(() => check);
      }
      phase = "skipped";
      if (Option.isSome(previous)) return Effect.succeed(previous.value);
      const failed = Option.filter(self, AsyncResult.isFailure);
      return Option.isSome(failed) && sandbox.status(environmentId).state === "wakeFailed"
        ? Effect.failCause(failed.value.cause)
        : Effect.never;
    }),
  );
  return check;
}
