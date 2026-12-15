import {
  createIssueEnvironmentAtoms,
  type IssueCandidatesTarget,
  type IssueListTarget,
} from "@t3tools/client-runtime/state/issues";
import { createPaddockIssueAtoms } from "@t3tools/client-runtime/state/paddock-issues";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import {
  agentAccessAtom,
  agentDirectoryAtom,
  agentEntryAtom,
  agentEnvironmentIdsAtom,
} from "./agents";
import { appAtomRegistry } from "./atom-registry";
import { environmentPresentations } from "./presentation";
import { formatEnvironmentQueryError } from "./query";
import { sandboxActivity } from "./sandboxActivity";
import { agentGitExec } from "./vcs";

const issues = createPaddockIssueAtoms({
  tracker: createIssueEnvironmentAtoms(connectionAtomRuntime),
  directory: { agentDirectoryAtom, agentEntryAtom, agentEnvironmentIdsAtom },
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

/** Which trackers each environment serves: "every", or only GitHub's for an agent. */
export function useServedIssueTrackers() {
  return useAtomValue(issues.servedTrackersAtom);
}

export function readServesIssues() {
  return appAtomRegistry.get(issues.servesIssuesAtom);
}

/** One listing read across every environment asked. */
export function useIssueList(targets: ReadonlyArray<IssueListTarget>) {
  const list = issues.issueLists.atom(targets);
  const view = useAtomValue(list);
  return {
    ...view,
    fresh: useAtomValue(issues.freshIssuesAtom),
    readAnswers: () => appAtomRegistry.get(list).answers,
    refresh: () => issues.issueLists.refresh(appAtomRegistry, targets, "manual"),
  };
}

/** After a write the list cannot see, such as a new issue filed from a sheet. */
export function refreshIssueLists(environmentId: EnvironmentId) {
  issues.issueLists.refreshEnvironment(appAtomRegistry, environmentId);
}

/** The labels and people of every scope a list filter covers; no targets reads nothing. */
export function useIssueFilterCandidates(targets: ReadonlyArray<IssueCandidatesTarget>) {
  return useAtomValue(issues.issueCandidates.atom(targets));
}

/** Asks again only the scopes that failed; the ones that answered keep their answer. */
export function refreshIssueFilterCandidates(targets: ReadonlyArray<IssueCandidatesTarget>) {
  issues.issueCandidates.retry(appAtomRegistry, targets);
}
