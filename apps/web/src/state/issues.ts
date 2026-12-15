import {
  createIssueEnvironmentAtoms,
  type IssueCandidatesTarget,
  type IssueListTarget,
  type MergedIssueList,
} from "@t3tools/client-runtime/state/issues";
import { useAtomValue } from "@effect/atom-react";
import { GITHUB_TRACKER } from "@t3tools/client-runtime/paddock-issues";
import { createPaddockIssueAtoms } from "@t3tools/client-runtime/state/paddock-issues";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, IssueState, ThreadIssueLink } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentFilesAccessAtom } from "./agentFiles";
import { agentEnvironmentsAtom } from "./agents";
import { useIssuesSupported } from "./environments";
import { environmentPresentations } from "./presentation";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "./query";
import { agentGitExec } from "./vcs";
import { sandboxActivity } from "./sandboxActivity";

export type { IssueListTarget };

const issues = createPaddockIssueAtoms({
  tracker: createIssueEnvironmentAtoms(connectionAtomRuntime),
  agentsAtom: agentEnvironmentsAtom,
  exec: agentGitExec,
  sandbox: sandboxActivity,
  canWrite: (environmentId) =>
    Atom.map(agentFilesAccessAtom(environmentId), (access) => access.canWriteFiles),
  formatError: formatEnvironmentQueryError,
});

export const issueEnvironment = issues.issueEnvironment;

export function useAgentIssueEnvironments() {
  return useAtomValue(issues.agentIssueEnvironmentsAtom);
}

export function useIssuesAvailable(): boolean {
  const trackerIssuesSupported = useIssuesSupported();
  const agents = useAgentIssueEnvironments();
  return trackerIssuesSupported || agents.length > 0;
}

const linkedIssueRef = ({ projectId, tracker, host, scope, key }: ThreadIssueLink) => ({
  projectId,
  tracker,
  host,
  scope,
  key,
});

function useLinkReadable(environmentId: EnvironmentId) {
  const agents = useAtomValue(issues.agentEnvironmentIdsAtom);
  const trackerIssuesSupported = useAtomValue(
    environmentPresentations.serverConfigsAtom,
    (configs) => configs.get(environmentId)?.environment.capabilities.issues === true,
  );
  return (link: ThreadIssueLink) =>
    trackerIssuesSupported ||
    (link.tracker === GITHUB_TRACKER && agents?.has(environmentId) === true);
}

export function useLinkedIssueDetail(
  environmentId: EnvironmentId,
  link: ThreadIssueLink | undefined,
  mountScope?: "sidebar" | "thread-details" | "linked-items" | "sidebar-tooltip",
) {
  const readable = useLinkReadable(environmentId);
  return useEnvironmentQuery(
    link && readable(link)
      ? issueEnvironment.detail({ environmentId, input: linkedIssueRef(link) }, mountScope)
      : null,
  ).data;
}

const emptySidebarIssueState = Atom.make<IssueState | null>(null);

export function useSidebarLinkedIssueState(
  environmentId: EnvironmentId,
  links: ReadonlyArray<ThreadIssueLink> | undefined,
) {
  const readable = useLinkReadable(environmentId);
  const aggregate =
    links?.length && links.every(readable)
      ? Atom.make((get): IssueState | null => {
          const states = links.map(
            (link) =>
              selectEnvironmentQueryData(
                get(
                  issueEnvironment.detail(
                    { environmentId, input: linkedIssueRef(link) },
                    "sidebar",
                  ),
                ),
              )?.state,
          );
          const open = states.find((state) => state?.category === "open");
          if (open !== undefined) return open;
          if (states.includes(undefined)) return null;
          return (
            states.find((state) => state?.closeReason && state.closeReason !== "completed") ??
            states[0] ??
            null
          );
        })
      : emptySidebarIssueState;
  return useAtomValue(aggregate);
}

/** The same listing read across every connected environment, as the pull-request page does. */
export function useIssueList(targets: ReadonlyArray<IssueListTarget>): MergedIssueList & {
  readonly readAnswers: () => MergedIssueList["answers"];
  readonly refresh: () => void;
  readonly reload: () => void;
  readonly retry: () => void;
} {
  const list = issues.issueLists.atom(targets);
  const view = useAtomValue(list);
  return {
    ...view,
    readAnswers: () => appAtomRegistry.get(list).answers,
    refresh: () => issues.issueLists.refresh(appAtomRegistry, targets, "manual"),
    reload: () => issues.issueLists.refresh(appAtomRegistry, targets, "background"),
    retry: () => issues.issueLists.retry(appAtomRegistry, targets),
  };
}

/** After a write made beside the list, such as a state change in the detail panel. */
export function refreshIssueLists(environmentId: EnvironmentId) {
  issues.issueLists.refreshEnvironment(appAtomRegistry, environmentId);
}

/** The labels and people of every scope a list filter covers; no targets reads nothing. */
export function useIssueFilterCandidates(targets: ReadonlyArray<IssueCandidatesTarget>) {
  return useAtomValue(issues.issueCandidates.atom(targets));
}
