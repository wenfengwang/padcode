import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import { isWorkspaceCatalogPending, type WorkspaceState } from "../../state/workspaceModel";

export interface HomeEmptyState {
  readonly title: string;
  readonly detail: string;
  readonly loading: boolean;
  readonly showsAction: boolean;
  readonly actionLabel: string;
}

export function deriveHomeEmptyState(
  catalogState: WorkspaceState,
  projectCount: number,
  signedIn: boolean,
  resolve: MessageResolver = m,
): HomeEmptyState {
  const emptyState = deriveEmptyState(catalogState, projectCount, signedIn, resolve);
  return {
    ...emptyState,
    showsAction: !emptyState.loading && !catalogState.hasConnections,
    actionLabel: signedIn ? resolve(msg("Manage agents")) : resolve(msg("Sign in with Paddock")),
  };
}

function deriveEmptyState(
  catalogState: WorkspaceState,
  projectCount: number,
  signedIn: boolean,
  resolve: MessageResolver,
): Omit<HomeEmptyState, "actionLabel" | "showsAction"> {
  if (catalogState.isLoadingConnections) {
    return {
      title: resolve(msg("Loading machines")),
      detail: resolve(msg("Checking this device for your sign-in.")),
      loading: true,
    };
  }

  if (!catalogState.hasConnections && signedIn) {
    return {
      title:
        catalogState.connectionError !== null
          ? resolve(msg("Could not load agents"))
          : resolve(msg("No agents yet")),
      detail:
        catalogState.connectionError ??
        resolve(msg("Add an agent to start threads in its own sandbox.")),
      loading: false,
    };
  }

  if (!catalogState.hasConnections) {
    return {
      title: resolve(msg("Not signed in")),
      detail: resolve(msg("Sign in with Paddock to load your machines, workspaces and threads.")),
      loading: false,
    };
  }

  if (
    (catalogState.connectionState === "available" ||
      catalogState.connectionState === "offline" ||
      catalogState.connectionState === "error" ||
      catalogState.connectionState === "unsupported") &&
    !catalogState.hasLoadedShellSnapshot
  ) {
    return {
      title:
        catalogState.connectionState === "unsupported"
          ? resolve(msg("Client not supported"))
          : resolve(msg("Machines unavailable")),
      detail:
        catalogState.connectionError ??
        resolve(msg("Can't reach your machines. Check your connection, then retry.")),
      loading: false,
    };
  }

  if (isWorkspaceCatalogPending(catalogState)) {
    return {
      title: catalogState.hasReadyEnvironment
        ? resolve(msg("Loading threads"))
        : resolve(msg("Connecting to your machines")),
      detail: resolve(msg("Loading workspaces and threads from your machines.")),
      loading: true,
    };
  }

  if (projectCount === 0 && catalogState.hasLoadedShellSnapshot) {
    return {
      title: resolve(msg("No workspaces found")),
      detail: resolve(msg("Your machines did not report any workspaces.")),
      loading: false,
    };
  }

  return {
    title: resolve(msg("No threads yet")),
    detail: resolve(
      msg("Create a task to start a new coding runtime in one of your connected workspaces."),
    ),
    loading: false,
  };
}
