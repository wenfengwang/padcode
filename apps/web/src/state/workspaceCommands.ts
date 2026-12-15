import { createAgentWorkspaceCommands } from "@t3tools/client-runtime/paddock-workspace-commands";

import { agentProjectCommands } from "./projects";
import { sandboxActivity } from "./sandboxActivity";
import { agentGitExec } from "./vcs";

export const agentWorkspaceCommands = createAgentWorkspaceCommands({
  exec: agentGitExec,
  addFolder: agentProjectCommands.addFolder,
  userAction: (environmentId) => sandboxActivity.userAction(environmentId),
});
