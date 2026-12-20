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
      { title: "Connecting to your servers", loading: true, showsAction: false },
    ],
    [
      "waits for a connected environment's first shell snapshot",
      workspaceState({
        hasLoadedShellSnapshot: false,
        hasPendingShellSnapshot: true,
        hasSyncingConnectedEnvironment: true,
      }),
      { title: "Loading sessions", loading: true, showsAction: false },
    ],
    [
      "waits while another environment is still connecting after one loaded empty",
      workspaceState({
        hasPendingShellSnapshot: true,
        hasConnectingEnvironment: true,
        connectingEnvironments: [reconnecting],
        connectionError: RETAINED_FAILURE,
      }),
      { title: "Loading sessions", loading: true, showsAction: false },
    ],
    [
      "reports no threads once every environment has resolved",
      workspaceState(),
      { title: "No sessions yet", loading: false, showsAction: true, actionLabel: "New session" },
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
      { title: "No sessions yet", loading: false, showsAction: false },
    ],
    [
      "offers sign-in when no connection is saved",
      workspaceState({
        hasConnections: false,
        hasLoadedShellSnapshot: false,
        hasReadyEnvironment: false,
        connectionState: "available",
      }),
      {
        title: "Not signed in",
        loading: false,
        showsAction: true,
        actionLabel: "Sign in with Paddock",
      },
    ],
  ] as const)("%s", (_name, state, expected) => {
    expect(deriveHomeEmptyState(state, false)).toMatchObject(expected);
  });
});

describe("deriveHomeEmptyState signed in", () => {
  it("offers to create a server to a signed-in user with none", () => {
    const { title, loading, showsAction, actionLabel } = deriveHomeEmptyState(
      workspaceState({
        hasConnections: false,
        hasLoadedShellSnapshot: false,
        hasReadyEnvironment: false,
        connectionState: "available",
      }),
      true,
    );
    expect({ title, loading, showsAction, actionLabel }).toEqual({
      showsAction: true,
      title: "No servers yet",
      loading: false,
      actionLabel: "New server",
    });
  });

  it("does not call a failed directory read an empty list", () => {
    const state = deriveHomeEmptyState(
      workspaceState({ hasConnections: false, connectionError: "offline" }),
      true,
    );
    expect(state).toMatchObject({
      title: "Could not load servers",
      detail: "offline",
      actionLabel: "Manage servers",
    });
  });

  it("still shows loading while the agents load", () => {
    const { title, loading } = deriveHomeEmptyState(
      workspaceState({ isLoadingConnections: true, hasConnections: false }),
      true,
    );
    expect({ title, loading }).toEqual({ title: "Loading servers", loading: true });
  });
});
