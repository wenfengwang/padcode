import { createAgentAccess } from "@t3tools/client-runtime/agents/access";
import { createAgentCapabilities } from "@t3tools/client-runtime/agents/capabilities";
import { createAgentDirectory } from "@t3tools/client-runtime/agents/directory";
import type { EnvironmentId } from "@t3tools/contracts";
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
  agentConnectionPhaseAtom,
  refreshAgentDirectory,
} = createAgentDirectory({
  fetchAgents,
  toError: toPadcodeApiError,
  sandbox: sandboxActivity,
  userIdAtom: signedInUserAtom,
  label: "mobile-agent-directory",
});

export const isAgentEnvironmentAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): boolean | null => {
    const agents = get(agentListAtom);
    return agents.isReady ? agents.entries.has(environmentId) : null;
  }).pipe(Atom.withLabel(`mobile-agent-environment:${environmentId}`)),
);

const agentDirectory = { agentDirectoryAtom, agentListAtom, agentEntryAtom };

export const {
  agentAccessAtom,
  agentSessionStateAtom,
  recordToken: recordAgentToken,
} = createAgentAccess({ directory: agentDirectory, label: "mobile-agent-access", resolve: m });

/** The app's version, which every agent's T3-shaped config carries: Padcode serves the agents. */
export const appVersion = Constants.expoConfig?.version ?? "0.0.0";

export const { agentCapabilitiesAtom, agentServerConfigAtom } = createAgentCapabilities({
  directory: agentDirectory,
  version: appVersion,
  label: "mobile-agent-capabilities",
});

/** The Paddock client's token callback: it records each agent token's grants, and an agent token refused as not found reads the agents again. */
export const fetchAgentToken: typeof fetchPaddockToken = (scope) =>
  fetchPaddockToken(scope).then(
    (token) => {
      recordAgentToken(appAtomRegistry, scope, token);
      return token;
    },
    (cause: unknown) => {
      if ("agentIds" in scope && toPadcodeApiError(cause).status === 404) refreshAgents();
      throw cause;
    },
  );

/** Reads the signed-in user's agents again (an agent added on another device shows up). */
export function refreshAgents(): void {
  refreshAgentDirectory(appAtomRegistry);
}
