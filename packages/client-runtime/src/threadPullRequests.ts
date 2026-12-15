import type { ThreadPullRequestLink } from "@t3tools/contracts";
import { pullRequestMetadataKey } from "@t3tools/padcode-api/contract/github";
import { makeThreadPullRequests } from "@t3tools/source-control-core/shared/threadPullRequests";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";

import { sourceControlClients } from "./sourceControlClients.ts";

export {
  threadPullRequestSearchTerms,
  visibleThreadPullRequests,
} from "@t3tools/shared/threadPullRequests";
export {
  pullRequestListLines,
  type PullRequestListLine,
  type ThreadCurrentPullRequest,
  type ThreadPullRequestBadge,
  type ThreadPullRequestChain,
} from "@t3tools/source-control-core/shared/threadPullRequests";

export const {
  normalizeThreadPullRequestKey,
  legacyThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestKeyOf,
  resolveThreadCurrentPullRequest,
  resolveThreadCurrentPullRequestLink,
  resolveThreadPullRequestChains,
  resolveThreadPullRequestBadge,
  threadPullRequestsOf,
  isThreadPullRequestDismissed,
  applyThreadPullRequestLinkUpdate,
} = makeThreadPullRequests(sourceControlClients);

type PullRequestKeySource = Parameters<typeof threadPullRequestKeyOf>[0];

/** The session metadata key a thread links this pull request under: one per pull request. */
export function threadPullRequestMetadataKey(key: PullRequestKeySource): string {
  return pullRequestMetadataKey(threadPullRequestKeyOf(key));
}

/** The visible link in `links` to the pull request at `url`, by thread pull request identity. */
export function linkedThreadPullRequest(
  links: ReadonlyArray<ThreadPullRequestLink>,
  url: string,
): ThreadPullRequestLink | null {
  const parsed = sourceControlClients.parseChangeRequestUrl(url)?.link;
  if (parsed === undefined) return null;
  const reference = { ...parsed, url };
  return (
    visibleThreadPullRequests(links).find((link) => threadPullRequestKeysEqual(link, reference)) ??
    null
  );
}
