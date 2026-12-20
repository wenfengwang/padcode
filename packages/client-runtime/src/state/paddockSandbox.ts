// @effect-diagnostics globalTimers:off globalDate:off - The sandbox state is asked for outside an Effect runtime.
import type { Agent } from "@paddockai/client";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, type Atom } from "effect/reactivity";
import * as Semaphore from "effect/Semaphore";

const USER_ACTION_MS = 60_000;
/** Every agent's state is read at most once in this long, whatever asks for it. */
const STATUS_FRESH_MS = 60_000;
const FRESHNESS_TICK_MS = 15_000;
/**
 * How long an awake report lets background reads run. The tracker reads again once a report is a
 * minute old while anything waits on the agent, so a watched report is never older; it stays well
 * under the shortest idle sleep (300 s), so a sandbox that slept since is not woken by a read.
 */
const AWAKE_TRUSTED_MS = STATUS_FRESH_MS + 2 * FRESHNESS_TICK_MS;
const MAX_TIMER_MS = 2 ** 31 - 1;
const BACKGROUND_READS = 4;

/** The state Paddock reports for an agent's sandbox. */
export type SandboxState = Agent["sandbox"]["state"];

/** An agent as the one request for every agent's sandbox state (`GET /paddock/agents`) lists it. */
export interface SandboxReport {
  readonly id: string;
  readonly sandbox: { readonly state: SandboxState } | null;
}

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

/**
 * Whether a report taken at `at` ends a failed wake recorded at `failedAt`: a newer awake or lost,
 * or for a failed wake a newer sleeping once its retry time has passed.
 */
function endsWakeFailure(
  state: SandboxState,
  at: number,
  failedAt: number,
  failure: SandboxWakeFailure,
): boolean {
  if (at <= failedAt) return false;
  if (state === "awake" || state === "lost") return true;
  return failure.reason === "wake_failed" && failure.retryAt !== null && at >= failure.retryAt;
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
 * and never wake it; only an explicit user action does. Reading the sandbox states never wakes one.
 */
export interface PaddockSandboxActivity<L extends SandboxReport = SandboxReport> {
  /**
   * True when the user acted on the agent within the last minute, or the last report (after any
   * failed wake) says awake and is recent. It answers from what is known and never reads.
   */
  readonly isAwake: (environmentId: EnvironmentId) => Promise<boolean>;
  /** Calls `listener` each time reads may run again: the sandbox was seen awake when it was not known to be, the user acted, or a failed wake's retry time passed. */
  readonly onAwake: (environmentId: EnvironmentId, listener: () => void) => () => void;
  /** The user acted on the agent: reads may run, and wake the sandbox, for the next minute. */
  readonly userAction: (environmentId: EnvironmentId) => void;
  /** Paddock reported the sandbox's state for a request started at `at` (epoch ms); an older report than the last one is ignored. */
  readonly observe: (environmentId: EnvironmentId, state: SandboxState, at?: number) => void;
  /**
   * Lists every agent now (the same `GET /paddock/agents`), for one who needs the list, such as
   * the agent directory: its states are reported, and it counts as the tracker's read, so the
   * tracker waits for it and then a minute before reading on its own. An agent a list no longer
   * has is gone: what is known of it is dropped, so its reads stop.
   */
  readonly listing: () => Promise<ReadonlyArray<L>>;
  readonly reset: (signedIn: boolean) => void;
  /** Calls `listener` with each list the tracker reads on its own. */
  readonly onListing: (listener: (agents: ReadonlyArray<L>) => void) => () => void;
  /**
   * Records a failed wake for a request started at `at` when `cause` is one, and ends the user's
   * minute: reads stop waking the sandbox, and run again (without waking it) at its retryAt.
   * Returns whether it was one.
   */
  readonly reportFailure: (environmentId: EnvironmentId, cause: unknown, at?: number) => boolean;
  /**
   * Paddock answered a request started at `at` that the agent does not exist: what is known of it
   * is dropped, so its reads stop, and the list is read again (still at most once a minute).
   */
  readonly reportGone: (environmentId: EnvironmentId, at?: number) => void;
  /**
   * The agent's sandbox status: a failed wake until a newer report ends it; else the last state
   * Paddock reported; else unknown. The same object until `subscribe` fires.
   */
  readonly status: (environmentId: EnvironmentId) => AgentSandboxStatus;
  /** Keeps the status fresh while a view shows it: every state is read again once it is a minute old and the app is active. */
  readonly watchStatus: (environmentId: EnvironmentId) => () => void;
  /** Calls `listener` whenever what `status` answers may have changed. */
  readonly subscribe: (listener: () => void) => () => void;
  /**
   * Runs a background read of the agent's sandbox once fewer than four of its others run, so a
   * wake drains the reads that waited for it a few at a time.
   */
  readonly queueRead: <A, E>(
    environmentId: EnvironmentId,
    read: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E>;
  /** The last value a background read produced, kept past the read's atom. */
  readonly lastValue: <A>(key: string, environmentId: EnvironmentId) => Option.Option<A>;
  readonly keepValue: (key: string, value: unknown, environmentId: EnvironmentId) => void;
  readonly isActive: () => boolean;
}

export function createPaddockSandboxActivity<L extends SandboxReport>(input: {
  /** Every agent's sandbox state in one request; the tracker never asks per agent. */
  readonly readAgents: () => Promise<ReadonlyArray<L>>;
  /** States are read again only while this holds (the window is visible, the app is in the foreground). */
  readonly isActive?: () => boolean;
}): PaddockSandboxActivity<L> {
  let signedIn = true;
  let generation = 0;
  const isActive = () => signedIn && (input.isActive?.() ?? true);
  const known = new Map<string, { readonly state: SandboxState | null; readonly at: number }>();
  const actedAt = new Map<string, number>();
  const actionEnds = new Map<string, ReturnType<typeof setTimeout>>();
  const listeners = new Map<string, Set<() => void>>();
  const watched = new Map<string, number>();
  const values = new Map<string, Map<string, unknown>>();
  const failures = new Map<
    string,
    {
      readonly failure: SandboxWakeFailure;
      readonly at: number;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();
  const statuses = new Map<string, AgentSandboxStatus>();
  const watchers = new Set<() => void>();
  const listingListeners = new Set<(agents: ReadonlyArray<L>) => void>();
  const reads = new Map<string, Semaphore.Semaphore>();
  let reading: Promise<void> | null = null;
  let readStartedAt = -Infinity;
  let freshness: ReturnType<typeof setInterval> | undefined;

  const changed = () => {
    statuses.clear();
    for (const watcher of Array.from(watchers)) watcher();
  };

  const notify = (environmentId: string) => {
    for (const listener of Array.from(listeners.get(environmentId) ?? [])) listener();
  };

  const acted = (environmentId: string) =>
    Date.now() - (actedAt.get(environmentId) ?? -Infinity) < USER_ACTION_MS;

  const trustedAwake = (
    report: { readonly state: SandboxState | null; readonly at: number } | undefined,
  ) =>
    report !== undefined && report.state === "awake" && Date.now() - report.at < AWAKE_TRUSTED_MS;

  const isKnownAwake = (environmentId: string) => trustedAwake(known.get(environmentId));

  const clearFailure = (environmentId: string) => {
    const entry = failures.get(environmentId);
    if (entry === undefined) return false;
    clearTimeout(entry.timer);
    failures.delete(environmentId);
    return true;
  };

  const endAction = (environmentId: string) => {
    actedAt.delete(environmentId);
    clearTimeout(actionEnds.get(environmentId));
    actionEnds.delete(environmentId);
  };

  const forget = (environmentId: string, at: number) => {
    known.set(environmentId, { state: null, at });
    values.delete(environmentId);
    clearFailure(environmentId);
    endAction(environmentId);
  };

  const observe = (environmentId: EnvironmentId, state: SandboxState, at = Date.now()) => {
    const before = known.get(environmentId);
    if (before !== undefined && before.at > at) return;
    known.set(environmentId, { state, at });
    const failed = failures.get(environmentId);
    const cleared =
      failed !== undefined &&
      endsWakeFailure(state, at, failed.at, failed.failure) &&
      clearFailure(environmentId);
    if (before?.state !== state || cleared) changed();
    if (state === "awake" && !trustedAwake(before)) notify(environmentId);
  };

  const observeListing = (agents: ReadonlyArray<L>, at: number) => {
    readStartedAt = Math.max(readStartedAt, at);
    const listed = new Set(
      agents.filter((agent) => agent.sandbox !== null).map((agent) => agent.id),
    );
    let dropped = false;
    for (const [environmentId, report] of known) {
      if (listed.has(environmentId) || report.state === null || report.at > at) continue;
      forget(environmentId, at);
      dropped = true;
    }
    for (const agent of agents) {
      if (agent.sandbox !== null) observe(agent.id as EnvironmentId, agent.sandbox.state, at);
    }
    if (dropped) changed();
  };

  const listing = (): Promise<ReadonlyArray<L>> => {
    const at = Date.now();
    readStartedAt = at;
    const sequence = ++generation;
    const request = new Promise<ReadonlyArray<L>>((resolve) => resolve(input.readAgents())).then(
      (reports) => {
        if (sequence !== generation) throw new Error("Superseded agent listing");
        return reports;
      },
    );
    const tracked: Promise<void> = request
      .then(
        (agents) => {
          if (generation === sequence) observeListing(agents, at);
        },
        () => undefined,
      )
      .finally(() => {
        if (reading === tracked) reading = null;
      });
    reading = tracked;
    return request;
  };

  /**
   * Reads every agent's state in one request: one at a time, and at most once a minute, counting
   * others' listings and failed reads.
   */
  const read = (): Promise<void> => {
    if (reading !== null) return reading;
    if (Date.now() - readStartedAt < STATUS_FRESH_MS) return Promise.resolve();
    const request = listing();
    const sequence = generation;
    return request.then(
      (agents) => {
        if (sequence !== generation) return;
        for (const listener of Array.from(listingListeners)) listener(agents);
      },
      () => undefined,
    );
  };

  const stale = (environmentId: string) => {
    const last = known.get(environmentId);
    return last === undefined || last.state === null || Date.now() - last.at >= STATUS_FRESH_MS;
  };

  const refreshStale = () => {
    if (!isActive()) return;
    const due = [...watched.keys(), ...listeners.keys()].some(
      (environmentId) => !acted(environmentId) && stale(environmentId),
    );
    if (due) void read();
  };

  /** Keeps what views show and what reads wait on fresh: at once for a new one, then on a tick. */
  const keepFresh = () => {
    if (watched.size === 0 && listeners.size === 0) {
      clearInterval(freshness);
      freshness = undefined;
      return;
    }
    freshness ??= setInterval(refreshStale, FRESHNESS_TICK_MS);
    refreshStale();
  };

  const isAwake = async (environmentId: EnvironmentId) => {
    // A read the tracker already started answers first; asking never starts one.
    if (!acted(environmentId) && !isKnownAwake(environmentId) && reading !== null) await reading;
    // A failed wake stands until a newer report ends it, which also clears it.
    return acted(environmentId) || (!failures.has(environmentId) && isKnownAwake(environmentId));
  };

  const onAwake = (environmentId: EnvironmentId, listener: () => void) => {
    let set = listeners.get(environmentId);
    if (set === undefined) {
      set = new Set();
      listeners.set(environmentId, set);
    }
    set.add(listener);
    keepFresh();
    return () => {
      set.delete(listener);
      if (set.size === 0) listeners.delete(environmentId);
      if (listeners.size === 0 && watched.size === 0) keepFresh();
    };
  };

  const userAction = (environmentId: EnvironmentId) => {
    const waiting = !acted(environmentId) && !isKnownAwake(environmentId);
    actedAt.set(environmentId, Date.now());
    clearTimeout(actionEnds.get(environmentId));
    actionEnds.set(
      environmentId,
      setTimeout(() => {
        actionEnds.delete(environmentId);
        if (isActive()) void read();
      }, USER_ACTION_MS),
    );
    if (waiting) notify(environmentId);
  };

  const reportFailure = (environmentId: EnvironmentId, cause: unknown, at = Date.now()) => {
    const failure = sandboxWakeFailure(cause);
    if (failure === null) return false;
    endAction(environmentId);
    const recorded = failures.get(environmentId);
    const report = known.get(environmentId);
    if (
      (recorded !== undefined && recorded.at > at) ||
      (report !== undefined &&
        report.state !== null &&
        endsWakeFailure(report.state, report.at, at, failure))
    ) {
      return true;
    }
    clearFailure(environmentId);
    const timer = setTimeout(
      () => {
        changed();
        notify(environmentId);
      },
      Math.min(MAX_TIMER_MS, Math.max(0, (failure.retryAt ?? 0) - Date.now())),
    );
    failures.set(environmentId, { failure, at, timer });
    changed();
    return true;
  };

  const reportGone = (environmentId: EnvironmentId, at = Date.now()) => {
    if ((known.get(environmentId)?.at ?? -Infinity) > at) return;
    forget(environmentId, at);
    changed();
    if (isActive()) void read();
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
    switch (known.get(environmentId)?.state) {
      case "awake":
        return AWAKE;
      case "sleeping":
        return ASLEEP;
      case "lost":
        return LOST;
      case null:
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

  const watchStatus = (environmentId: EnvironmentId) => {
    watched.set(environmentId, (watched.get(environmentId) ?? 0) + 1);
    keepFresh();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (watched.get(environmentId) ?? 1) - 1;
      if (left > 0) watched.set(environmentId, left);
      else watched.delete(environmentId);
      if (listeners.size === 0 && watched.size === 0) keepFresh();
    };
  };

  return {
    isAwake,
    onAwake,
    userAction,
    observe,
    listing,
    reset: (active) => {
      generation += 1;
      signedIn = active;
      reading = null;
      readStartedAt = -Infinity;
      for (const id of failures.keys()) clearFailure(id);
      for (const id of actedAt.keys()) endAction(id);
      values.clear();
      reads.clear();
      known.clear();
      statuses.clear();
    },
    onListing: (listener) => {
      listingListeners.add(listener);
      return () => listingListeners.delete(listener);
    },
    reportFailure,
    reportGone,
    status,
    watchStatus,
    subscribe: (listener) => {
      watchers.add(listener);
      return () => watchers.delete(listener);
    },
    queueRead: (environmentId, read) => {
      let permits = reads.get(environmentId);
      if (permits === undefined) {
        permits = Semaphore.makeUnsafe(BACKGROUND_READS);
        reads.set(environmentId, permits);
      }
      return permits.withPermit(read);
    },
    lastValue: <A>(key: string, environmentId: EnvironmentId) => {
      const saved = values.get(environmentId);
      return saved?.has(key) ? Option.some(saved.get(key) as A) : Option.none();
    },
    keepValue: (key, value, environmentId) => {
      if (!signedIn || known.get(environmentId)?.state === null) return;
      let saved = values.get(environmentId);
      if (saved === undefined) values.set(environmentId, (saved = new Map()));
      saved.set(key, value);
    },
    isActive,
  };
}

/**
 * Runs an operation that needs the agent's sandbox awake, such as an exec or a file read: its
 * success is Paddock's report that the sandbox is awake, as of the request's start, and a failed
 * wake is recorded. It asks for nothing more.
 */
export function inAwakeSandbox<A>(
  sandbox: Pick<PaddockSandboxActivity, "observe" | "reportFailure">,
  environmentId: EnvironmentId,
  operation: () => Promise<A>,
): Promise<A> {
  const at = Date.now();
  return operation().then(
    (value) => {
      sandbox.observe(environmentId, "awake", at);
      return value;
    },
    (cause: unknown) => {
      sandbox.reportFailure(environmentId, cause, at);
      throw cause;
    },
  );
}

/**
 * Runs a command through the Padcode API's exec as inAwakeSandbox runs an operation. The API
 * answers 404 not_found only for an agent that is not the user's (a program the sandbox lacks is
 * command_not_found), so that answer reports the agent gone.
 */
export function execInAwakeSandbox<A>(
  sandbox: Pick<PaddockSandboxActivity, "observe" | "reportFailure" | "reportGone">,
  environmentId: EnvironmentId,
  exec: () => Promise<A>,
): Promise<A> {
  const at = Date.now();
  return inAwakeSandbox(sandbox, environmentId, exec).catch((cause: unknown) => {
    const error = cause as { readonly status?: unknown; readonly code?: unknown } | null;
    if (error?.status === 404 && error.code === "not_found") sandbox.reportGone(environmentId, at);
    throw cause;
  });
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
    () => sandbox.lastValue<A>(key, environmentId),
  );
  let phase: "checking" | "reading" | "skipped" = "checking";
  let noticed = false;
  const run = sandbox.queueRead(
    environmentId,
    Effect.flatMap(Clock.currentTimeMillis, (startedAt) =>
      read.pipe(
        // Every background read runs in the sandbox, so its answer reports it awake.
        Effect.tap((value) =>
          Effect.sync(() => {
            sandbox.keepValue(key, value, environmentId);
            sandbox.observe(environmentId, "awake", startedAt);
          }),
        ),
        Effect.catch((error) => {
          if (!sandbox.reportFailure(environmentId, error, startedAt)) return Effect.fail(error);
          phase = "skipped";
          return Effect.fromOption(previous).pipe(Effect.mapError(() => error));
        }),
      ),
    ),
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
