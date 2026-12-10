// @effect-diagnostics globalTimers:off globalDate:off - The sandbox state is asked for outside an Effect runtime.
import type { PaddockClient } from "@paddockai/client";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, type Atom } from "effect/reactivity";

const STATE_FRESH_MS = 5_000;
const ASLEEP_RECHECK_MS = 10_000;
const USER_ACTION_MS = 60_000;

/** Shown in place of a background-only view's loading state while its sandbox sleeps and nothing is known yet. */
export const SANDBOX_OFFLINE_LABEL = "离线";

/**
 * Whether background work may run in an agent's sandbox. Background reads (status polls, config
 * reads, revalidations) run only while the sandbox is awake and never wake it; only an explicit
 * user action does.
 */
export interface PaddockSandboxActivity {
  /** True when the sandbox is awake or the user acted on the agent within the last minute. Asking never wakes it. */
  readonly isAwake: (environmentId: EnvironmentId) => Promise<boolean>;
  /** Calls `listener` each time reads may run again: the sandbox was seen awake after it was not, or the user acted. */
  readonly onAwake: (environmentId: EnvironmentId, listener: () => void) => () => void;
  /** The user acted on the agent: reads may run, and wake the sandbox, for the next minute. */
  readonly userAction: (environmentId: EnvironmentId) => void;
  /** The sandbox was last seen asleep and the user has not acted on the agent since. */
  readonly isAsleep: (environmentId: EnvironmentId) => boolean;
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
  const watchers = new Set<() => void>();
  const changed = () => {
    for (const watcher of Array.from(watchers)) watcher();
  };

  const notify = (environmentId: string) => {
    for (const listener of Array.from(listeners.get(environmentId) ?? [])) listener();
  };

  const acted = (environmentId: string) =>
    Date.now() - (actedAt.get(environmentId) ?? -Infinity) < USER_ACTION_MS;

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
        if (before?.awake !== awake) changed();
        if (awake && before !== undefined && !before.awake) notify(environmentId);
        return awake;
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
            void isAwake(environmentId).catch(() => undefined);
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
    const waiting = !acted(environmentId) && known.get(environmentId)?.awake !== true;
    actedAt.set(environmentId, Date.now());
    if (waiting) {
      changed();
      notify(environmentId);
    }
  };

  return {
    isAwake,
    onAwake,
    userAction,
    isAsleep: (environmentId) => !acted(environmentId) && known.get(environmentId)?.awake === false,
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
 * A background read in an atom: it runs only while the sandbox is awake. Meanwhile the atom keeps
 * its last value (also one from before the atom was dropped) and reads again once the sandbox is
 * awake or the user acts on the agent.
 */
export function backgroundRead<A, E>(
  sandbox: PaddockSandboxActivity,
  get: Atom.AtomContext,
  environmentId: EnvironmentId,
  key: string,
  read: Effect.Effect<A, E>,
): Effect.Effect<A, E> {
  const previous = Option.orElse(
    Option.flatMap(get.self<AsyncResult.AsyncResult<A, E>>(), (result) =>
      AsyncResult.value(result),
    ),
    () => sandbox.lastValue<A>(key),
  );
  const run = read.pipe(Effect.tap((value) => Effect.sync(() => sandbox.keepValue(key, value))));
  let skipped = false;
  get.addFinalizer(
    sandbox.onAwake(environmentId, () => {
      if (skipped) get.refreshSelf();
    }),
  );
  return Effect.promise(() =>
    sandbox.isAwake(environmentId).then(
      (awake) => awake,
      () => Option.isNone(previous),
    ),
  ).pipe(
    Effect.flatMap((awake) => {
      if (awake) return run;
      skipped = true;
      return Option.isSome(previous) ? Effect.succeed(previous.value) : Effect.never;
    }),
  );
}
