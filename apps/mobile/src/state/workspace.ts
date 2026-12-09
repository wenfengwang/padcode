import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { agentEnvironmentsAtom } from "./agents";
import { agentSessionsLoadedAtom } from "./paddockSessions";
import {
  projectWorkspaceConnectionState,
  projectWorkspaceState,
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

const stateAtom = Atom.make((get) => {
  const state = projectWorkspaceConnectionState({
    isReady: get(isReadyAtom),
    networkStatus: get(environmentCatalog.networkStatusValueAtom),
    environments: get(environmentsAtom),
  });
  const agentsError = get(agentsErrorAtom);
  return agentsError === null ? state : { ...state, connectionError: agentsError };
}).pipe(Atom.withLabel("mobile:workspace-connection-state"));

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
  return projectWorkspaceState({
    isReady: get(isReadyAtom),
    networkStatus: get(environmentCatalog.networkStatusValueAtom),
    environments: get(environmentsAtom),
    shellSummary: {
      hasSnapshot: sessionsLoaded,
      hasSynchronizingShell: !sessionsLoaded,
      firstError: get(agentsErrorAtom),
    },
    hasSyncingConnectedEnvironment: !sessionsLoaded,
  });
}).pipe(Atom.withLabel("mobile:workspace-state"));

export function useWorkspaceState() {
  return {
    environments: useWorkspaceEnvironments(),
    state: useAtomValue(workspaceStateAtom),
  };
}
