import type { EnvironmentId, ScopedThreadRef, ThreadPullRequestLink } from "@t3tools/contracts";
import { sessionMetadataPatch } from "@t3tools/client-runtime/paddock-sessions";
import {
  threadPullRequestKeysEqual,
  visibleThreadPullRequests,
} from "@t3tools/client-runtime/thread-pull-requests";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import { readPaddockClient } from "~/state/paddockClient";
import { agentEnvironmentIdsAtom } from "~/state/paddockSessions";

export function usePullRequestLinking(environmentId: EnvironmentId | null | undefined) {
  const supported = useAtomValue(
    agentEnvironmentIdsAtom,
    (agents) => environmentId != null && agents.has(environmentId),
  );
  const mode = supported ? ("multiple" as const) : ("unsupported" as const);
  const canLink = (url: string) =>
    supported && sourceControlClients.parseChangeRequestUrl(url) !== null;
  const isLinked = (
    thread: { readonly pullRequests?: readonly ThreadPullRequestLink[] } | null,
    url: string,
  ) => {
    if (thread === null || !supported) return false;
    const parsed = sourceControlClients.parseChangeRequestUrl(url)?.link;
    return (
      parsed !== undefined &&
      visibleThreadPullRequests(thread.pullRequests ?? []).some((entry) =>
        threadPullRequestKeysEqual(entry, parsed),
      )
    );
  };
  const changeLink = async (threadRef: ScopedThreadRef, url: string, linked: boolean) => {
    if (threadRef.environmentId !== environmentId || !canLink(url))
      throw new Error(m(msg("The pull request is not available in this environment.")));
    await readPaddockClient()
      .session(threadRef.threadId)
      .update({
        metadata: linked
          ? sessionMetadataPatch.linkPullRequest(url)
          : sessionMetadataPatch.unlinkPullRequest(),
      });
  };
  return { mode, canLink, isLinked, changeLink };
}
