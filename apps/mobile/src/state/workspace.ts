import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { agentDirectoryAtom } from "./agents";
import {
  agentSessionListFailureText,
  agentSessionListsAnsweredAtom,
  agentSessionsListedAtom,
  failedAgentSessionListsAtom,
} from "./paddockSessions";
import {
  projectWorkspaceConnectionState,
  projectWorkspaceState,
  type WorkspaceConnectionState,
  type WorkspaceEnvironment,
} from "./workspaceModel";

const environmentsAtom = Atom.make((get): ReadonlyArray<WorkspaceEnvironment> => {
  const agents = get(agentDirectoryAtom);
  if (!AsyncResult.isSuccess(agents)) return [];
  return agents.value.map(({ environmentId, machineLabel }) => ({
    environmentId,
    environmentLabel: machineLabel,
    displayUrl: "",
    isRelayManaged: false,
    isEnabled: true,
    connectionState: "connected",
    connectionError: null,
    connectionErrorTraceId: null,
  }));
}).pipe(Atom.withLabel("mobile:workspace-environments"));

const isReadyAtom = Atom.make((get) => !AsyncResult.isInitial(get(agentDirectoryAtom))).pipe(
  Atom.withLabel("mobile:workspace-ready"),
);

const agentsErrorAtom = Atom.make((get): string | null => {
  const agents = get(agentDirectoryAtom);
  return AsyncResult.isFailure(agents) ? String(Cause.squash(agents.cause)) : null;
}).pipe(Atom.withLabel("mobile:workspace-agents-error"));

export const sessionListFailureAtom = Atom.make((get): string | null => {
  const [failure] = get(failedAgentSessionListsAtom);
  return failure === undefined ? null : agentSessionListFailureText(failure);
}).pipe(Atom.withLabel("mobile:workspace-session-list-failure"));

const loadErrorAtom = Atom.make(
  (get): string | null => get(agentsErrorAtom) ?? get(sessionListFailureAtom),
).pipe(Atom.withLabel("mobile:workspace-load-error"));

const sessionsUnreachableAtom = Atom.make(
  (get) =>
    get(agentSessionListsAnsweredAtom) &&
    !get(agentSessionsListedAtom) &&
    get(sessionListFailureAtom) !== null,
).pipe(Atom.withLabel("mobile:workspace-sessions-unreachable"));

function withLoadError<S extends WorkspaceConnectionState>(
  state: S,
  error: string | null,
  unreachable: boolean,
): S {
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
  const sessionsLoaded = get(agentSessionListsAnsweredAtom);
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
  return withLoadError(state, loadError, get(sessionsUnreachableAtom));
}).pipe(Atom.withLabel("mobile:workspace-state"));

export function useWorkspaceState() {
  return {
    environments: useWorkspaceEnvironments(),
    state: useAtomValue(workspaceStateAtom),
  };
}
