import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { PullRequestStatus } from "@t3tools/padcode-api/contract/github";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react-native";
import { use, useMemo } from "react";

import { appAtomRegistry } from "./atom-registry";
import { pullRequestStatusesAtom } from "./github";
import { environmentThreadShells } from "./threads";
import { ThreadPrDemandContext } from "./thread-pr-demand";
import {
  knownPullRequestSummary,
  presentThreadPr,
  type ThreadPr,
  type ThreadPrPresentation,
} from "./thread-pr-presentation";

export { type ThreadPr, type ThreadPrPresentation } from "./thread-pr-presentation";

/** Seeds a pull request page with a summary already in memory, never another pull request's. */
export function withKnownPullRequestSummary<
  Params extends { readonly host?: string; readonly repository: string; readonly number: number },
>(params: Params) {
  const initialSummary =
    params.host === undefined
      ? undefined
      : knownPullRequestSummary(
          { host: params.host, repository: params.repository, number: params.number },
          appAtomRegistry.get(environmentThreadShells.threadShellsAtom),
          [],
        );
  return initialSummary === undefined ? params : { ...params, initialSummary };
}

const NO_STATUSES = Atom.make<ReadonlyMap<string, PullRequestStatus>>(new Map());

function threadPrOf(status: PullRequestStatus): ThreadPr {
  return {
    number: status.number,
    title: status.title,
    url: status.url,
    baseRef: status.baseBranch,
    headRef: status.headBranch,
    state: status.state,
    ...(status.draft ? { isDraft: true } : {}),
    updatedAt: status.updatedAt,
  };
}

/** The badge of a thread's tracked pull request, from the server's status of `metadata.prUrl`. */
export function useThreadPr(thread: EnvironmentThreadShell): ThreadPrPresentation | null {
  const demand = use(ThreadPrDemandContext);
  const resolve = useMessages();
  const status = useAtomValue(
    demand ? pullRequestStatusesAtom : NO_STATUSES,
    (statuses) => statuses.get(thread.id) ?? null,
  );
  // Rows pass `pr` into callbacks; a fresh object per render would invalidate them.
  return useMemo(
    () => (status === null ? null : presentThreadPr(threadPrOf(status), null, resolve)),
    [status, resolve],
  );
}
