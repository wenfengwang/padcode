import type { GitExec } from "@t3tools/client-runtime/paddock-git";
import { execInAwakeSandbox } from "@t3tools/client-runtime/state/paddock-sandbox";
import { createPaddockVcsAtoms } from "@t3tools/client-runtime/state/paddock-vcs";
import type { EnvironmentId } from "@t3tools/contracts";

import { isAppActive, subscribeAppActive } from "../lib/appState";
import { execInAgent, pushInAgent } from "../padcodeApi";
import { gitHubStatusAtom } from "./github";
import { commitIdentity, readPaddockClient } from "./paddockClient";
import { sandboxActivity } from "./sandboxActivity";

export { gitEffect } from "@t3tools/client-runtime/state/paddock-vcs";

export function agentGitExec(environmentId: EnvironmentId): GitExec {
  return (request) =>
    execInAwakeSandbox(sandboxActivity, environmentId, () => execInAgent(environmentId, request));
}

const vcs = createPaddockVcsAtoms({
  exec: agentGitExec,
  pushInAgent,
  sandbox: sandboxActivity,
  paddockClient: readPaddockClient,
  gitHubStatusAtom,
  isActive: isAppActive,
  subscribeWake: subscribeAppActive,
  commitIdentity,
});

export const checkoutRevisionAtom = vcs.checkoutRevisionAtom;
export const vcsEnvironment = vcs.vcsEnvironment;
export const vcsActionManager = vcs.vcsActionManager;
export const vcsStatusRevalidation = vcs.vcsStatusRevalidation;
