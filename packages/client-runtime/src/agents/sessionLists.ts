// @effect-diagnostics globalTimers:off globalDate:off - The lists wait and retry outside an Effect runtime.
import type { PaddockClient, Session, SessionsFollow } from "@paddockai/client";
import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-i18n";

import { paddockSessionIdOf } from "../paddockChildThreadRef.ts";
import { keepKnownBackground, sessionsRetryDelayMs } from "../paddockSessions.ts";
import type { PaddockSandboxActivity } from "../state/paddockSandbox.ts";
import type { AgentDirectory } from "./directory.ts";

/** How far one agent's session list has been read. */
export type AgentSessionListRead =
  | { readonly state: "reading" }
  | { readonly state: "read" }
  | { readonly state: "failed"; readonly error: string };

/** One agent's session list, kept current by Paddock's session watch. */
export interface AgentSessionList {
  /** Newest first by creation; null until the list has been read. */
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
 * Whether an agent's sessions are read: `unlisted` once the directory is read and the id
 * is not one of its agents (or is null), `unread` while the directory or the list is not read.
 */
export type AgentSessionsRead = "read" | "unread" | "unlisted";

const UNREAD: AgentSessionList = { sessions: null, read: { state: "reading" } };
const READ: AgentSessionListRead = { state: "read" };
/** More sessions than an agent has: the list is read whole. */
const EVERY_SESSION = 1_000_000;
const UNANSWERED_MS = 3_000;
/** How long a read list may be cut off before it says so: a reconnect is usually done by then. */
const CUT_OFF_MS = 10_000;
/** A timer this late did not run while the app was suspended, so it measured nothing. */
const SUSPENDED_MS = 1_000;
const NO_CONNECTION = msg("no connection to Paddock");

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
  readonly retry: () => void;
  readonly resume: () => void;
  readonly close: () => void;
}

/**
 * Keeps one agent's list, all of its sessions. The SDK connects again by itself; a list the server
 * refuses is opened anew, showing the sessions read before until it is read. A list that stays cut
 * off is failed, its sessions still shown, until the watch is open again.
 */
function driveSessionList(input: {
  readonly environmentId: EnvironmentId;
  readonly open: () => SessionsFollow;
  readonly publish: (list: AgentSessionList) => void;
  readonly onSessions: (sessions: ReadonlyArray<Session>) => void;
}): SessionListDriver {
  let follow: SessionsFollow | null = null;
  let current = UNREAD;
  let closed = false;
  let failures = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let cutOffTimer: ReturnType<typeof setTimeout> | undefined;

  const set = (sessions: ReadonlyArray<Session> | null, read: AgentSessionListRead) => {
    if (closed || (sessions === current.sessions && sameRead(read, current.read))) return;
    const changed = sessions !== current.sessions;
    if (sessions !== null && sessions.some((session) => session.agentId !== input.environmentId)) {
      sessions = sessions.filter((session) => session.agentId === input.environmentId);
    }
    if (changed && sessions !== null) sessions = keepKnownBackground(sessions, current.sessions);
    current = { sessions, read };
    input.publish(current);
    if (changed && sessions !== null) input.onSessions(sessions);
  };

  const fail = (error: string) => set(current.sessions, { state: "failed", error });

  const connected = () => {
    clearTimeout(cutOffTimer);
    cutOffTimer = undefined;
  };

  const cutOff = () => {
    if (cutOffTimer !== undefined) return;
    const wait = current.sessions === null ? UNANSWERED_MS : CUT_OFF_MS;
    const due = Date.now() + wait;
    cutOffTimer = setTimeout(() => {
      cutOffTimer = undefined;
      if (Date.now() - due >= SUSPENDED_MS) cutOff();
      else fail(NO_CONNECTION);
    }, wait);
  };

  const read = async () => {
    clearTimeout(retryTimer);
    let listed = false;
    try {
      const list = input.open();
      follow = list;
      for await (const update of list) {
        if (update.kind === "list") {
          connected();
          listed = true;
          failures = 0;
          set(update.sessions, READ);
        } else if (update.kind === "connection" && update.state === "reconnecting") {
          cutOff();
        } else if (update.kind === "connection" && update.state === "open") {
          connected();
          // The watch goes on from its cursor and gives the list again only once it changes.
          if (listed) set(current.sessions, READ);
        }
      }
    } catch (cause) {
      follow = null;
      if (closed) return;
      fail(causeMessage(cause));
      retryTimer = setTimeout(() => void read(), sessionsRetryDelayMs(failures));
      failures += 1;
    } finally {
      connected();
    }
  };

  const resume = () => {
    if (closed || current.read.state === "reading") return;
    if (follow === null) void read();
    else follow.reconnect();
  };

  void read();
  return {
    retry: () => {
      if (current.read.state === "failed") resume();
    },
    resume,
    close: () => {
      closed = true;
      clearTimeout(retryTimer);
      connected();
      follow?.close();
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
 * The session list of every listed agent, and the one rule for whether an agent's sessions (its
 * projects) are read. A list opens while `agentSessionListsAtom` is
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
        open: () =>
          input
            .client()
            .agent(environmentId)
            .sessions.follow({ order: "createdAt", limit: EVERY_SESSION }),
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
          // A turn that only waits for an answer stays open while its sandbox sleeps.
          if (
            sessions.some(
              ({ deleted, summary }) =>
                !deleted &&
                summary.lastTurn?.state === "running" &&
                summary.pendingQuestions.length === 0,
            )
          ) {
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
      // A deep link can arrive before the list. Probe with the requested server's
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
   * An agent's sessions as an async result: initial until they are read, a failure while the list
   * failed with no sessions, else the sessions, waiting while a failed list is read again.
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

  /** The directory is read, and it lists no agent or one agent's sessions have been read. */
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
