// @effect-diagnostics globalTimers:off - The lists page and retry outside an Effect runtime.
import type { PaddockClient, Session, SessionsFollow } from "@paddockai/client";
import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { paddockSessionIdOf } from "../paddockChildThreadRef.ts";
import { sessionsRetryDelayMs } from "../paddockSessions.ts";
import type { PaddockSandboxActivity } from "../state/paddockSandbox.ts";
import type { AgentDirectory } from "./directory.ts";

/** How far one agent's session list has been read. */
export type AgentSessionListRead =
  | { readonly state: "reading" }
  | { readonly state: "read" }
  | { readonly state: "failed"; readonly error: string };

/** One agent's session list, kept current by Paddock's session watch. */
export interface AgentSessionList {
  /** Newest first by creation; null until the first page has been read. */
  readonly sessions: ReadonlyArray<Session> | null;
  readonly read: AgentSessionListRead;
}

export interface AgentSessionListFailure {
  readonly environmentId: EnvironmentId;
  readonly agentName: string;
  readonly error: string;
}

export function sessionListFailureInScope(
  failures: ReadonlyArray<AgentSessionListFailure>,
  environmentId: EnvironmentId | null,
  projects: ReadonlyArray<ScopedProjectRef>,
): AgentSessionListFailure | undefined {
  return failures.find(
    (failure) =>
      (environmentId === null || failure.environmentId === environmentId) &&
      (projects.length === 0 ||
        projects.some((ref) => ref.environmentId === failure.environmentId)),
  );
}

/**
 * Whether an agent's sessions are read in full: `unlisted` once the directory is read and the id
 * is not one of its agents (or is null), `unread` while the directory or the list is not read.
 */
export type AgentSessionsRead = "read" | "unread" | "unlisted";

const UNREAD: AgentSessionList = { sessions: null, read: { state: "reading" } };
const READ: AgentSessionListRead = { state: "read" };
const HEALTHY_MS = 30_000;

function sameRead(left: AgentSessionListRead, right: AgentSessionListRead): boolean {
  return (
    left.state === right.state &&
    (left.state !== "failed" || right.state !== "failed" || left.error === right.error)
  );
}

function causeMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Older in the list's order: newest first by creation, then by id. */
function olderThan(left: Session, right: Session): boolean {
  return (
    left.createdAt < right.createdAt || (left.createdAt === right.createdAt && left.id < right.id)
  );
}

/** The sessions read so far, then the part of the list read before that is older than all of them. */
function withOlder(
  fresh: ReadonlyArray<Session>,
  older: ReadonlyArray<Session>,
): ReadonlyArray<Session> {
  const oldest = fresh.at(-1);
  if (oldest === undefined) return fresh;
  const ids = new Set(fresh.map((session) => session.id));
  const tail = older.filter((session) => !ids.has(session.id) && olderThan(session, oldest));
  return tail.length === 0 ? fresh : [...fresh, ...tail];
}

interface SessionListDriver {
  readonly retry: () => void;
  readonly resume: () => void;
  readonly close: () => void;
}

/**
 * Reads one agent's list to its last page. A failed page is read again from its cursor; a stopped
 * watch reads the list again from its first page, showing the older part of the last list until
 * it is read in full.
 */
function driveSessionList(input: {
  readonly environmentId: EnvironmentId;
  readonly open: () => SessionsFollow;
  readonly publish: (list: AgentSessionList) => void;
  readonly onSessions: (sessions: ReadonlyArray<Session>) => void;
}): SessionListDriver {
  let follow: SessionsFollow | null = null;
  let unsubscribe = () => {};
  let current = UNREAD;
  let paging = false;
  let closed = false;
  let failures = 0;
  let failedPage = false;
  let pageRead = false;
  let stoppedWhilePaging = false;
  let older: ReadonlyArray<Session> | null = null;
  let merged: {
    readonly fresh: ReadonlyArray<Session>;
    readonly sessions: ReadonlyArray<Session>;
  } | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let healthyTimer: ReturnType<typeof setTimeout> | undefined;

  const set = (sessions: ReadonlyArray<Session> | null, read: AgentSessionListRead) => {
    if (closed || (sessions === current.sessions && sameRead(read, current.read))) return;
    const changed = sessions !== current.sessions;
    if (sessions !== null && sessions.some((session) => session.agentId !== input.environmentId)) {
      sessions = sessions.filter((session) => session.agentId === input.environmentId);
    }
    current = { sessions, read };
    input.publish(current);
    if (changed && sessions !== null) input.onSessions(sessions);
  };

  const sessionsOf = (list: SessionsFollow): ReadonlyArray<Session> | null => {
    if (list.loading) return current.sessions;
    if (list.error !== null && list.sessions.length === 0 && current.sessions === null) return null;
    if (older === null) return list.sessions;
    if (merged?.fresh !== list.sessions) {
      merged = { fresh: list.sessions, sessions: withOlder(list.sessions, older) };
    }
    return merged.sessions;
  };

  const fail = (error: string, page: boolean) => {
    clearTimeout(healthyTimer);
    clearTimeout(retryTimer);
    failedPage = page;
    set(current.sessions, { state: "failed", error });
    retryTimer = setTimeout(retry, sessionsRetryDelayMs(failures));
    failures += 1;
  };

  const page = async (list: SessionsFollow) => {
    paging = true;
    try {
      for (;;) {
        pageRead = false;
        stoppedWhilePaging = false;
        await list.loadMore();
        if (closed || list !== follow) return;
        if (list.error !== null) {
          set(sessionsOf(list), current.read);
          return fail(list.error.message, pageRead && !stoppedWhilePaging);
        }
        if (!list.hasMore) {
          older = null;
          merged = null;
          set(list.sessions, READ);
          clearTimeout(healthyTimer);
          healthyTimer = setTimeout(() => {
            failures = 0;
          }, HEALTHY_MS);
          return;
        }
      }
    } finally {
      if (list === follow) paging = false;
    }
  };

  const changed = () => {
    const list = follow;
    if (list === null || closed) return;
    const sessions = sessionsOf(list);
    if (paging && list.loadingMore) {
      if (list.error === null) pageRead = true;
      else stoppedWhilePaging = true;
    }
    if (list.error !== null && !paging && current.read.state !== "failed") {
      set(sessions, current.read);
      fail(list.error.message, false);
      return;
    }
    set(sessions, current.read);
  };

  const start = () => {
    let list: SessionsFollow;
    try {
      list = input.open();
    } catch (cause) {
      fail(causeMessage(cause), false);
      return;
    }
    follow = list;
    unsubscribe = list.subscribe(changed);
    void page(list);
    changed();
  };

  function retry() {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    if (closed || paging) return;
    if (follow === null) return start();
    if (!failedPage) {
      older = current.sessions;
      follow.reconnect();
    }
    void page(follow);
  }

  start();
  return {
    retry: () => {
      if (!closed && current.read.state === "failed") retry();
    },
    resume: () => {
      if (closed) return;
      if (current.read.state === "failed") retry();
      else if (current.read.state === "read") follow?.reconnect();
    },
    close: () => {
      closed = true;
      clearTimeout(retryTimer);
      clearTimeout(healthyTimer);
      unsubscribe();
      follow?.close();
      follow = null;
    },
  };
}

function sameIds(left: ReadonlySet<EnvironmentId>, right: ReadonlySet<EnvironmentId>): boolean {
  return left.size === right.size && [...left].every((id) => right.has(id));
}

function sameFailures(
  left: ReadonlyArray<AgentSessionListFailure>,
  right: ReadonlyArray<AgentSessionListFailure>,
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (failure, index) =>
        failure.environmentId === right[index]!.environmentId &&
        failure.agentName === right[index]!.agentName &&
        failure.error === right[index]!.error,
    )
  );
}

/**
 * The session list of every listed agent, read to its last page, and the one rule for whether an
 * agent's sessions (its projects) are read in full. A list opens while `agentSessionListsAtom` is
 * mounted and the agent is listed; reading the other atoms never opens one.
 */
export function createAgentSessionLists<E>(input: {
  readonly client: () => PaddockClient;
  readonly directory: Pick<
    AgentDirectory<E>,
    "agentListAtom" | "agentEntryAtom" | "agentScopeAtom" | "agentUnavailableAtom"
  >;
  readonly onSessions: (
    registry: AtomRegistry.AtomRegistry,
    sessions: ReadonlyArray<Session>,
  ) => void;
  /** A session running a turn reports its agent's sandbox awake: a turn runs only in one. */
  readonly sandbox: Pick<PaddockSandboxActivity, "observe">;
  readonly label: string;
}) {
  const listFamily = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(UNREAD).pipe(Atom.keepAlive, Atom.withLabel(`${input.label}:list:${environmentId}`)),
  );

  /** An agent's list as its driver publishes it; only the driver writes it. */
  const agentSessionListAtom = (environmentId: EnvironmentId): Atom.Atom<AgentSessionList> =>
    listFamily(environmentId);

  const drivers = new Map<EnvironmentId, SessionListDriver>();

  const driverAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): void => {
      const registry = get.registry;
      const scope = get(input.directory.agentScopeAtom(environmentId));
      if (scope === null) return;
      const driver = driveSessionList({
        environmentId,
        open: () => input.client().agent(environmentId).sessions.follow({ order: "createdAt" }),
        publish: (list) => {
          if (scope.signal.aborted) return;
          const sessions = list.sessions;
          if (sessions !== null) {
            for (const session of sessions) {
              if (session.deleted) scope.sessions.delete(session.id);
              else scope.sessions.add(session.id);
            }
          }
          registry.set(listFamily(environmentId), list);
        },
        onSessions: (sessions) => {
          if (scope.signal.aborted) return;
          input.onSessions(
            registry,
            sessions.filter((session) => !session.deleted),
          );
          if (sessions.some((session) => !session.deleted && session.summary.running)) {
            input.sandbox.observe(environmentId, "awake");
          }
        },
      });
      drivers.set(environmentId, driver);
      const close = () => {
        if (drivers.get(environmentId) !== driver) return;
        drivers.delete(environmentId);
        driver.close();
        const list = listFamily(environmentId);
        if (registry.getNodes().has(list)) registry.set(list, UNREAD);
      };
      scope.signal.addEventListener("abort", close, { once: true });
      get.addFinalizer(() => {
        scope.signal.removeEventListener("abort", close);
        close();
      });
    }).pipe(Atom.withLabel(`${input.label}:driver:${environmentId}`)),
  );

  const agentSessionListsAtom = Atom.make((get): void => {
    for (const environmentId of get(input.directory.agentListAtom).entries.keys()) {
      get(driverAtom(environmentId));
    }
  }).pipe(Atom.withLabel(`${input.label}:lists`));

  const agentSessionsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(listFamily(environmentId)).sessions).pipe(
      Atom.withLabel(`${input.label}:sessions:${environmentId}`),
    ),
  );

  type SessionTarget = "pending" | "available" | "missing" | "unavailable" | "failed";
  const sessionTargetFamily = Atom.family((key: string) => {
    const [environmentId, sessionId] = JSON.parse(key) as [EnvironmentId, string];
    const listed = Atom.make(
      (get) =>
        get(agentSessionsAtom(environmentId))?.some(
          (session) =>
            session.id === sessionId && session.agentId === environmentId && !session.deleted,
        ) ?? false,
    );
    return Atom.make((get): SessionTarget => {
      const agents = get(input.directory.agentListAtom);
      if (!agents.isReady) return "pending";
      if (get(input.directory.agentUnavailableAtom(environmentId))) return "unavailable";
      if (!agents.entries.has(environmentId)) return "missing";
      const scope = get(input.directory.agentScopeAtom(environmentId));
      if (scope === null) return "missing";
      if (get(listed) || scope.sessions.has(sessionId)) return "available";
      // A deep link can arrive before this page of the list. Probe with the requested server's
      // credential, never the unverified session's, before mounting any SDK session hooks.
      const controller = new AbortController();
      get.addFinalizer(() => controller.abort());
      const current = () => !scope.signal.aborted && !controller.signal.aborted;
      const probe = async () =>
        input.client().agent(environmentId).session(sessionId).get({ signal: controller.signal });
      void probe().then(
        (session) => {
          if (!current()) return;
          if (session.id !== sessionId || session.agentId !== environmentId || session.deleted) {
            get.setSelf("missing");
            return;
          }
          scope.sessions.add(sessionId);
          get.setSelf("available");
        },
        (error: unknown) => {
          if (!current()) return;
          const status = (error as { status?: number } | null)?.status;
          get.setSelf(status === 403 || status === 404 ? "missing" : "failed");
        },
      );
      return "pending";
    }).pipe(Atom.withLabel(`${input.label}:session-target:${key}`));
  });
  const agentSessionTargetAtom = (environmentId: EnvironmentId, threadId: string) =>
    sessionTargetFamily(JSON.stringify([environmentId, paddockSessionIdOf(threadId)]));

  const agentSessionsReadAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make((get): AgentSessionsRead => {
      if (environmentId === null) return "unlisted";
      const agents = get(input.directory.agentListAtom);
      if (!agents.isReady || get(input.directory.agentUnavailableAtom(environmentId)))
        return "unread";
      if (!agents.entries.has(environmentId)) return "unlisted";
      return get(listFamily(environmentId)).read.state === "read" ? "read" : "unread";
    }).pipe(Atom.withLabel(`${input.label}:read:${environmentId}`)),
  );

  /**
   * An agent's sessions as an async result: initial until the first page is read, a failure while
   * the list failed with no sessions, else the sessions, waiting until they are read in full.
   */
  const agentSessionsResultAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): AsyncResult.AsyncResult<ReadonlyArray<Session>, string> => {
      const { sessions, read } = get(listFamily(environmentId));
      if (read.state === "failed" && (sessions === null || sessions.length === 0)) {
        return AsyncResult.fail(read.error);
      }
      if (sessions === null) return AsyncResult.initial(true);
      return AsyncResult.success(sessions, { waiting: read.state !== "read" });
    }).pipe(Atom.withLabel(`${input.label}:result:${environmentId}`)),
  );

  const readAgentIdsAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
    const read = new Set<EnvironmentId>();
    for (const environmentId of get(input.directory.agentListAtom).entries.keys()) {
      if (get(listFamily(environmentId)).read.state === "read") read.add(environmentId);
    }
    const previous = Option.getOrNull(get.self<ReadonlySet<EnvironmentId>>());
    return previous !== null && sameIds(previous, read) ? previous : read;
  }).pipe(Atom.withLabel(`${input.label}:read-ids`));

  const allAgentSessionsReadAtom = Atom.make((get) => {
    const agents = get(input.directory.agentListAtom);
    return agents.isReady && get(readAgentIdsAtom).size === agents.entries.size;
  }).pipe(Atom.withLabel(`${input.label}:all-read`));

  const agentSessionListsAnsweredAtom = Atom.make((get) => {
    const agents = get(input.directory.agentListAtom);
    if (!agents.isReady) return false;
    for (const environmentId of agents.entries.keys()) {
      const list = get(listFamily(environmentId));
      if (list.sessions === null && list.read.state !== "failed") return false;
    }
    return true;
  }).pipe(Atom.withLabel(`${input.label}:answered`));

  /** The directory is read, and it lists no agent or one agent's first page has been read. */
  const agentSessionsListedAtom = Atom.make((get) => {
    const agents = get(input.directory.agentListAtom);
    if (!agents.isReady) return false;
    if (agents.entries.size === 0) return true;
    for (const environmentId of agents.entries.keys()) {
      if (get(listFamily(environmentId)).sessions !== null) return true;
    }
    return false;
  }).pipe(Atom.withLabel(`${input.label}:listed`));

  const failedAgentSessionListsAtom = Atom.make((get): ReadonlyArray<AgentSessionListFailure> => {
    const failures: Array<AgentSessionListFailure> = [];
    for (const environmentId of get(input.directory.agentListAtom).entries.keys()) {
      const { read } = get(listFamily(environmentId));
      if (read.state !== "failed") continue;
      failures.push({
        environmentId,
        agentName: get(input.directory.agentEntryAtom(environmentId))?.displayName ?? environmentId,
        error: read.error,
      });
    }
    const previous = Option.getOrNull(get.self<ReadonlyArray<AgentSessionListFailure>>());
    return previous !== null && sameFailures(previous, failures) ? previous : failures;
  }).pipe(Atom.withLabel(`${input.label}:failures`));

  /** Failed lists read again at once; the others are left alone. */
  const retryFailedAgentSessionLists = (): void => {
    for (const driver of drivers.values()) driver.retry();
  };

  /** Failed lists read again at once and read lists resume their watch from its cursor. */
  const reconnectAgentSessionLists = (): void => {
    for (const driver of drivers.values()) driver.resume();
  };

  return {
    agentSessionListsAtom,
    agentSessionListAtom,
    agentSessionTargetAtom,
    agentSessionsAtom,
    agentSessionsReadAtom,
    agentSessionsResultAtom,
    allAgentSessionsReadAtom,
    readAgentIdsAtom,
    agentSessionListsAnsweredAtom,
    agentSessionsListedAtom,
    failedAgentSessionListsAtom,
    retryFailedAgentSessionLists,
    reconnectAgentSessionLists,
  };
}
