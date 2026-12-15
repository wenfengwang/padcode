import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
  type ThreadLinkedPullRequest,
  type ThreadPullRequestLink,
  type VcsStatusResult,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  linkedThreadPullRequest,
  threadPullRequestMetadataKey,
} from "@t3tools/client-runtime/thread-pull-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-react";
import { useEffect, useRef } from "react";
import { m } from "~/i18n/messages";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { paddockThreadCommands } from "../../state/paddockThreadCommands";
import { readEnvironmentScope } from "../../state/session";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { useLinkedThreadPullRequest } from "../ThreadStatusIndicators";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Replace a closed or merged request with the newer open request on the same branch, moving its panel. */
export function useThreadLinkedPullRequest(input: {
  readonly serverThreadRef: ScopedThreadRef | null;
  readonly environmentId: EnvironmentId | null;
  readonly persisted: ThreadLinkedPullRequest | null;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
  readonly projectId: ProjectId | null;
  readonly projectRepository: string | null;
  readonly threadBranch: string | null;
  readonly gitStatus: Pick<VcsStatusResult, "refName" | "pr"> | null;
}) {
  const { serverThreadRef, persisted, projectId, projectRepository, threadBranch, gitStatus } =
    input;
  const replacePullRequest = useOrchestrationCommand(paddockThreadCommands.replacePullRequest, {
    reportFailure: false,
  });
  const persistedStatus = useLinkedThreadPullRequest(
    input.environmentId,
    persisted,
    true,
    input.pullRequests,
  );
  const detected = gitStatus?.pr;
  const replacement: ThreadLinkedPullRequest | null =
    persisted === null ||
    (persistedStatus?.pr.state !== "merged" && persistedStatus?.pr.state !== "closed") ||
    gitStatus?.refName !== threadBranch ||
    detected?.state !== "open" ||
    detected.headRef !== threadBranch ||
    projectId === null ||
    projectRepository === null ||
    (persisted.projectId === projectId &&
      persisted.repository.toLowerCase() === projectRepository.toLowerCase() &&
      persisted.number === detected.number)
      ? null
      : { projectId, repository: projectRepository, number: detected.number, url: detected.url };
  const replacementKey =
    replacement === null
      ? null
      : `${replacement.projectId}:${replacement.repository}#${replacement.number}`;

  const relinkKeysRef = useRef(new Map<string, string>());
  const relinkWriteRef = useRef(Promise.resolve());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists the detected PR to the server thread once per change and retargets the open right panel store
  useEffect(() => {
    if (serverThreadRef === null) return;
    const threadKey = scopedThreadKey(serverThreadRef);
    if (replacement === null || replacementKey === null) {
      relinkKeysRef.current.delete(threadKey);
      return;
    }
    if (!readEnvironmentScope(serverThreadRef.environmentId, AuthOrchestrationOperateScope)) return;
    const relinkKey = replacementKey;
    if (relinkKeysRef.current.get(threadKey) === relinkKey) return;
    relinkKeysRef.current.set(threadKey, relinkKey);
    const openSurface = selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      serverThreadRef,
    );
    if (
      openSurface?.kind === "pull-request" &&
      persisted !== null &&
      openSurface.projectId === persisted.projectId &&
      openSurface.repository.toLowerCase() === persisted.repository.toLowerCase() &&
      openSurface.number === persisted.number
    ) {
      useRightPanelStore.getState().openPullRequest(serverThreadRef, replacement);
    }

    relinkWriteRef.current = relinkWriteRef.current.then(async () => {
      if (relinkKeysRef.current.get(threadKey) !== relinkKey) return;
      const current =
        persisted === null ? null : linkedThreadPullRequest(input.pullRequests, persisted.url);
      if (current === null) return;
      const result = await replacePullRequest({
        environmentId: serverThreadRef.environmentId,
        input: {
          threadId: serverThreadRef.threadId,
          key: threadPullRequestMetadataKey(current),
          url: replacement.url,
        },
      });
      if (relinkKeysRef.current.get(threadKey) !== relinkKey) return;
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Unable to update the thread pull request")),
          description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
        }),
      );
    });
  }, [
    persisted,
    replacement,
    replacementKey,
    serverThreadRef,
    replacePullRequest,
    input.pullRequests,
  ]);

  const linked = replacement ?? persisted;
  return {
    linked,
    linkedKey: linked ? JSON.stringify([linked.projectId, linked.repository, linked.number]) : null,
    hasDetail: persisted !== null,
  };
}
