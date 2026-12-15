import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import type { ThreadPullRequestLink, ThreadPullRequestSnapshot } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { use, useMemo } from "react";

import { appAtomRegistry } from "./atom-registry";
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

function threadPrOf(link: ThreadPullRequestLink, snapshot: ThreadPullRequestSnapshot): ThreadPr {
  return {
    number: link.number,
    title: snapshot.title,
    url: link.url,
    baseRef: snapshot.baseBranch,
    headRef: snapshot.headBranch,
    state: snapshot.state,
    ...(snapshot.isDraft ? { isDraft: true } : {}),
    updatedAt: snapshot.updatedAt,
  };
}

export function useThreadPr(thread: EnvironmentThreadShell): ThreadPrPresentation | null {
  const demand = use(ThreadPrDemandContext);
  const resolve = useMessages();
  const link = demand ? resolveThreadCurrentPullRequestLink(thread.pullRequests) : null;
  // Rows pass `pr` into callbacks; a fresh object per render would invalidate them.
  return useMemo(
    () =>
      link === null || link.snapshot === null
        ? null
        : presentThreadPr(threadPrOf(link, link.snapshot), null, resolve),
    [link, resolve],
  );
}
