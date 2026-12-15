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

function digest(text: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < text.length; index++) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * The session metadata key of a pull request, from its thread key: `host/repository#number` as
 * `threadPullRequestKeyOf` normalizes it, so a thread links each pull request once.
 */
export function pullRequestMetadataKey(threadKey: string): string {
  return `${PULL_REQUEST_METADATA_PREFIX}${digest(threadKey)}`;
}

/** A link the metadata holds, with the key that holds it. */
export interface LinkedPullRequest extends PullRequestLink {
  readonly key: string;
}

const decodeLink = Schema.decodeUnknownOption(PullRequestLink);

/** The pull requests a session's metadata links, in the order they were linked. */
export function linkedPullRequests(
  metadata: Readonly<Record<string, unknown>>,
): ReadonlyArray<LinkedPullRequest> {
  const links: Array<LinkedPullRequest> = [];
  for (const [key, value] of Object.entries(metadata)) {
    if (!key.startsWith(PULL_REQUEST_METADATA_PREFIX)) continue;
    const link = decodeLink(value);
    if (Option.isNone(link) || Number.isNaN(Date.parse(link.value.linkedAt))) continue;
    links.push({ ...link.value, key });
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
  /** The session metadata key of the link this status is for. */
  key: Schema.String,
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

/** A github.com pull request URL's thread key, as `threadPullRequestKeyOf` normalizes it. */
export const githubPullRequestKey = (url: string): string | undefined => {
  const ref = parsePullRequestUrl(url);
  if (ref === undefined) return undefined;
  const host = /^https?:\/\/www\./i.test(url.trim()) ? "www.github.com" : "github.com";
  return `${host}/${ref.owner}/${ref.name}#${ref.number}`.toLowerCase();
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
