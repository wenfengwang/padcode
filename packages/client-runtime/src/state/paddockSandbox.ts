// @effect-diagnostics globalTimers:off globalDate:off - The sandbox state is asked for outside an Effect runtime.
import type { PaddockClient } from "@paddockai/client";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, type Atom } from "effect/reactivity";
import { mFallback, msg, type M } from "gt-i18n";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";

const STATE_FRESH_MS = 5_000;
const ASLEEP_RECHECK_MS = 10_000;
const USER_ACTION_MS = 60_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Shown in place of a background-only view's loading state while its sandbox sleeps and nothing is known yet. */
export const SANDBOX_OFFLINE_LABEL = "离线";

/** Shown in place of a background-only view's loading state after the sandbox failed to wake. */
const SANDBOX_WAKE_FAILED_LABEL = "启动失败";

/**
 * Paddock's answer to a request that waited on a sandbox wake that failed: 503 unavailable with
 * reason wake_failed. Until `retryAt` (epoch ms) every request gets the same answer at once; a
 * request after it starts a new wake. Reason forking (the agent is being forked) carries no retry
 * time: it is retryable at once.
 */
export interface SandboxWakeFailure {
  readonly message: string;
  readonly retryAt: number;
  /** The answer was reason forking: the agent is being forked, not woken. */
  readonly forking: boolean;
}

/** The failed-wake line: the label, Paddock's message, and the retry time while it is ahead. */
export function sandboxWakeFailureText(
  failure: SandboxWakeFailure,
  retryPassed: boolean,
  resolve: M = mFallback,
): string {
  return [
    failure.forking ? resolve(msg("Forking")) : SANDBOX_WAKE_FAILED_LABEL,
    failure.message,
    retryPassed ? "" : new Date(failure.retryAt).toLocaleTimeString(),
  ]
    .filter(Boolean)
    .join(" · ");
}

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
          message: typeof error.message === "string" ? error.message : "",
          retryAt: Number.isFinite(retryAt) ? retryAt : Date.now(),
          forking,
        };
      }
    }
    current = error.cause;
  }
  return null;
}

/**
 * Whether background work may run in an agent's sandbox. Background reads (status polls, config
 * reads, revalidations) run only while the sandbox is awake and never wake it; only an explicit
 * user action does.
 */
export interface PaddockSandboxActivity {
  /** True when the sandbox is awake or the user acted on the agent within the last minute. Asking never wakes it. */
  readonly isAwake: (environmentId: EnvironmentId) => Promise<boolean>;
  /** Calls `listener` each time reads may run again: the sandbox was seen awake when it was not known to be, or the user acted. */
  readonly onAwake: (environmentId: EnvironmentId, listener: () => void) => () => void;
  /** The user acted on the agent: reads may run, and wake the sandbox, for the next minute. */
  readonly userAction: (environmentId: EnvironmentId) => void;
  /** A read was refused because the sandbox sleeps: it is known asleep until it is seen awake. */
  readonly sawAsleep: (environmentId: EnvironmentId) => void;
  /** The sandbox was last seen asleep and the user has not acted on the agent since. */
  readonly isAsleep: (environmentId: EnvironmentId) => boolean;
  /**
   * Records a failed wake when `cause` is one: reads stop waking the sandbox until the user acts
   * again, and run again (without waking it) at its retryAt. Returns whether it was one.
   */
  readonly reportFailure: (environmentId: EnvironmentId, cause: unknown) => boolean;
  /** The last failed wake, until the sandbox is seen awake or the user acts on the agent. */
  readonly wakeFailure: (environmentId: EnvironmentId) => SandboxWakeFailure | null;
  /** Calls `listener` whenever what `isAsleep` answers may have changed. */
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
  const known = new Map<string, { readonly awake: boolean; readonly at: number }>();
  const asking = new Map<string, Promise<boolean>>();
  const actedAt = new Map<string, number>();
  const listeners = new Map<string, Set<() => void>>();
  const rechecks = new Map<string, ReturnType<typeof setInterval>>();
  const values = new Map<string, unknown>();
  const failures = new Map<
    string,
    { readonly failure: SandboxWakeFailure; readonly timer: ReturnType<typeof setTimeout> }
  >();
  const watchers = new Set<() => void>();
  const changed = () => {
    for (const watcher of Array.from(watchers)) watcher();
  };

  const notify = (environmentId: string) => {
    for (const listener of Array.from(listeners.get(environmentId) ?? [])) listener();
  };

  const acted = (environmentId: string) =>
    Date.now() - (actedAt.get(environmentId) ?? -Infinity) < USER_ACTION_MS;

  const clearFailure = (environmentId: string) => {
    const entry = failures.get(environmentId);
    if (entry === undefined) return false;
    clearTimeout(entry.timer);
    failures.delete(environmentId);
    return true;
  };

  const ask = (environmentId: EnvironmentId) => {
    const pending = asking.get(environmentId);
    if (pending !== undefined) return pending;
    const request = client()
      .agent(environmentId)
      .get()
      .then((agent) => {
        const awake = agent.sandbox.state === "awake";
        const before = known.get(environmentId);
        known.set(environmentId, { awake, at: Date.now() });
        const cleared = awake && clearFailure(environmentId);
        if (before?.awake !== awake || cleared) changed();
        if (awake && before?.awake !== true) notify(environmentId);
        return awake;
      })
      .catch((cause: unknown) => {
        known.delete(environmentId);
        throw cause;
      })
      .finally(() => asking.delete(environmentId));
    asking.set(environmentId, request);
    return request;
  };

  const isAwake = async (environmentId: EnvironmentId) => {
    if (acted(environmentId)) return true;
    const last = known.get(environmentId);
    if (last !== undefined && Date.now() - last.at < STATE_FRESH_MS) return last.awake;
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
          if (isActive() && known.get(environmentId)?.awake !== true) {
            void (async () => ask(environmentId))().catch(() => undefined);
          }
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
    const waiting = !acted(environmentId) && known.get(environmentId)?.awake !== true;
    actedAt.set(environmentId, Date.now());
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
    known.set(environmentId, { awake: false, at: Date.now() });
    const timer = setTimeout(
      () => {
        changed();
        notify(environmentId);
      },
      Math.min(MAX_TIMER_MS, Math.max(0, failure.retryAt - Date.now())),
    );
    failures.set(environmentId, { failure, timer });
    changed();
    return true;
  };

  const sawAsleep = (environmentId: EnvironmentId) => {
    const before = known.get(environmentId);
    known.set(environmentId, { awake: false, at: Date.now() });
    if (before?.awake !== false) changed();
  };

  return {
    isAwake,
    onAwake,
    userAction,
    sawAsleep,
    isAsleep: (environmentId) => !acted(environmentId) && known.get(environmentId)?.awake === false,
    reportFailure,
    wakeFailure: (environmentId) => failures.get(environmentId)?.failure ?? null,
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
 * An agent's connection phase as far as background reads know its sandbox; asking never wakes
 * it. A failed wake is an error, a sandbox seen asleep is offline, anything else is connected.
 */
export function sandboxConnectionPhase(
  sandbox: Pick<PaddockSandboxActivity, "isAsleep" | "wakeFailure">,
  environmentId: EnvironmentId,
): EnvironmentConnectionPhase {
  if (sandbox.wakeFailure(environmentId) !== null) return "error";
  return sandbox.isAsleep(environmentId) ? "offline" : "connected";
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
      return Option.isSome(failed) && sandbox.wakeFailure(environmentId) !== null
        ? Effect.failCause(failed.value.cause)
        : Effect.never;
    }),
  );
  return check;
}
