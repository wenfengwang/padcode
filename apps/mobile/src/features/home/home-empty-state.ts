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
  signedIn: boolean,
  resolve: MessageResolver = m,
): HomeEmptyState {
  const emptyState = deriveEmptyState(catalogState, signedIn, resolve);
  return {
    ...emptyState,
    showsAction:
      !emptyState.loading && (!catalogState.hasConnections || catalogState.hasReadyEnvironment),
    actionLabel: catalogState.hasConnections
      ? resolve(msg("New session"))
      : signedIn
        ? catalogState.connectionError === null
          ? resolve(msg("New server"))
          : resolve(msg("Manage servers"))
        : resolve(msg("Sign in with Paddock")),
  };
}

function deriveEmptyState(
  catalogState: WorkspaceState,
  signedIn: boolean,
  resolve: MessageResolver,
): Omit<HomeEmptyState, "actionLabel" | "showsAction"> {
  if (catalogState.isLoadingConnections) {
    return {
      title: resolve(msg("Loading servers")),
      detail: resolve(msg("Checking this device for your sign-in.")),
      loading: true,
    };
  }

  if (!catalogState.hasConnections && signedIn) {
    return {
      title:
        catalogState.connectionError !== null
          ? resolve(msg("Could not load servers"))
          : resolve(msg("No servers yet")),
      detail:
        catalogState.connectionError ??
        resolve(msg("Create a server to start your first session.")),
      loading: false,
    };
  }

  if (!catalogState.hasConnections) {
    return {
      title: resolve(msg("Not signed in")),
      detail: resolve(msg("Sign in with Paddock to see your servers and sessions.")),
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
          : resolve(msg("Servers unavailable")),
      detail:
        catalogState.connectionError ??
        resolve(msg("Can't reach your servers. Check your connection, then retry.")),
      loading: false,
    };
  }

  if (isWorkspaceCatalogPending(catalogState)) {
    return {
      title: catalogState.hasReadyEnvironment
        ? resolve(msg("Loading sessions"))
        : resolve(msg("Connecting to your servers")),
      detail: resolve(msg("Loading sessions from your servers.")),
      loading: true,
    };
  }

  return {
    title: resolve(msg("No sessions yet")),
    detail: resolve(msg("Start a session in the default folder or choose a working directory.")),
    loading: false,
  };
}
