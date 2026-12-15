import { useAtomValue } from "@effect/atom-react";
import { createPaddockAgentFileAtoms } from "@t3tools/client-runtime/state/paddock-agent-files";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react-native";

import { m } from "../i18n/messages";
import { execInAgent, isPadcodeApiError } from "../padcodeApi";
import { agentEnvironmentsAtom } from "./agents";
import { appAtomRegistry } from "./atom-registry";
import { readPaddockClient } from "./paddockClient";
import { sandboxActivity } from "./sandboxActivity";

const files = createPaddockAgentFileAtoms(
  readPaddockClient,
  (environmentId, request, signal) =>
    execInAgent(environmentId, request, signal).catch((cause: unknown) => {
      sandboxActivity.reportFailure(environmentId, cause);
      if (isPadcodeApiError(cause) && cause.code === "command_not_found")
        throw new Error(
          m(
            msg(
              "ripgrep is not installed in this agent's sandbox. Upgrade the agent to install it.",
            ),
          ),
          { cause },
        );
      throw cause;
    }),
  sandboxActivity,
);

export const listAgentEntries = files.listAgentEntries;
export const browseAgentFolders = files.browseAgentFolders;
export const listAgentRepositories = files.listAgentRepositories;
export const readAgentFileQuery = files.readAgentFileQuery;
export const searchAgentEntries = files.searchAgentEntries;
export const writeAgentFile = files.writeAgentFile;
export const agentFileMetadata = files.agentFileMetadata;
export const readAgentFileMetadata = files.readAgentFileMetadata;

export const agentFilesRevisionAtom = files.filesRevisionAtom;

export interface AgentAccess {
  readonly canRead: boolean;
  readonly canOperate: boolean;
  readonly isPending: boolean;
  readonly error: string | null;
}

export const agentAccessAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get): AgentAccess => {
    const agents = get(agentEnvironmentsAtom);
    const denied = (error: string | null, isPending = false): AgentAccess => ({
      canRead: false,
      canOperate: false,
      isPending,
      error,
    });
    if (environmentId === null) return denied(null);
    if (agents._tag === "Initial") return denied(null, true);
    if (agents._tag === "Failure") return denied(m(msg("The agents could not be loaded.")));
    if (!agents.value.some((entry) => entry.environmentId === environmentId))
      return denied(m(msg("This agent is not available.")));
    return { canRead: true, canOperate: true, isPending: false, error: null };
  }).pipe(Atom.withLabel(`mobile-agent-access:${environmentId}`)),
);

export function useAgentAccess(environmentId: EnvironmentId | null): AgentAccess {
  return useAtomValue(agentAccessAtom(environmentId));
}

export function readAgentAccess(environmentId: EnvironmentId): AgentAccess {
  return appAtomRegistry.get(agentAccessAtom(environmentId));
}
