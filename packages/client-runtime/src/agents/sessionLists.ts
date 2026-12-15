// @effect-diagnostics globalTimers:off - The lists page and retry outside an Effect runtime.
import type { PaddockClient, Session, SessionsFollow } from "@paddockai/client";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { sessionsRetryDelayMs } from "../paddockSessions.ts";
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

interface SessionListDriver {
  readonly reconnect: () => void;
  readonly close: () => void;
}

function driveSessionList(input: {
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
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let healthyTimer: ReturnType<typeof setTimeout> | undefined;

  const set = (sessions: ReadonlyArray<Session> | null, read: AgentSessionListRead) => {
    if (closed || (sessions === current.sessions && sameRead(read, current.read))) return;
    const changed = sessions !== current.sessions;
    current = { sessions, read };
    input.publish(current);
    if (changed && sessions !== null) input.onSessions(sessions);
  };

  const sessionsOf = (list: SessionsFollow) =>
    list.loading
      ? current.sessions
      : list.error !== null && list.sessions.length === 0 && current.sessions === null
        ? null
        : list.sessions;

  const fail = (error: string) => {
    clearTimeout(healthyTimer);
    clearTimeout(retryTimer);
    set(current.sessions, { state: "failed", error });
    retryTimer = setTimeout(retry, sessionsRetryDelayMs(failures));
    failures += 1;
  };

  const page = async (list: SessionsFollow) => {
    paging = true;
    try {
      for (;;) {
        await list.loadMore();
        if (closed || list !== follow) return;
        if (list.error !== null) {
          set(sessionsOf(list), current.read);
          return fail(list.error.message);
        }
        if (!list.hasMore) {
          set(sessionsOf(list), READ);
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
    if (list.error !== null && !paging && current.read.state !== "failed") {
      set(sessions, current.read);
      fail(list.error.message);
      return;
    }
    set(sessions, current.read);
  };

  const start = () => {
    let list: SessionsFollow;
    try {
      list = input.open();
    } catch (cause) {
      fail(causeMessage(cause));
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
    follow.reconnect();
    void page(follow);
  }

  start();
  return {
    reconnect: () => {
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
  readonly directory: Pick<AgentDirectory<E>, "agentListAtom" | "agentEntryAtom">;
  readonly onSessions: (
    registry: AtomRegistry.AtomRegistry,
    sessions: ReadonlyArray<Session>,
  ) => void;
  readonly label: string;
}) {
  const agentSessionListAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(UNREAD).pipe(Atom.keepAlive, Atom.withLabel(`${input.label}:list:${environmentId}`)),
  );

  const drivers = new Map<EnvironmentId, SessionListDriver>();

  const driverAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): void => {
      const registry = get.registry;
      const driver = driveSessionList({
        open: () => input.client().agent(environmentId).sessions.follow({ order: "createdAt" }),
        publish: (list) => registry.set(agentSessionListAtom(environmentId), list),
        onSessions: (sessions) => input.onSessions(registry, sessions),
      });
      drivers.set(environmentId, driver);
      get.addFinalizer(() => {
        driver.close();
        if (drivers.get(environmentId) === driver) drivers.delete(environmentId);
        registry.set(agentSessionListAtom(environmentId), UNREAD);
      });
    }).pipe(Atom.withLabel(`${input.label}:driver:${environmentId}`)),
  );

  const agentSessionListsAtom = Atom.make((get): void => {
    for (const environmentId of get(input.directory.agentListAtom).entries.keys()) {
      get(driverAtom(environmentId));
    }
  }).pipe(Atom.withLabel(`${input.label}:lists`));

  const agentSessionsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(agentSessionListAtom(environmentId)).sessions).pipe(
      Atom.withLabel(`${input.label}:sessions:${environmentId}`),
    ),
  );

  const agentSessionsReadAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make((get) => {
      if (environmentId === null) return false;
      const agents = get(input.directory.agentListAtom);
      if (!agents.isReady) return false;
      return (
        !agents.entries.has(environmentId) ||
        get(agentSessionListAtom(environmentId)).read.state === "read"
      );
    }).pipe(Atom.withLabel(`${input.label}:read:${environmentId}`)),
  );

  const readAgentIdsAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
    const read = new Set<EnvironmentId>();
    for (const environmentId of get(input.directory.agentListAtom).entries.keys()) {
      if (get(agentSessionListAtom(environmentId)).read.state === "read") read.add(environmentId);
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
      const list = get(agentSessionListAtom(environmentId));
      if (list.sessions === null && list.read.state !== "failed") return false;
    }
    return true;
  }).pipe(Atom.withLabel(`${input.label}:answered`));

  const failedAgentSessionListsAtom = Atom.make((get): ReadonlyArray<AgentSessionListFailure> => {
    const failures: Array<AgentSessionListFailure> = [];
    for (const environmentId of get(input.directory.agentListAtom).entries.keys()) {
      const { read } = get(agentSessionListAtom(environmentId));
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

  /** Failed lists retry at once; read lists resume their watch from its cursor. */
  const reconnectAgentSessionLists = (): void => {
    for (const driver of drivers.values()) driver.reconnect();
  };

  return {
    agentSessionListsAtom,
    agentSessionListAtom,
    agentSessionsAtom,
    agentSessionsReadAtom,
    allAgentSessionsReadAtom,
    readAgentIdsAtom,
    agentSessionListsAnsweredAtom,
    failedAgentSessionListsAtom,
    reconnectAgentSessionLists,
  };
}
