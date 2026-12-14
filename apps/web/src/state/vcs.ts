import type { GitExec } from "@t3tools/client-runtime/paddock-git";
import {
  createSessionBranchSync,
  sessionMetadataPatch,
} from "@t3tools/client-runtime/paddock-sessions";
import { createPaddockVcsAtoms } from "@t3tools/client-runtime/state/paddock-vcs";
import { createVcsEnvironmentAtoms } from "@t3tools/client-runtime/state/vcs";
import type { EnvironmentId } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { getDocumentActivity, subscribeDocumentReturn } from "../lib/documentActivity";
import { execInAgent } from "../padcodeApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { gitHubStatusAtom } from "./github";
import { commitIdentity, readPaddockClient } from "./paddockClient";
import { agentSessionsAtom } from "./paddockSessions";
import { sandboxActivity } from "./sandboxActivity";

export {
  chatGitStatusAtom,
  type GitError,
  gitEffect,
  NO_CHAT_GIT_STATUS_ATOM,
  toGitError,
} from "@t3tools/client-runtime/state/paddock-vcs";

export function agentGitExec(environmentId: EnvironmentId): GitExec {
  return (request) =>
    execInAgent(environmentId, request).catch((cause: unknown) => {
      sandboxActivity.reportFailure(environmentId, cause);
      throw cause;
    });
}

const syncSessionBranches = createSessionBranchSync({
  sessions: (environmentId) => appAtomRegistry.get(agentSessionsAtom(environmentId)),
  update: (sessionId, metadata) => readPaddockClient().session(sessionId).update({ metadata }),
});

const vcs = createPaddockVcsAtoms({
  exec: agentGitExec,
  sandbox: sandboxActivity,
  linkPullRequest: async (threadId, url) => {
    await readPaddockClient()
      .session(threadId)
      .update({ metadata: sessionMetadataPatch.linkPullRequest(url) });
  },
  onBranch: syncSessionBranches,
  gitHubStatusAtom,
  isActive: () => getDocumentActivity().visible,
  subscribeWake: subscribeDocumentReturn,
  commitIdentity,
  worktrees: createVcsEnvironmentAtoms(connectionAtomRuntime),
});

export const checkoutRevisionAtom = vcs.checkoutRevisionAtom;
export const vcsEnvironment = vcs.vcsEnvironment;
export const vcsActionManager = vcs.vcsActionManager;
export const vcsStatusRevalidation = vcs.vcsStatusRevalidation;
export const vcsBranchRevalidation = vcs.vcsBranchRevalidation;
