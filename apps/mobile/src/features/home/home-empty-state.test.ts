import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { WorkspaceEnvironment, WorkspaceState } from "../../state/workspaceModel";
import { deriveHomeEmptyState } from "./home-empty-state";

function connectingEnvironment(
  connectionState: "connecting" | "reconnecting",
  connectionError: string | null,
): WorkspaceEnvironment {
  return {
    environmentId: EnvironmentId.make("environment-1"),
    environmentLabel: "corex",
    displayUrl: "",
    isRelayManaged: false,
    isEnabled: true,
    connectionState,
    connectionError,
    connectionErrorTraceId: null,
  };
}

function workspaceState(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return {
    isLoadingConnections: false,
    hasConnections: true,
    hasLoadedShellSnapshot: true,
    hasPendingShellSnapshot: false,
    hasSyncingConnectedEnvironment: false,
    hasReadyEnvironment: true,
    hasConnectingEnvironment: false,
    connectingEnvironments: [],
    connectionState: "connected",
    connectionError: null,
    shellSnapshotError: null,
    networkStatus: "online",
    ...overrides,
  };
}

const RETAINED_FAILURE = "Environment did not respond before the connection timeout.";
const reconnecting = connectingEnvironment("reconnecting", RETAINED_FAILURE);

describe("home empty state", () => {
  it.each([
    [
      "waits while a saved environment retries after a retained failure",
      workspaceState({
        hasLoadedShellSnapshot: false,
        hasPendingShellSnapshot: true,
        hasReadyEnvironment: false,
        hasConnectingEnvironment: true,
        connectingEnvironments: [reconnecting],
        connectionState: "reconnecting",
        connectionError: RETAINED_FAILURE,
      }),
      1,
      { title: "Connecting to your machines", loading: true, showsAction: false },
    ],
    [
      "waits for a connected environment's first shell snapshot",
      workspaceState({
        hasLoadedShellSnapshot: false,
        hasPendingShellSnapshot: true,
        hasSyncingConnectedEnvironment: true,
      }),
      0,
      { title: "Loading threads", loading: true, showsAction: false },
    ],
    [
      "waits while another environment is still connecting after one loaded empty",
      workspaceState({
        hasPendingShellSnapshot: true,
        hasConnectingEnvironment: true,
        connectingEnvironments: [reconnecting],
        connectionError: RETAINED_FAILURE,
      }),
      0,
      { title: "Loading threads", loading: true, showsAction: false },
    ],
    [
      "reports no threads once every environment has resolved",
      workspaceState(),
      1,
      { title: "No threads yet", loading: false, showsAction: false },
    ],
    [
      "does not wait on retries while the device is offline",
      workspaceState({
        hasPendingShellSnapshot: true,
        hasReadyEnvironment: false,
        hasConnectingEnvironment: true,
        connectingEnvironments: [reconnecting],
        connectionState: "offline",
        networkStatus: "offline",
      }),
      1,
      { title: "No threads yet", loading: false, showsAction: false },
    ],
    [
      "offers sign-in when no connection is saved",
      workspaceState({
        hasConnections: false,
        hasLoadedShellSnapshot: false,
        hasReadyEnvironment: false,
        connectionState: "available",
      }),
      0,
      {
        title: "Not signed in",
        loading: false,
        showsAction: true,
        actionLabel: "Sign in with Paddock",
      },
    ],
  ] as const)("%s", (_name, state, projectCount, expected) => {
    expect(deriveHomeEmptyState(state, projectCount, false)).toMatchObject(expected);
  });
});

describe("deriveHomeEmptyState signed in", () => {
  it("offers to manage agents, not sign-in, to a signed-in user with no agent", () => {
    const { title, loading, showsAction, actionLabel } = deriveHomeEmptyState(
      workspaceState({
        hasConnections: false,
        hasLoadedShellSnapshot: false,
        hasReadyEnvironment: false,
        connectionState: "available",
      }),
      0,
      true,
    );
    expect({ title, loading, showsAction, actionLabel }).toEqual({
      showsAction: true,
      title: "No agents yet",
      loading: false,
      actionLabel: "Manage agents",
    });
  });

  it("does not call a failed directory read an empty list", () => {
    const state = deriveHomeEmptyState(
      workspaceState({ hasConnections: false, connectionError: "offline" }),
      0,
      true,
    );
    expect(state).toMatchObject({
      title: "Could not load agents",
      detail: "offline",
      actionLabel: "Manage agents",
    });
  });

  it("still shows loading while the agents load", () => {
    const { title, loading } = deriveHomeEmptyState(
      workspaceState({ isLoadingConnections: true, hasConnections: false }),
      0,
      true,
    );
    expect({ title, loading }).toEqual({ title: "Loading machines", loading: true });
  });
});
