import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { agentEnvironmentsAtom } from "./agents";
import {
  agentSessionsFirstErrorAtom,
  agentSessionsListedAtom,
  agentSessionsLoadedAtom,
} from "./paddockSessions";
import {
  projectWorkspaceConnectionState,
  projectWorkspaceState,
  type WorkspaceConnectionState,
  type WorkspaceEnvironment,
} from "./workspaceModel";

const environmentsAtom = Atom.make((get): ReadonlyArray<WorkspaceEnvironment> => {
  const agents = get(agentEnvironmentsAtom);
  if (!AsyncResult.isSuccess(agents)) return [];
  return agents.value.map(({ environmentId, label }) => ({
    environmentId,
    environmentLabel: label,
    displayUrl: "",
    isRelayManaged: false,
    isEnabled: true,
    connectionState: "connected",
    connectionError: null,
    connectionErrorTraceId: null,
  }));
}).pipe(Atom.withLabel("mobile:workspace-environments"));

const isReadyAtom = Atom.make((get) => !AsyncResult.isInitial(get(agentEnvironmentsAtom))).pipe(
  Atom.withLabel("mobile:workspace-ready"),
);

const agentsErrorAtom = Atom.make((get): string | null => {
  const agents = get(agentEnvironmentsAtom);
  return AsyncResult.isFailure(agents) ? String(Cause.squash(agents.cause)) : null;
}).pipe(Atom.withLabel("mobile:workspace-agents-error"));

const loadErrorAtom = Atom.make(
  (get): string | null => get(agentsErrorAtom) ?? get(agentSessionsFirstErrorAtom),
).pipe(Atom.withLabel("mobile:workspace-load-error"));

/** Every agent's session list failed: the agents count as unreachable. */
const sessionsUnreachableAtom = Atom.make(
  (get) =>
    get(agentSessionsLoadedAtom) &&
    !get(agentSessionsListedAtom) &&
    get(agentSessionsFirstErrorAtom) !== null,
).pipe(Atom.withLabel("mobile:workspace-sessions-unreachable"));

function withLoadError(
  state: WorkspaceConnectionState,
  error: string | null,
  unreachable: boolean,
): WorkspaceConnectionState {
  if (error === null) return state;
  return unreachable
    ? { ...state, connectionError: error, connectionState: "error" }
    : { ...state, connectionError: error };
}

const stateAtom = Atom.make((get) =>
  withLoadError(
    projectWorkspaceConnectionState({
      isReady: get(isReadyAtom),
      networkStatus: get(environmentCatalog.networkStatusValueAtom),
      environments: get(environmentsAtom),
    }),
    get(loadErrorAtom),
    get(sessionsUnreachableAtom),
  ),
).pipe(Atom.withLabel("mobile:workspace-connection-state"));

/** The user's agents as the workspace's environments: each is reachable through Paddock. */
export const workspaceConnections = { environmentsAtom, stateAtom, isReadyAtom };

export function useWorkspaceEnvironments() {
  return useAtomValue(environmentsAtom);
}

export function useWorkspaceConnectionState() {
  return useAtomValue(stateAtom);
}

export function useConnectionsReady() {
  return useAtomValue(isReadyAtom);
}

export const workspaceStateAtom = Atom.make((get) => {
  const sessionsLoaded = get(agentSessionsLoadedAtom);
  const loadError = get(loadErrorAtom);
  const state = projectWorkspaceState({
    isReady: get(isReadyAtom),
    networkStatus: get(environmentCatalog.networkStatusValueAtom),
    environments: get(environmentsAtom),
    shellSummary: {
      hasSnapshot: sessionsLoaded && get(agentSessionsListedAtom),
      hasSynchronizingShell: !sessionsLoaded,
      firstError: loadError,
    },
    hasSyncingConnectedEnvironment: !sessionsLoaded,
  });
  return { ...state, ...withLoadError(state, loadError, get(sessionsUnreachableAtom)) };
}).pipe(Atom.withLabel("mobile:workspace-state"));

export function useWorkspaceState() {
  return {
    environments: useWorkspaceEnvironments(),
    state: useAtomValue(workspaceStateAtom),
  };
}
