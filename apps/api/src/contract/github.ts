import * as Schema from "effect/Schema";

/**
 * The session metadata key that links a thread to its pull request: the PR's web URL. The client
 * sets it when it creates or attaches a pull request, the server when the thread's own command
 * opens one; while a github.com one is linked and the user has GitHub connected, the server tracks
 * that pull request and pushes its status as `github.pr.status`.
 */
export const PR_URL_METADATA_KEY = "prUrl";

/**
 * When the thread's link last changed, as an ISO time: set with `prUrl` when it links and kept
 * when it unlinks (`prUrl` null), so a later change is told from an earlier one.
 */
export const PR_LINKED_AT_METADATA_KEY = "prLinkedAt";

/** `GET /github`: whether GitHub connect is available and the user's connected account. */
export const GitHubStatus = Schema.Struct({
  enabled: Schema.Boolean,
  connected: Schema.Boolean,
  login: Schema.NullOr(Schema.String),
  /** GitHub refused the stored token; connect again to resume. */
  needsReconnect: Schema.Boolean,
});
export type GitHubStatus = typeof GitHubStatus.Type;

export const PullRequestStatus = Schema.Struct({
  sessionId: Schema.String,
  agentId: Schema.String,
  url: Schema.String,
  repository: Schema.String,
  number: Schema.Int,
  title: Schema.String,
  state: Schema.Literals(["open", "closed", "merged"]),
  draft: Schema.Boolean,
  headBranch: Schema.String,
  baseBranch: Schema.String,
  checks: Schema.NullOr(Schema.Literals(["passing", "failing", "pending"])),
  review: Schema.NullOr(Schema.Literals(["approved", "changes_requested", "review_required"])),
  mergeable: Schema.Literals(["mergeable", "conflicting", "unknown"]),
  updatedAt: Schema.NullOr(Schema.String),
  closedAt: Schema.NullOr(Schema.String),
  syncedAt: Schema.String,
});
export type PullRequestStatus = typeof PullRequestStatus.Type;

export interface PullRequestRef {
  readonly owner: string;
  readonly name: string;
  readonly number: number;
}

const PR_URL =
  /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/([1-9]\d{0,9})(?:[/?#].*)?$/;

export const parsePullRequestUrl = (url: unknown): PullRequestRef | undefined => {
  if (typeof url !== "string") return undefined;
  const match = PR_URL.exec(url.trim());
  if (match === null) return undefined;
  const [, owner, name, number] = match;
  if (owner === undefined || name === undefined || number === undefined) return undefined;
  return { owner, name, number: Number(number) };
};

/**
 * Body of `POST /github/media/url`: GitHub-hosted media of a pull request or issue body. The
 * answer is a `SignedUrl` that fetches it with the user's GitHub connection; `repository`
 * (`owner/name`, where the body renders) lets an organization with SAML SSO hand it out.
 */
export const GitHubMediaUrlRequest = Schema.Struct({
  url: Schema.String.check(Schema.isMaxLength(2048)),
  repository: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/))),
});
export type GitHubMediaUrlRequest = typeof GitHubMediaUrlRequest.Type;

/** The pull request a session's metadata links: its `prUrl` with its `prLinkedAt`. */
export const linkedPullRequest = (
  metadata: Readonly<Record<string, unknown>>,
): { readonly url: string; readonly linkedAt: string } | undefined => {
  const url = metadata[PR_URL_METADATA_KEY];
  const linkedAt = linkChangedAt(metadata);
  return typeof url === "string" && url.trim().length > 0 && linkedAt !== undefined
    ? { url: url.trim(), linkedAt }
    : undefined;
};

/** When the session's link last changed (`prLinkedAt`), linked or not. */
export const linkChangedAt = (metadata: Readonly<Record<string, unknown>>): string | undefined => {
  const at = metadata[PR_LINKED_AT_METADATA_KEY];
  return typeof at === "string" && !Number.isNaN(Date.parse(at)) ? at : undefined;
};
