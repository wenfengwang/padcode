import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * A pull request a thread links, under its own session metadata key (`pullRequestMetadataKey`);
 * unlinking sets the key to null. The server tracks each github.com one for a user who connected
 * GitHub and pushes its status as `github.pr.status`.
 */
export const PullRequestLink = Schema.Struct({
  url: Schema.String,
  source: Schema.Literals(["manual", "created"]),
  linkedAt: Schema.String,
});
export type PullRequestLink = typeof PullRequestLink.Type;

const PULL_REQUEST_METADATA_PREFIX = "pr:";

const CHANGE_REQUEST_URL =
  /^https?:\/\/(?:www\.)?([^/?#\s]+)(\/[^?#\s]*?)\/(?:-\/)?(?:pulls?|merge_requests|pull-requests|pullrequest)\/([1-9]\d{0,9})(?:[/?#]|$)/i;

function digest(text: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < text.length; index++) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * The session metadata key that links the pull request at `url`, the same for every form of its
 * URL (a tab, a comment, another letter case); null when `url` names no pull request.
 */
export function pullRequestMetadataKey(url: string): string | null {
  const match = CHANGE_REQUEST_URL.exec(url.trim());
  if (match === null) return null;
  const [, host = "", path = "", number = ""] = match;
  const repository = path.toLowerCase().replaceAll("%40", "@");
  return `${PULL_REQUEST_METADATA_PREFIX}${digest(`${host.toLowerCase()}${repository}#${number}`)}`;
}

const decodeLink = Schema.decodeUnknownOption(PullRequestLink);

/** The pull requests a session's metadata links, in the order they were linked. */
export function linkedPullRequests(
  metadata: Readonly<Record<string, unknown>>,
): ReadonlyArray<PullRequestLink> {
  const links: Array<PullRequestLink> = [];
  for (const [key, value] of Object.entries(metadata)) {
    if (!key.startsWith(PULL_REQUEST_METADATA_PREFIX)) continue;
    const link = decodeLink(value);
    if (Option.isNone(link) || Number.isNaN(Date.parse(link.value.linkedAt))) continue;
    links.push(link.value);
  }
  return links.sort(
    (left, right) =>
      Date.parse(left.linkedAt) - Date.parse(right.linkedAt) || left.url.localeCompare(right.url),
  );
}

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
