import { useAtomValue } from "@effect/atom-react";
import type { AgentAccess } from "@t3tools/client-runtime/agents/access";
import { createPaddockAgentFileAtoms } from "@t3tools/client-runtime/state/paddock-agent-files";
import { execInAwakeSandbox } from "@t3tools/client-runtime/state/paddock-sandbox";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import { execInAgent, isPadcodeApiError } from "../padcodeApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentAccessAtom, agentScopeAtom } from "./agents";
import { readPaddockClient } from "./paddockClient";
import { sandboxActivity } from "./sandboxActivity";

const files = createPaddockAgentFileAtoms(
  readPaddockClient,
  (environmentId, request, signal) =>
    execInAwakeSandbox(sandboxActivity, environmentId, () =>
      execInAgent(environmentId, request, signal),
    ).catch((cause: unknown) => {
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
  agentScopeAtom,
);

export const optimisticAgentFile = files.optimisticAgentFile;
export const listAgentEntries = files.listAgentEntries;
export const browseAgentFolders = files.browseAgentFolders;
export const listAgentRepositories = files.listAgentRepositories;
export const agentFileMetadata = files.agentFileMetadata;
export const readAgentFileMetadata = files.readAgentFileMetadata;
export const lookupAgentFileLink = files.lookupAgentFileLink.bind(null, appAtomRegistry);
export const readAgentFile = files.readAgentFile;
export const readAgentFileQuery = files.readAgentFileQuery;
export const searchAgentEntries = files.searchAgentEntries;
export const searchAgentContents = files.searchAgentContents;
export const writeAgentFile = files.writeAgentFile;

const NO_REVISION_ATOM = Atom.make<string | null>(null);

export function useAgentFilesRevision(
  environmentId: EnvironmentId,
  cwd: string,
  path?: string,
): string | null {
  return useAtomValue(
    cwd === "" ? NO_REVISION_ATOM : files.filesRevisionAtom(environmentId, cwd, path),
  );
}

export function useAgentFilesAccess(environmentId: EnvironmentId | null): AgentAccess {
  return useAtomValue(agentAccessAtom(environmentId));
}

export function readAgentFilesAccess(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(agentAccessAtom(environmentId)).canWriteFiles;
}
