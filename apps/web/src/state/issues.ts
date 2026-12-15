import {
  createIssueEnvironmentAtoms,
  type IssueCandidatesTarget,
  type IssueListTarget,
  type MergedIssueList,
} from "@t3tools/client-runtime/state/issues";
import { useAtomValue } from "@effect/atom-react";
import type { FreshIssues } from "@t3tools/client-runtime/issue-list";
import { createPaddockIssueAtoms } from "@t3tools/client-runtime/state/paddock-issues";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, IssueState, ThreadIssueLink } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  agentAccessAtom,
  agentDirectoryAtom,
  agentEntryAtom,
  agentEnvironmentIdsAtom,
  agentListAtom,
} from "./agents";
import { environmentPresentations } from "./presentation";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "./query";
import { agentGitExec } from "./vcs";
import { sandboxActivity } from "./sandboxActivity";

export type { IssueListTarget };

const issues = createPaddockIssueAtoms({
  tracker: createIssueEnvironmentAtoms(connectionAtomRuntime),
  agents: { agentDirectoryAtom, agentEntryAtom, agentListAtom, agentEnvironmentIdsAtom },
  exec: agentGitExec,
  sandbox: sandboxActivity,
  canWrite: (environmentId) =>
    Atom.map(agentAccessAtom(environmentId), (access) => access.canWriteFiles),
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  formatError: formatEnvironmentQueryError,
});

export const issueEnvironment = issues.issueEnvironment;

export function useServesIssues() {
  return useAtomValue(issues.servesIssuesAtom);
}

export function useEnvironmentServesIssues(
  environmentId: EnvironmentId | null | undefined,
  tracker?: string,
): boolean {
  return useAtomValue(
    issues.servesIssuesAtom,
    (servesIssues) => environmentId != null && servesIssues(environmentId, tracker),
  );
}

export function useIssuesAvailable(): boolean {
  return useAtomValue(issues.issuesAvailableAtom);
}

const linkedIssueRef = ({ projectId, tracker, host, scope, key }: ThreadIssueLink) => ({
  projectId,
  tracker,
  host,
  scope,
  key,
});

export function useLinkedIssueDetail(
  environmentId: EnvironmentId,
  link: ThreadIssueLink | undefined,
  mountScope?: "sidebar" | "thread-details" | "linked-items" | "sidebar-tooltip",
) {
  const readable = useEnvironmentServesIssues(environmentId, link?.tracker);
  return useEnvironmentQuery(
    link && readable
      ? issueEnvironment.detail({ environmentId, input: linkedIssueRef(link) }, mountScope)
      : null,
  ).data;
}

const emptySidebarIssueState = Atom.make<IssueState | null>(null);

export function useSidebarLinkedIssueState(
  environmentId: EnvironmentId,
  links: ReadonlyArray<ThreadIssueLink> | undefined,
) {
  const readable = useAtomValue(
    issues.servesIssuesAtom,
    (servesIssues) =>
      links !== undefined && links.every((link) => servesIssues(environmentId, link.tracker)),
  );
  const aggregate =
    links?.length && readable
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
  readonly fresh: FreshIssues;
  readonly readAnswers: () => MergedIssueList["answers"];
  readonly refresh: () => void;
  readonly reload: () => void;
  readonly retry: () => void;
} {
  const list = issues.issueLists.atom(targets);
  const view = useAtomValue(list);
  return {
    ...view,
    fresh: useAtomValue(issues.freshIssuesAtom),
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
