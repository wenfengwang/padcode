import { useAtomValue } from "@effect/atom-react";
import { createPaddockAgentFileAtoms } from "@t3tools/client-runtime/state/paddock-agent-files";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import { execInAgent, isPadcodeApiError } from "../padcodeApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentEnvironmentsAtom } from "./agents";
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

export const optimisticAgentFile = files.optimisticAgentFile;
export const listAgentEntries = files.listAgentEntries;
export const browseAgentFolders = files.browseAgentFolders;
export const listAgentRepositories = files.listAgentRepositories;
export const agentFileMetadata = files.agentFileMetadata;
export const readAgentFile = files.readAgentFile;
export const readAgentFileQuery = files.readAgentFileQuery;
export const searchAgentEntries = files.searchAgentEntries;
export const searchAgentContents = files.searchAgentContents;
export const writeAgentFile = files.writeAgentFile;

const NO_REVISION_ATOM = Atom.make<string | null>(null);

export function useAgentFilesRevision(environmentId: EnvironmentId, cwd: string): string | null {
  return useAtomValue(cwd === "" ? NO_REVISION_ATOM : files.filesRevisionAtom(environmentId, cwd));
}

export interface AgentFilesAccess {
  readonly canReadFiles: boolean;
  readonly canWriteFiles: boolean;
  readonly isPending: boolean;
  readonly error: string | null;
}

export const agentFilesAccessAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get): AgentFilesAccess => {
    const agents = get(agentEnvironmentsAtom);
    const denied = (error: string | null, isPending = false): AgentFilesAccess => ({
      canReadFiles: false,
      canWriteFiles: false,
      isPending,
      error,
    });
    if (environmentId === null) return denied(null);
    if (agents._tag === "Initial") return denied(null, true);
    if (agents._tag === "Failure") return denied(m(msg("The agents could not be loaded.")));
    if (!agents.value.some((entry) => entry.environmentId === environmentId))
      return denied(m(msg("This agent is not available.")));
    return { canReadFiles: true, canWriteFiles: true, isPending: false, error: null };
  }),
);

export function useAgentFilesAccess(environmentId: EnvironmentId | null): AgentFilesAccess {
  return useAtomValue(agentFilesAccessAtom(environmentId));
}

export function readAgentFilesAccess(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(agentFilesAccessAtom(environmentId)).canWriteFiles;
}
