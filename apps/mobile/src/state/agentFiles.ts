import { useAtomValue } from "@effect/atom-react";
import type { AgentAccess } from "@t3tools/client-runtime/agents/access";
import { createPaddockAgentFileAtoms } from "@t3tools/client-runtime/state/paddock-agent-files";
import { execInAwakeSandbox } from "@t3tools/client-runtime/state/paddock-sandbox";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { m } from "../i18n/messages";
import { execInAgent, isPadcodeApiError } from "../padcodeApi";
import { agentAccessAtom, agentScopeAtom } from "./agents";
import { appAtomRegistry } from "./atom-registry";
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
              "ripgrep is not installed in this server's sandbox. Upgrade the server to install it.",
            ),
          ),
          { cause },
        );
      throw cause;
    }),
  sandboxActivity,
  agentScopeAtom,
);

export const listAgentEntries = files.listAgentEntries;
export const browseAgentFolders = files.browseAgentFolders;
export const listAgentRepositories = files.listAgentRepositories;
export const readAgentFile = files.readAgentFile;
export const readAgentFileQuery = files.readAgentFileQuery;
export const searchAgentEntries = files.searchAgentEntries;
export const writeAgentFile = files.writeAgentFile;
export const agentFileMetadata = files.agentFileMetadata;
export const lookupAgentFileLink = files.lookupAgentFileLink.bind(null, appAtomRegistry);
export const readAgentFileMetadata = files.readAgentFileMetadata;

export const agentFilesRevisionAtom = files.filesRevisionAtom;

export function useAgentAccess(environmentId: EnvironmentId | null): AgentAccess {
  return useAtomValue(agentAccessAtom(environmentId));
}

export function readAgentAccess(environmentId: EnvironmentId): AgentAccess {
  return appAtomRegistry.get(agentAccessAtom(environmentId));
}
