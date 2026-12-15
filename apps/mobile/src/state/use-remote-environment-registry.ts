import * as Dialog from "../components/ui/Dialog";
import { addThreadLinkAppUrl } from "@t3tools/shared/threadLinks";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { Discovery } from "@t3tools/client-runtime/relay";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg, type Msg } from "gt-react-native";
import { Atom } from "effect/reactivity";

import { hasCloudPublicConfig } from "../features/cloud/publicConfig";
import { m } from "../i18n/messages";
import { useConnectionController } from "../features/connection/useConnectionController";
import { useRetryEnvironment } from "../features/connection/useRetryEnvironment";
import { environmentPresentations } from "./presentation";
import { useWorkspaceConnectionState, useWorkspaceEnvironments } from "./workspace";
import type { SavedRemoteConnection } from "../lib/connection";
import { appAtomRegistry } from "./atom-registry";
import type { ConnectedEnvironmentSummary, EnvironmentRuntimeState } from "./remote-runtime-types";
import { environmentSession } from "./session";
import { environmentCatalog } from "../connection/catalog";
import { createRemoteEnvironmentProjectionAtoms } from "./remote-environment-projections";
import { serverEnvironment } from "./server";
import { relayEnvironmentDiscovery } from "./relay";
import { signInToPadcode } from "./padcodeAuth";
import { confirmDeleteAgent, renameAgentTo } from "./agentCommands";

const RELAY_REMOVAL_ACCOUNT_NOTE: Record<Discovery.RelayEnvironmentRegistration, string | Msg> = {
  registered: msg`It stays on your ${{ connect: "T3 Connect" }} account and keeps its host space. Deregister it under ${{ account: "T3 Account" }} → ${{ connect: "T3 Connect" }} to free it.`,
  unregistered: msg`It's no longer on your ${{ connect: "T3 Connect" }} account.`,
  unknown: msg`This doesn't change your ${{ connect: "T3 Connect" }} account. To deregister it there, use ${{ account: "T3 Account" }} → ${{ connect: "T3 Connect" }}.`,
};

const pendingConnectionErrorAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:pending-connection-error"),
);

export function setPendingConnectionError(message: string | null): void {
  appAtomRegistry.set(pendingConnectionErrorAtom, message);
}

export interface SignInOutcome {
  readonly ok: boolean;
  /** Shown beside the sign-in form; null when the failure got its own dialog. */
  readonly error: string | null;
  readonly cancelled?: boolean;
}

const PADDOCK_SIGN_IN_ERRORS = {
  host: msg("The app cannot sign in to this server with Paddock."),
  browser: msg("Could not open the sign-in. Try again."),
  callback: msg("The server sent the app an invalid sign-in response."),
  exchange: msg("The server did not accept the sign-in. Try again."),
} as const;

/** Login with Paddock on the Padcode API; the signed-in shell follows the stored app token. */
export async function signInWithPaddockOutcome(): Promise<SignInOutcome> {
  const signedIn = await signInToPadcode();
  if (signedIn._tag === "Cancelled") return { ok: false, error: null, cancelled: true };
  if (signedIn._tag === "Failed") {
    return { ok: false, error: m(PADDOCK_SIGN_IN_ERRORS[signedIn.reason]) };
  }
  return { ok: true, error: null };
}

const remoteEnvironmentProjections = createRemoteEnvironmentProjectionAtoms({
  presentationAtom: environmentPresentations.presentationAtom,
  preparedConnectionAtom: environmentSession.preparedConnectionValueAtom,
  serverConfigAtom: serverEnvironment.configValueAtom,
  isAgentAtom: environmentPresentations.isAgentAtom,
});

export const environmentConnectedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(remoteEnvironmentProjections.runtimeStateAtom(environmentId))?.connectionState ===
      "connected",
  ).pipe(Atom.withLabel(`mobile:environment-connected:${environmentId}`)),
);

const EMPTY_SAVED_CONNECTION_ATOM = Atom.make<SavedRemoteConnection | null>(null).pipe(
  Atom.withLabel("mobile:saved-connection:empty"),
);

const EMPTY_RUNTIME_STATE_ATOM = Atom.make<EnvironmentRuntimeState | null>(null).pipe(
  Atom.withLabel("mobile:environment-runtime-state:empty"),
);

export const savedConnectionsByIdAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  return Object.fromEntries(
    [...catalog.entries.keys()].flatMap((environmentId) => {
      const connection = get(remoteEnvironmentProjections.savedConnectionAtom(environmentId));
      return connection === null ? [] : [[environmentId, connection]];
    }),
  ) as Record<EnvironmentId, SavedRemoteConnection>;
}).pipe(Atom.withLabel("mobile:saved-connections-by-id"));

/** Links to `/threads/...` and `/new` on any saved server's web app read as app links. */
export function installThreadLinkAppUrls(): () => void {
  return appAtomRegistry.subscribe(
    savedConnectionsByIdAtom,
    (connections) => {
      for (const connection of Object.values(connections)) {
        addThreadLinkAppUrl(connection.httpBaseUrl);
      }
    },
    { immediate: true },
  );
}

/** The web app of the server an environment is reached through, which its shared links open. */
export function environmentAppUrl(environmentId: EnvironmentId): string | null {
  return (
    appAtomRegistry.get(remoteEnvironmentProjections.savedConnectionAtom(environmentId))
      ?.httpBaseUrl ?? null
  );
}

export function useSavedRemoteConnections() {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const savedConnectionsById = useAtomValue(savedConnectionsByIdAtom);

  return {
    isLoadingSavedConnection: !catalog.isReady,
    savedConnectionsById,
  };
}

export function useSavedRemoteConnection(
  environmentId: EnvironmentId | null,
): SavedRemoteConnection | null {
  return useAtomValue(
    environmentId === null
      ? EMPTY_SAVED_CONNECTION_ATOM
      : remoteEnvironmentProjections.savedConnectionAtom(environmentId),
  );
}

export function useRemoteEnvironmentRuntime(
  environmentId: EnvironmentId | null,
): EnvironmentRuntimeState | null {
  return useAtomValue(
    environmentId === null
      ? EMPTY_RUNTIME_STATE_ATOM
      : remoteEnvironmentProjections.runtimeStateAtom(environmentId),
  );
}

export function useRemoteConnectionStatus() {
  const state = useWorkspaceConnectionState();
  const connectedEnvironments: ReadonlyArray<ConnectedEnvironmentSummary> =
    useWorkspaceEnvironments();
  const pendingConnectionError = useAtomValue(pendingConnectionErrorAtom);

  return {
    connectedEnvironments,
    connectionState: state.connectionState,
    connectionError: pendingConnectionError ?? state.connectionError,
  };
}

export function useRemoteConnections() {
  const controller = useConnectionController();
  const navigation = useNavigation();
  const { connectedEnvironments, connectionError, connectionState } = useRemoteConnectionStatus();

  const onSignInWithPaddock = () => signInWithPaddockOutcome();

  const onReconnectEnvironment = useRetryEnvironment();
  const onSetEnvironmentEnabled = (environmentId: EnvironmentId, enabled: boolean) =>
    controller.setEnvironmentEnabled(environmentId, enabled);
  const onUpdateEnvironment = (
    environmentId: EnvironmentId,
    updates: { readonly label: string; readonly displayUrl: string },
  ) =>
    renameAgentTo(
      environmentId,
      connectedEnvironments.find((candidate) => candidate.environmentId === environmentId)
        ?.environmentLabel ?? "",
      updates.label,
    );

  const onRemoveEnvironmentPress = (environmentId: EnvironmentId, onRemoved?: () => void) => {
    const environment = connectedEnvironments.find(
      (candidate) => candidate.environmentId === environmentId,
    );
    if (!environment) {
      return;
    }
    const remove = {
      text: m(msg("Remove")),
      style: "destructive",
      onPress: () => {
        void controller.removeEnvironment(environmentId);
      },
    } as const;
    if (environment.isRelayManaged) {
      const registration = Discovery.relayEnvironmentRegistration(
        appAtomRegistry.get(relayEnvironmentDiscovery.stateValueAtom),
        environmentId,
      );
      const openAccount = {
        text: m(msg`Open ${{ account: "T3 Account" }}`),
        onPress: () => navigation.navigate("SettingsAuth"),
      };
      const cancel = { text: m(msg("Cancel")), style: "cancel" } as const;
      Dialog.alert(
        m(msg("Remove from this device?")),
        `${m(
          msg`Forget ${{ name: environment.environmentLabel }} and its cached threads on this device.`,
        )}\n\n${m(RELAY_REMOVAL_ACCOUNT_NOTE[registration])}`,
        registration === "unregistered" || !hasCloudPublicConfig()
          ? [cancel, remove]
          : [cancel, openAccount, remove],
      );
      return;
    }
    confirmDeleteAgent(environmentId, environment.environmentLabel, onRemoved);
  };

  return {
    connectionState,
    connectionError,
    connectedEnvironments,
    connectedEnvironmentCount: connectedEnvironments.length,
    onSignInWithPaddock,
    onReconnectEnvironment,
    onSetEnvironmentEnabled,
    onUpdateEnvironment,
    onRemoveEnvironmentPress,
  };
}
