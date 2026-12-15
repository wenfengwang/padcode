import { createAgentAccess } from "@t3tools/client-runtime/agents/access";
import { createAgentCapabilities } from "@t3tools/client-runtime/agents/capabilities";
import { createAgentDirectory } from "@t3tools/client-runtime/agents/directory";
import Constants from "expo-constants";
import { Atom } from "effect/reactivity";

import { m } from "../i18n/messages";
import { fetchAgents, fetchPaddockToken, toPadcodeApiError } from "../padcodeApi";
import { appAtomRegistry } from "./atom-registry";
import { padcodeAuthAtom, padcodeUserIdAtom } from "./padcodeAuthState";
import { sandboxActivity } from "./sandboxActivity";

const signedInUserAtom = Atom.make((get): string | null | undefined =>
  get(padcodeAuthAtom).status === "loading" ? undefined : get(padcodeUserIdAtom),
).pipe(Atom.withLabel("mobile-agent-directory-user"));

export const {
  agentDirectoryAtom,
  agentEntryAtom,
  agentListAtom,
  agentEnvironmentIdsAtom,
  isAgentAtom,
  agentConnectionPhaseAtom,
  refreshAgentDirectory,
} = createAgentDirectory({
  fetchAgents,
  toError: toPadcodeApiError,
  sandbox: sandboxActivity,
  userIdAtom: signedInUserAtom,
  label: "mobile-agent-directory",
});

const agentDirectory = {
  agentDirectoryAtom,
  agentListAtom,
  agentEntryAtom,
  refreshAgentDirectory,
};

const agentAccess = createAgentAccess({
  directory: agentDirectory,
  label: "mobile-agent-access",
  resolve: m,
});
export const {
  agentAccessAtom,
  agentSessionStateAtom,
  recordToken: recordAgentToken,
} = agentAccess;

/** The app's version, which every agent's T3-shaped config carries: Padcode serves the agents. */
export const appVersion = Constants.expoConfig?.version ?? "0.0.0";

export const { agentCapabilitiesAtom, agentServerConfigAtom } = createAgentCapabilities({
  directory: agentDirectory,
  version: appVersion,
  label: "mobile-agent-capabilities",
});

export const fetchAgentToken = agentAccess.tokenCallback({
  registry: appAtomRegistry,
  fetchToken: fetchPaddockToken,
  isNotFound: (cause) => toPadcodeApiError(cause).status === 404,
});

export function refreshAgents(): void {
  refreshAgentDirectory(appAtomRegistry);
}
