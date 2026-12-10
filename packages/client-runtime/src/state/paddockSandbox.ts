// @effect-diagnostics globalTimers:off globalDate:off - The sandbox state is asked for outside an Effect runtime.
import type { PaddockClient } from "@paddockai/client";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, type Atom } from "effect/reactivity";

const ASLEEP_RECHECK_MS = 10_000;
const USER_ACTION_MS = 60_000;

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

function abortable<A>(promise: Promise<A>, signal: AbortSignal | undefined): Promise<A> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Whether background work may run in an agent's sandbox. Background reads (status polls, config
 * reads, revalidations) run only while the sandbox is awake and never wake it; only an explicit
 * user action does.
 */
export interface PaddockSandboxActivity {
  /** True unless the sandbox sleeps and the user has not just acted on the agent. Asking never wakes it. */
  readonly isAwake: (environmentId: EnvironmentId, signal?: AbortSignal) => Promise<boolean>;
  /** Resolves once `isAwake` holds. */
  readonly untilAwake: (environmentId: EnvironmentId, signal: AbortSignal) => Promise<void>;
  /** The user acted on the agent: reads may run, and wake the sandbox, for the next minute. */
  readonly userAction: (environmentId: EnvironmentId) => void;
}

export function createPaddockSandboxActivity(client: () => PaddockClient): PaddockSandboxActivity {
  const asking = new Map<string, Promise<boolean>>();
  const actedAt = new Map<string, number>();

  const ask = (environmentId: EnvironmentId) => {
    const pending = asking.get(environmentId);
    if (pending !== undefined) return pending;
    const request = client()
      .agent(environmentId)
      .get()
      .then((agent) => agent.sandbox.state !== "sleeping")
      .finally(() => asking.delete(environmentId));
    asking.set(environmentId, request);
    return request;
  };

  const isAwake = async (environmentId: EnvironmentId, signal?: AbortSignal) => {
    if (Date.now() - (actedAt.get(environmentId) ?? -Infinity) < USER_ACTION_MS) return true;
    return abortable(ask(environmentId), signal);
  };

  const untilAwake = async (environmentId: EnvironmentId, signal: AbortSignal) => {
    while (!(await isAwake(environmentId, signal))) await pause(ASLEEP_RECHECK_MS, signal);
  };

  const userAction = (environmentId: EnvironmentId) => {
    actedAt.set(environmentId, Date.now());
  };

  return { isAwake, untilAwake, userAction };
}

/**
 * A background read in an atom: while the sandbox sleeps it keeps the atom's last value, or waits
 * for the sandbox to wake when there is none yet.
 */
export function backgroundRead<A, E>(
  sandbox: PaddockSandboxActivity,
  get: Atom.AtomContext,
  environmentId: EnvironmentId,
  read: Effect.Effect<A, E>,
  onError: (cause: unknown) => E,
): Effect.Effect<A, E> {
  const previous = Option.flatMap(get.self<AsyncResult.AsyncResult<A, E>>(), (result) =>
    AsyncResult.value(result),
  );
  return Effect.tryPromise({
    try: async (signal) => {
      if (Option.isSome(previous)) return await sandbox.isAwake(environmentId, signal);
      await sandbox.untilAwake(environmentId, signal);
      return true;
    },
    catch: onError,
  }).pipe(
    Effect.flatMap((awake) =>
      awake || Option.isNone(previous) ? read : Effect.succeed(previous.value),
    ),
  );
}
