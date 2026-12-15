import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { NewThreadLink, PromptLinkRepository } from "@t3tools/shared/promptLinks";

/** A thread a link can open. */
export interface LinkedThread {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
}

export type NewThreadLinkDecision<P> =
  | { readonly kind: "thread"; readonly thread: LinkedThread }
  | { readonly kind: "scratch" }
  | { readonly kind: "draft"; readonly project: P }
  | { readonly kind: "pull-request-checkout"; readonly project: P }
  | { readonly kind: "missing-repository"; readonly repository: PromptLinkRepository };

/**
 * Where a new-thread link goes, or null while it cannot tell yet. What is found locally (the pull
 * request's thread, the repository's project) and a link without a repository go at once; only a
 * "not there" answer waits: for the repository's own agents' session lists and the server's thread
 * lookup when its project is known, for every agent's list when no project is.
 */
export function decideNewThreadLink<P>(input: {
  readonly link: NewThreadLink;
  readonly localPullRequestThread: LinkedThread | undefined;
  readonly repositoryProjects: ReadonlyArray<P>;
  /** Undefined while the lookup runs, null when it found none. */
  readonly serverPullRequestThread: LinkedThread | null | undefined;
  readonly repositoryAgentsRead: boolean;
  readonly allAgentsRead: boolean;
}): NewThreadLinkDecision<P> | null {
  const { link } = input;
  if (input.localPullRequestThread !== undefined) {
    return { kind: "thread", thread: input.localPullRequestThread };
  }
  const repository = link.kind === "new" ? link.repository : link.pullRequest;
  if (repository === null) return { kind: "scratch" };
  const [project] = input.repositoryProjects;
  if (project === undefined) {
    return input.allAgentsRead ? { kind: "missing-repository", repository } : null;
  }
  if (link.kind === "new") return { kind: "draft", project };
  if (!input.repositoryAgentsRead || input.serverPullRequestThread === undefined) return null;
  return input.serverPullRequestThread === null
    ? { kind: "pull-request-checkout", project }
    : { kind: "thread", thread: input.serverPullRequestThread };
}
