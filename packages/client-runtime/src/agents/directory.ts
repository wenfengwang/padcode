// @effect-diagnostics globalTimers:off - The directory shares the sandbox tracker’s request and foreground lifetime.
import type { Agent, TokenScope } from "@paddockai/client";
import type { UserEvent } from "@t3tools/padcode-api/contract/events";
import type { AgentDirectoryFields } from "@t3tools/padcode-api/contract/agents";
import { EnvironmentId } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { EnvironmentListState } from "../state/connections.ts";
import type { AgentSandboxStatus, PaddockSandboxActivity } from "../state/paddockSandbox.ts";
import { agentConnectionPhase } from "./sandboxStatus.ts";

/** `GET /paddock/agents` extends the Paddock agent with Padcode's server directory fields. */
export type ListedAgent = Agent & AgentDirectoryFields;

export interface AgentListing {
  readonly data: ReadonlyArray<ListedAgent>;
  readonly unavailableAgentIds: ReadonlyArray<string>;
}

type AgentReport = ListedAgent | { readonly id: string; readonly sandbox: null };

export function agentReports({
  data,
  unavailableAgentIds,
}: AgentListing): ReadonlyArray<AgentReport> {
  return [...data, ...unavailableAgentIds.map((id) => ({ id, sandbox: null }))];
}

/** One uninterrupted listing for this user and server. A rejoin gets a new scope. */
export interface AgentScope {
  readonly userId: string;
  readonly environmentId: EnvironmentId;
  readonly sessions: Set<string>;
  readonly role: ListedAgent["role"];
  readonly signal: AbortSignal;
}

export type AgentScopeAtom = (id: EnvironmentId) => Atom.Atom<AgentScope | null>;

/** A fresh result per authority. Refresh keeps its last success; changing accounts or losing
 * a server drops the old atom, including its previous success and retry timer. */
export function scopedResult<A, E>(
  access: (get: Atom.AtomContext) => string | AbortSignal | null | undefined,
  create: (
    refresh: Atom.Atom<object>,
    scope: string | AbortSignal,
  ) => Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) {
  const refresh = Atom.make(() => ({}));
  const byScope = Atom.family((scope: string | AbortSignal) => create(refresh, scope));
  return Atom.readable(
    (get) => {
      const scope = access(get);
      return scope == null ? AsyncResult.initial<A, E>() : get(byScope(scope));
    },
    (reload) => reload(refresh),
  );
}

/**
 * A Paddock agent in the slot of a T3 environment: `environmentId` is the agent id. Its sandbox
 * state is not here: `agentSandboxStatusAtom` is the one status.
 */
export interface AgentEntry {
  readonly environmentId: EnvironmentId;
  readonly agent: Omit<ListedAgent, "sandbox">;
  readonly displayName: string;
}

function trimmedText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function agentDisplayName(agent: Pick<Agent, "id" | "metadata">): string {
  return trimmedText(agent.metadata.name) || trimmedText(agent.metadata.machineName) || agent.id;
}

interface DirectoryState<E> {
  readonly result: AsyncResult.AsyncResult<ReadonlyArray<AgentEntry>, E>;
  readonly unavailable: ReadonlySet<string>;
  readonly projection: number;
  readonly scopes: ReadonlyMap<string, AgentScope>;
  readonly refresh: () => void;
  readonly suspend: (scope: AgentScope) => void;
}

export function createAgentDirectory<E>(input: {
  readonly toError: (cause: unknown) => E;
  readonly sandbox: Pick<
    PaddockSandboxActivity<AgentReport>,
    "listing" | "onListing" | "status" | "watchStatus" | "subscribe" | "reset" | "isActive"
  >;
  readonly userIdAtom?: Atom.Atom<string | null | undefined>;
  readonly subscribe?: (listener: {
    readonly onLoad?: () => void;
    readonly onEvent: (event: UserEvent) => void;
  }) => () => void;
  readonly label: string;
}) {
  const stateAtom = Atom.make((get): DirectoryState<E> => {
    const userId = input.userIdAtom === undefined ? "" : get(input.userIdAtom);
    input.sandbox.reset(typeof userId === "string");
    if (typeof userId !== "string") {
      return {
        result: userId === undefined ? AsyncResult.initial() : AsyncResult.success([]),
        unavailable: new Set(),
        scopes: new Map(),
        projection: 0,
        refresh: () => {},
        suspend: () => {},
      };
    }
    const scopes = new Map<
      string,
      AgentScope & { readonly grants: ListedAgent["grants"]; readonly revoke: () => void }
    >();
    let closed = false;
    let pending = false;
    let dirty = false;
    let failures = 0;
    let projection = 0;
    let resync = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let entries: ReadonlyArray<AgentEntry> | null = null;
    let state: DirectoryState<E> = {
      result: AsyncResult.initial(true),
      unavailable: new Set(),
      scopes,
      projection,
      refresh,
      suspend,
    };
    const publish = (result: DirectoryState<E>["result"], unavailable = state.unavailable) => {
      state = { result, unavailable, scopes, projection, refresh, suspend };
      get.setSelf(state);
    };
    const schedule = (delay: number) => {
      clearTimeout(retry);
      retry = setTimeout(() => {
        if (input.sandbox.isActive()) refresh();
        else schedule(60_000);
      }, delay);
    };
    function suspend(scope: AgentScope) {
      const id = scope.environmentId;
      if (closed || scope.role !== "member" || scopes.get(id) !== scope || entries === null) return;
      const current = scopes.get(id)!;
      scopes.delete(id);
      current.revoke();
      entries = entries.filter((entry) => entry.environmentId !== id);
      if (projection > 0) projection += 1;
      publish(AsyncResult.success(entries), new Set([...state.unavailable, id]));
      if (pending) dirty = true;
      else schedule(60_000);
    }
    const accept = (reports: ReadonlyArray<AgentReport>, tracked: boolean) => {
      if (closed) return;
      clearTimeout(retry);
      failures = 0;
      const unavailable = new Set<string>();
      const next = new Map<string, AgentEntry>();
      for (const report of reports) {
        if (report.sandbox === null) {
          unavailable.add(report.id);
          continue;
        }
        const { sandbox: _, ...agent } = report;
        next.set(agent.id, {
          agent,
          environmentId: EnvironmentId.make(agent.id),
          displayName: agentDisplayName(agent),
        });
      }
      if (unavailable.size > 0) schedule(60_000);
      const listed = Array.from(next.values());
      if (
        !resync &&
        tracked &&
        Equal.equals(entries, listed) &&
        Equal.equals(state.unavailable, unavailable)
      )
        return;
      let changed = false;
      for (const [id, scope] of scopes) {
        const after = next.get(id);
        if (
          after === undefined ||
          scope.role !== after.agent.role ||
          !Equal.equals(scope.grants, after.agent.grants)
        ) {
          changed = true;
          scopes.delete(id);
          scope.revoke();
        }
      }
      for (const { agent } of listed) {
        if (scopes.has(agent.id)) continue;
        changed = true;
        const controller = new AbortController();
        scopes.set(agent.id, {
          userId,
          environmentId: EnvironmentId.make(agent.id),
          sessions: new Set(),
          role: agent.role,
          grants: agent.grants,
          signal: controller.signal,
          revoke: () => controller.abort(),
        });
      }
      if (resync || (changed && projection > 0)) projection += 1;
      resync = false;
      entries = listed;
      publish(AsyncResult.success(listed), unavailable);
    };
    function refresh() {
      if (closed) return;
      if (pending) {
        dirty = true;
        return;
      }
      clearTimeout(retry);
      pending = true;
      if (entries !== null) publish(AsyncResult.success(entries, { waiting: true }));
      const superseded = () => {
        pending = false;
        if (closed) return true;
        if (!dirty) return false;
        dirty = false;
        refresh();
        return true;
      };
      void input.sandbox.listing().then(
        (reports) => {
          if (!superseded()) accept(reports, false);
        },
        (error: unknown) => {
          if (superseded()) return;
          if (entries === null) publish(AsyncResult.fail(input.toError(error)));
          schedule(Math.min(5_000 * 2 ** failures++, 60_000));
        },
      );
    }
    const stop = input.sandbox.onListing((reports) => accept(reports, true));
    const unsubscribe = input.subscribe?.({
      onLoad: () => {
        resync = true;
        refresh();
      },
      onEvent: (event) => {
        if (event.type === "servers.changed") refresh();
      },
    });
    get.addFinalizer(() => {
      closed = true;
      clearTimeout(retry);
      stop();
      unsubscribe?.();
      for (const scope of scopes.values()) scope.revoke();
      scopes.clear();
    });
    if (!pending) refresh();
    return state;
  }).pipe(Atom.withLabel(`${input.label}:account`));

  // Resolve resync and membership changes at the same listing, so a single replay gap cannot
  // trigger two full reloads of each per-user projection.
  const projectionAtom = Atom.make((get) => get(stateAtom).projection);
  const subscribeServerEvents = (
    registry: AtomRegistry.AtomRegistry,
    listener: {
      readonly onEvent: (event: UserEvent) => void;
      readonly onLoad: () => void;
    },
  ) => {
    const stop = registry.subscribe(
      projectionAtom,
      (revision) => {
        if (revision !== 0) listener.onLoad();
      },
      { immediate: true },
    );
    const unsubscribe = input.subscribe?.({ onEvent: listener.onEvent });
    return () => {
      stop();
      unsubscribe?.();
    };
  };

  const agentDirectoryAtom = Atom.make((get) => get(stateAtom).result).pipe(
    Atom.withLabel(`${input.label}:directory`),
  );
  const agentUnavailableAtom = Atom.family((id: EnvironmentId) =>
    Atom.make((get) => get(stateAtom).unavailable.has(id)),
  );
  const agentScopeAtom = Atom.family((id: EnvironmentId) =>
    Atom.make((get): AgentScope | null => get(stateAtom).scopes.get(id) ?? null),
  );

  const scopeFor = (registry: AtomRegistry.AtomRegistry, target: TokenScope): AgentScope | null => {
    const scopes = registry.get(stateAtom).scopes;
    if ("agentIds" in target)
      return target.agentIds.length === 1 ? (scopes.get(target.agentIds[0]!) ?? null) : null;
    for (const scope of scopes.values()) {
      if (scope.sessions.has(target.sessionId)) return scope;
    }
    return null;
  };

  const suspendAgent = (registry: AtomRegistry.AtomRegistry, scope: AgentScope) =>
    registry.get(stateAtom).suspend(scope);

  const agentEntryAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): AgentEntry | null => {
      const directory = get(agentDirectoryAtom);
      if (!AsyncResult.isSuccess(directory)) return null;
      return directory.value.find((entry) => entry.environmentId === environmentId) ?? null;
    }).pipe(Atom.withLabel(`${input.label}:entry:${environmentId}`)),
  );

  /** The agents as an environment list: ready once the list has been read. */
  const agentListAtom = Atom.make((get): EnvironmentListState => {
    const directory = get(agentDirectoryAtom);
    const ids = AsyncResult.isSuccess(directory)
      ? directory.value.map((entry) => entry.environmentId)
      : [];
    const previous = Option.getOrNull(get.self<EnvironmentListState>());
    const isReady = AsyncResult.isSuccess(directory);
    if (
      previous !== null &&
      previous.isReady === isReady &&
      previous.entries.size === ids.length &&
      ids.every((id) => previous.entries.has(id))
    ) {
      return previous;
    }
    return { isReady, entries: new Map(ids.map((id) => [id, { enabled: true }])) };
  }).pipe(Atom.withLabel(`${input.label}:list`));

  const agentEnvironmentIdsAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
    const entries = get(agentListAtom).entries;
    const previous = Option.getOrNull(get.self<ReadonlySet<EnvironmentId>>());
    return previous !== null &&
      previous.size === entries.size &&
      [...entries.keys()].every((id) => previous.has(id))
      ? previous
      : new Set(entries.keys());
  }).pipe(Atom.withLabel(`${input.label}:ids`));

  /** Whether the environment is a listed agent; false for null and until the list has been read. */
  const isAgentAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make(
      (get) => environmentId !== null && get(agentListAtom).entries.has(environmentId),
    ).pipe(Atom.withLabel(`${input.label}:is-agent:${environmentId}`)),
  );

  const sandboxChangesAtom = Atom.make((get) => {
    let changes = 0;
    get.addFinalizer(input.sandbox.subscribe(() => get.setSelf((changes += 1))));
    return changes;
  }).pipe(Atom.withLabel(`${input.label}:sandbox-changes`));

  const sandboxWatchAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): void => {
      get.addFinalizer(input.sandbox.watchStatus(environmentId));
    }).pipe(Atom.withLabel(`${input.label}:sandbox-watch:${environmentId}`)),
  );

  const sandboxStatusAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make((get): AgentSandboxStatus | null => {
      if (environmentId === null || !get(agentListAtom).entries.has(environmentId)) return null;
      get(sandboxChangesAtom);
      return input.sandbox.status(environmentId);
    }).pipe(Atom.withLabel(`${input.label}:sandbox-status:${environmentId}`)),
  );

  /**
   * A listed agent's sandbox status for a view that shows it, which keeps every state fresh while
   * it is mounted; null for anything else.
   */
  const agentSandboxStatusAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make((get): AgentSandboxStatus | null => {
      if (environmentId !== null && get(isAgentAtom(environmentId)))
        get(sandboxWatchAtom(environmentId));
      return get(sandboxStatusAtom(environmentId));
    }).pipe(Atom.withLabel(`${input.label}:shown-sandbox-status:${environmentId}`)),
  );

  /** The T3 phase of a listed agent: it reads the status without keeping it fresh. */
  const agentConnectionPhaseAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): EnvironmentConnectionPhase | undefined => {
      const status = get(sandboxStatusAtom(environmentId));
      return status === null ? undefined : agentConnectionPhase(status);
    }).pipe(Atom.withLabel(`${input.label}:connection:${environmentId}`)),
  );

  const refreshAgentDirectory = (registry: AtomRegistry.AtomRegistry): void => {
    registry.get(stateAtom).refresh();
  };

  return {
    agentDirectoryAtom,
    agentScopeAtom,
    scopeFor,
    subscribeServerEvents,
    suspendAgent,
    agentUnavailableAtom,
    agentEntryAtom,
    agentListAtom,
    agentEnvironmentIdsAtom,
    isAgentAtom,
    agentSandboxStatusAtom,
    agentConnectionPhaseAtom,
    refreshAgentDirectory,
  };
}

export type AgentDirectory<E = unknown> = ReturnType<typeof createAgentDirectory<E>>;
