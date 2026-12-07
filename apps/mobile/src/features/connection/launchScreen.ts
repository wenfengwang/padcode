import type { WorkspaceConnectionState } from "../../state/workspaceModel";

export type LaunchScreen = "loading" | "signIn" | "workspace";

const SIGN_IN_ROUTES: ReadonlySet<string> = new Set(["Home", "ConnectionsNew"]);

export function launchScreen(
  state: Pick<WorkspaceConnectionState, "isLoadingConnections" | "hasConnections">,
): LaunchScreen {
  if (state.hasConnections) return "workspace";
  return state.isLoadingConnections ? "loading" : "signIn";
}

export function showsSignInWelcome(
  screen: LaunchScreen,
  routeNames: ReadonlyArray<string>,
): boolean {
  return screen === "signIn" && routeNames.every((name) => SIGN_IN_ROUTES.has(name));
}
