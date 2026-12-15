import {
  type PullRequestAction,
  type PullRequestActionInput,
  type PullRequestActivity,
  type PullRequestActor,
  type PullRequestCapabilities,
  type PullRequestCheck,
  type PullRequestCheckStatus,
  type PullRequestChecks,
  type PullRequestChecksState,
  type PullRequestComment,
  type PullRequestCommentInput,
  type PullRequestCommentUpdateInput,
  type PullRequestDetail,
  type PullRequestDiffFileContentsInput,
  type PullRequestDiffFileContentsResult,
  type PullRequestDiffInput,
  type PullRequestDiffResult,
  type PullRequestFileViewedState,
  type PullRequestFilesViewedResult,
  type PullRequestFilterOptions,
  type PullRequestFilterOptionsInput,
  type PullRequestLabel,
  type PullRequestLabelCandidateList,
  type PullRequestLabelChangeInput,
  type PullRequestListEntry,
  type PullRequestListInput,
  type PullRequestListResult,
  type PullRequestListStatsResult,
  type PullRequestMergeMethod,
  type PullRequestMergeability,
  type PullRequestPreview,
  type PullRequestReaction,
  type PullRequestReactionContent,
  type PullRequestReactionInput,
  type PullRequestRef,
  type PullRequestReferenceCandidate,
  type PullRequestReviewDecision,
  type PullRequestReviewPosition,
  type PullRequestReviewThread,
  type PullRequestReviewerCandidateList,
  type PullRequestReviewerCandidatesInput,
  type PullRequestReviewerRequestInput,
  type PullRequestSetFilesViewedInput,
  type PullRequestState,
  type PullRequestSubmitReviewInput,
  type PullRequestSummary,
  type PullRequestThreadComment,
  type PullRequestThreadCommentsInput,
  type PullRequestThreadCommentsResult,
  type PullRequestThreadReplyInput,
  type PullRequestThreadResolutionInput,
  type PullRequestUpdateInput,
  type PullRequestViewerPermissions,
  type ProjectId,
  PullRequestOperationError,
  PullRequestUnavailableError,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { foldPullRequestCompletionSearch } from "@t3tools/shared/pullRequestComposerTrigger";
import * as Schema from "effect/Schema";

import type { GitExec } from "./paddockGit.ts";
import {
  ghApi,
  ghGraphQl,
  isPaddockGitHubError,
  PaddockGitHubError,
  runGh,
  runGhOutput,
} from "./paddockGitHub.ts";

const GITHUB_HOST = "github.com";
const GITHUB_PROVIDER = Schema.decodeSync(SourceControlProviderKind)("github");
const MAX_DIFF_CHARS = 900_000;

export type PullRequestError = PullRequestUnavailableError | PullRequestOperationError;

const isPullRequestError = Schema.is(
  Schema.Union([PullRequestUnavailableError, PullRequestOperationError]),
);

export function toPullRequestError(operation: string, cause: unknown): PullRequestError {
  if (isPaddockGitHubError(cause)) {
    switch (cause.failure) {
      case "gh_missing":
        return new PullRequestUnavailableError({
          reason: "cli-missing",
          provider: GITHUB_PROVIDER,
          requirement: "Install the GitHub CLI (gh) in this agent's sandbox.",
        });
      case "unauthenticated":
        return new PullRequestUnavailableError({
          reason: "cli-unauthenticated",
          provider: GITHUB_PROVIDER,
          requirement: "Connect GitHub in Settings",
        });
      case "not_found":
        return new PullRequestOperationError({
          operation,
          reason: "not-found",
          detail: cause.message,
        });
      default:
        return new PullRequestOperationError({ operation, detail: cause.message });
    }
  }
  if (isPullRequestError(cause)) return cause;
  const detail = cause instanceof Error ? cause.message.trim() : String(cause).trim();
  return new PullRequestOperationError({
    operation,
    detail: detail.length > 0 ? detail : `GitHub ${operation} failed.`,
  });
}

interface Locator {
  readonly owner: string;
  readonly name: string;
  readonly hostname: string | undefined;
}

function locate(reference: Pick<PullRequestRef, "host" | "repository">): Locator {
  const parts = reference.repository.split("/");
  const [owner = "", name = ""] = parts;
  if (parts.length !== 2 || owner.length === 0 || name.length === 0) {
    throw new PaddockGitHubError({
      operation: "locate",
      failure: "invalid_response",
      detail: `"${reference.repository}" is not an owner/name repository.`,
    });
  }
  const host = reference.host?.toLowerCase();
  return { owner, name, hostname: host === undefined || host === GITHUB_HOST ? undefined : host };
}

const hostname = (locator: Locator) =>
  locator.hostname === undefined ? {} : { hostname: locator.hostname };
const hostnameArgs = (locator: Locator) =>
  locator.hostname === undefined ? [] : ["--hostname", locator.hostname];
const repoPath = (locator: Locator) =>
  `repos/${encodeURIComponent(locator.owner)}/${encodeURIComponent(locator.name)}`;
const repoFlag = (locator: Locator) =>
  `${locator.hostname === undefined ? "" : `${locator.hostname}/`}${locator.owner}/${locator.name}`;
const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

function graphQl<S extends Schema.Top>(
  exec: GitExec,
  operation: string,
  cwd: string,
  locator: Locator,
  query: string,
  variables: Readonly<Record<string, unknown>>,
  schema: S,
): Promise<S["Type"]> {
  return ghGraphQl(exec, operation, cwd, { query, variables, ...hostname(locator) }, schema);
}

function rest<S extends Schema.Top>(
  exec: GitExec,
  operation: string,
  cwd: string,
  locator: Locator,
  input: {
    readonly path: string;
    readonly method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
    readonly body?: unknown;
  },
  schema: S,
): Promise<S["Type"]> {
  return ghApi(exec, operation, cwd, { ...input, ...hostname(locator) }, schema);
}

const OptionalText = Schema.optional(Schema.NullOr(Schema.String));
const Nodes = <S extends Schema.Top>(node: S) =>
  Schema.Struct({ nodes: Schema.Array(Schema.NullOr(node)) });
const nodesOf = <A>(connection: { readonly nodes: ReadonlyArray<A | null> } | null | undefined) =>
  (connection?.nodes ?? []).flatMap((node) => (node === null ? [] : [node]));
const PageInfo = Schema.Struct({
  hasNextPage: Schema.optional(Schema.Boolean),
  hasPreviousPage: Schema.optional(Schema.Boolean),
  endCursor: OptionalText,
});

const GhActor = Schema.Struct({
  __typename: Schema.optional(Schema.String),
  login: Schema.String,
  name: OptionalText,
  avatarUrl: OptionalText,
});
type GhActor = typeof GhActor.Type;

const text = (value: string | null | undefined) => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? null : trimmed;
};

function toActor(raw: GhActor | null | undefined): PullRequestActor | null {
  const login = text(raw?.login);
  if (login === null) return null;
  return {
    login,
    name: text(raw?.name),
    avatarUrl: text(raw?.avatarUrl),
    ...(raw?.__typename === "Bot" ? { isBot: true } : {}),
  };
}

const ReactionGroup = Schema.Struct({
  content: Schema.String,
  viewerHasReacted: Schema.Boolean,
  reactors: Schema.Struct({
    totalCount: Schema.Number,
    nodes: Schema.Array(Schema.NullOr(Schema.Struct({ login: Schema.optional(Schema.String) }))),
  }),
});
const ReactionGroups = Schema.optional(Schema.NullOr(Schema.Array(ReactionGroup)));

const REACTION_BY_GITHUB: Readonly<Record<string, PullRequestReactionContent>> = {
  THUMBS_UP: "thumbs-up",
  THUMBS_DOWN: "thumbs-down",
  LAUGH: "laugh",
  HOORAY: "hooray",
  CONFUSED: "confused",
  HEART: "heart",
  ROCKET: "rocket",
  EYES: "eyes",
};
const GITHUB_BY_REACTION: Readonly<Record<PullRequestReactionContent, string>> = {
  "thumbs-up": "THUMBS_UP",
  "thumbs-down": "THUMBS_DOWN",
  laugh: "LAUGH",
  hooray: "HOORAY",
  confused: "CONFUSED",
  heart: "HEART",
  rocket: "ROCKET",
  eyes: "EYES",
};

function toReactions(
  groups: ReadonlyArray<typeof ReactionGroup.Type> | null | undefined,
  viewer: string | null,
): ReadonlyArray<PullRequestReaction> {
  const me = viewer?.toLowerCase() ?? null;
  return (groups ?? []).flatMap((group) => {
    const content = REACTION_BY_GITHUB[group.content.toUpperCase()];
    if (content === undefined) return [];
    const logins = nodesOf(group.reactors).flatMap((node) => text(node.login) ?? []);
    const count = Math.max(group.reactors.totalCount, logins.length);
    if (count <= 0) return [];
    const actors = me === null ? logins : logins.filter((login) => login.toLowerCase() !== me);
    return [{ content, count, actors, viewerHasReacted: group.viewerHasReacted }];
  });
}

function toState(state: string, mergedAt: string | null | undefined): PullRequestState {
  if (text(mergedAt) !== null || state.toUpperCase() === "MERGED") return "merged";
  return state.toUpperCase() === "CLOSED" ? "closed" : "open";
}

function toMergeability(value: string | null | undefined): PullRequestMergeability {
  switch (value?.toUpperCase()) {
    case "MERGEABLE":
      return "mergeable";
    case "CONFLICTING":
      return "conflicting";
    default:
      return "unknown";
  }
}

function toMergeMethod(value: string | null | undefined): PullRequestMergeMethod | undefined {
  switch (value?.toUpperCase()) {
    case "MERGE":
      return "merge";
    case "SQUASH":
      return "squash";
    case "REBASE":
      return "rebase";
    default:
      return undefined;
  }
}

function toReviewDecision(value: string | null | undefined): PullRequestReviewDecision | null {
  switch (value?.toUpperCase()) {
    case "APPROVED":
      return "approved";
    case "CHANGES_REQUESTED":
      return "changes-requested";
    case "REVIEW_REQUIRED":
      return "review-required";
    default:
      return null;
  }
}

const GhLabel = Schema.Struct({
  name: Schema.String,
  color: OptionalText,
  description: OptionalText,
});

function toLabels(
  connection: { readonly nodes: ReadonlyArray<typeof GhLabel.Type | null> } | null | undefined,
): ReadonlyArray<PullRequestLabel> {
  return nodesOf(connection).flatMap((label) => {
    const name = text(label.name);
    return name === null
      ? []
      : [{ name, color: text(label.color), description: text(label.description) }];
  });
}

const GhCheckContext = Schema.Struct({
  __typename: Schema.String,
  name: OptionalText,
  status: OptionalText,
  conclusion: OptionalText,
  detailsUrl: OptionalText,
  context: OptionalText,
  state: OptionalText,
  targetUrl: OptionalText,
  description: OptionalText,
});
type GhCheckContext = typeof GhCheckContext.Type;

function toCheckStatus(raw: GhCheckContext): PullRequestCheckStatus {
  const status = raw.status?.toUpperCase();
  if (status !== undefined && status !== "COMPLETED" && status !== "") return "pending";
  switch ((raw.conclusion ?? raw.state)?.toUpperCase()) {
    case "SUCCESS":
      return "success";
    case "ACTION_REQUIRED":
      return "action-required";
    case "FAILURE":
    case "ERROR":
    case "TIMED_OUT":
    case "STARTUP_FAILURE":
      return "failure";
    case "CANCELLED":
      return "cancelled";
    case "SKIPPED":
      return "skipped";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    default:
      return "neutral";
  }
}

function toChecks(contexts: ReadonlyArray<GhCheckContext>): ReadonlyArray<PullRequestCheck> {
  return contexts.flatMap((raw) => {
    const name = text(raw.name) ?? text(raw.context);
    if (name === null) return [];
    return [
      {
        name,
        status: toCheckStatus(raw),
        description: text(raw.description),
        url: text(raw.detailsUrl) ?? text(raw.targetUrl),
      },
    ];
  });
}

function rollupPullRequestChecks(
  checks: ReadonlyArray<PullRequestCheck>,
): PullRequestChecksState | null {
  if (checks.length === 0) return null;
  if (checks.some((check) => ["failure", "cancelled", "action-required"].includes(check.status)))
    return "failing";
  if (checks.some((check) => check.status === "pending")) return "pending";
  return "passing";
}

const ACTOR_FIELDS = "__typename login avatarUrl ...on User{name}";
const REACTION_FIELDS =
  "reactionGroups{content viewerHasReacted reactors(first:10){totalCount nodes{...on User{login}...on Bot{login}...on Organization{login}...on Mannequin{login}}}}";
const CHECK_FIELDS =
  "commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){nodes{__typename ...on StatusContext{context state targetUrl description}...on CheckRun{name status conclusion detailsUrl}}}}}}}";

const GhCheckCommits = Schema.Struct({
  nodes: Schema.Array(
    Schema.NullOr(
      Schema.Struct({
        commit: Schema.Struct({
          statusCheckRollup: Schema.NullOr(Schema.Struct({ contexts: Nodes(GhCheckContext) })),
        }),
      }),
    ),
  ),
});

const checkContextsOf = (commits: typeof GhCheckCommits.Type) =>
  nodesOf(nodesOf(commits)[0]?.commit.statusCheckRollup?.contexts);

const DETAIL_QUERY = `query($owner:String!,$name:String!,$number:Int!){viewer{login}repository(owner:$owner,name:$name){nameWithOwner mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed autoMergeAllowed viewerPermission pullRequest(number:$number){number title url body state isDraft mergeable additions deletions changedFiles createdAt updatedAt mergedAt closedAt headRefName baseRefName headRefOid maintainerCanModify isCrossRepository mergeStateStatus viewerCanUpdate viewerDidAuthor viewerCanUpdateBranch headRef{id}headRepositoryOwner{__typename}headRepository{nameWithOwner viewerPermission}mergeCommit{oid}mergedBy{${ACTOR_FIELDS}}author{${ACTOR_FIELDS}}autoMergeRequest{mergeMethod}reviewRequests(first:50){nodes{requestedReviewer{__typename ...on User{login name avatarUrl}...on Bot{login avatarUrl}...on Team{combinedSlug teamName:name teamAvatarUrl:avatarUrl}}}}labels(first:100){nodes{name color description}}${CHECK_FIELDS}}}}`;

const GhRequestedReviewer = Schema.Struct({
  __typename: Schema.String,
  login: OptionalText,
  name: OptionalText,
  avatarUrl: OptionalText,
  combinedSlug: OptionalText,
  teamName: OptionalText,
  teamAvatarUrl: OptionalText,
});
const GhReviewRequests = Nodes(
  Schema.Struct({ requestedReviewer: Schema.NullOr(GhRequestedReviewer) }),
);

function toRequestedReviewers(
  connection: typeof GhReviewRequests.Type,
): ReadonlyArray<PullRequestActor> {
  return nodesOf(connection).flatMap(({ requestedReviewer: reviewer }) => {
    if (reviewer === null) return [];
    if (reviewer.__typename === "Team") {
      const login = text(reviewer.combinedSlug);
      return login === null
        ? []
        : [{ login, name: text(reviewer.teamName), avatarUrl: text(reviewer.teamAvatarUrl) }];
    }
    const login = text(reviewer.login);
    return login === null
      ? []
      : [{ login, name: text(reviewer.name), avatarUrl: text(reviewer.avatarUrl) }];
  });
}

const GhDetail = Schema.Struct({
  viewer: Schema.Struct({ login: Schema.String }),
  repository: Schema.NullOr(
    Schema.Struct({
      nameWithOwner: Schema.String,
      mergeCommitAllowed: Schema.Boolean,
      squashMergeAllowed: Schema.Boolean,
      rebaseMergeAllowed: Schema.Boolean,
      autoMergeAllowed: Schema.Boolean,
      viewerPermission: OptionalText,
      pullRequest: Schema.NullOr(
        Schema.Struct({
          number: Schema.Number,
          title: Schema.String,
          url: Schema.String,
          body: Schema.String,
          state: Schema.String,
          isDraft: Schema.Boolean,
          mergeable: OptionalText,
          additions: Schema.Number,
          deletions: Schema.Number,
          changedFiles: Schema.Number,
          createdAt: Schema.String,
          updatedAt: Schema.String,
          mergedAt: OptionalText,
          closedAt: OptionalText,
          headRefName: Schema.String,
          baseRefName: Schema.String,
          headRefOid: Schema.String,
          maintainerCanModify: Schema.Boolean,
          isCrossRepository: Schema.Boolean,
          mergeStateStatus: OptionalText,
          viewerCanUpdate: Schema.Boolean,
          viewerDidAuthor: Schema.Boolean,
          viewerCanUpdateBranch: Schema.Boolean,
          headRef: Schema.NullOr(Schema.Struct({ id: Schema.String })),
          headRepositoryOwner: Schema.NullOr(Schema.Struct({ __typename: Schema.String })),
          headRepository: Schema.NullOr(
            Schema.Struct({ nameWithOwner: Schema.String, viewerPermission: OptionalText }),
          ),
          mergeCommit: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
          mergedBy: Schema.NullOr(GhActor),
          author: Schema.NullOr(GhActor),
          autoMergeRequest: Schema.NullOr(Schema.Struct({ mergeMethod: OptionalText })),
          reviewRequests: GhReviewRequests,
          labels: Nodes(GhLabel),
          commits: GhCheckCommits,
        }),
      ),
    }),
  ),
});

function notFound(operation: string, reference: PullRequestRef): never {
  throw new PaddockGitHubError({
    operation,
    failure: "not_found",
    detail: `Pull request ${reference.repository}#${reference.number} was not found.`,
  });
}

const SUPPORTED_ACTIONS: ReadonlyArray<PullRequestAction> = [
  "merge",
  "ready",
  "draft",
  "close",
  "reopen",
  "delete-branch",
  "update-branch",
  "enable-auto-merge",
  "disable-auto-merge",
];

const GITHUB_PULL_REQUEST_CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: true,
  actions: SUPPORTED_ACTIONS,
  mergeMethods: ["merge", "squash", "rebase"],
  deleteBranch: true,
  updateMethods: ["merge", "rebase"],
  search: true,
  reactions: true,
  viewedFiles: "host",
  review: {
    inlineComment: true,
    rangeComment: true,
    reply: true,
    resolve: true,
    verdicts: ["comment", "approve", "request-changes"],
  },
  reviewers: { request: true, listCandidates: true, searchCandidates: true },
  edit: { changeRequest: true, comment: true, maintainerEdits: true },
  labels: true,
  checksAlwaysReport: true,
  mentions: true,
  referenceSigils: ["#"],
};

const canWrite = (permission: string | null | undefined) =>
  ["ADMIN", "MAINTAIN", "WRITE"].includes(permission?.toUpperCase() ?? "");

const IMMEDIATELY_MERGEABLE = new Set(["CLEAN", "HAS_HOOKS", "UNSTABLE"]);

function viewerPermissionsOf(access: {
  readonly permission: string | null | undefined;
  readonly autoMergeAllowed: boolean;
  readonly canMergeNow: boolean;
  readonly canUpdate: boolean;
  readonly didAuthor: boolean;
  readonly canUpdateBranch: boolean;
  readonly canDeleteBranch: boolean;
  readonly maintainerEdits: boolean;
}): PullRequestViewerPermissions {
  const writer = canWrite(access.permission);
  const canTriage = writer || access.permission?.toUpperCase() === "TRIAGE";
  return {
    actions: [
      ...(access.canDeleteBranch ? (["delete-branch"] as const) : []),
      ...(writer
        ? ([
            "merge",
            ...(access.autoMergeAllowed && !access.canMergeNow
              ? (["enable-auto-merge"] as const)
              : []),
            "disable-auto-merge",
          ] as const)
        : []),
      ...(access.canUpdate ? (["ready", "draft", "close", "reopen"] as const) : []),
      ...(access.canUpdateBranch ? (["update-branch"] as const) : []),
    ],
    comment: true,
    resolve: writer || access.didAuthor,
    verdicts: access.didAuthor ? ["comment"] : ["comment", "approve", "request-changes"],
    requestReviewers: writer,
    ...(access.canUpdateBranch ? { updateMethods: ["merge", "rebase"] as const } : {}),
    labels: canTriage,
    editChangeRequest: access.canUpdate,
    maintainerEdits: access.maintainerEdits,
  };
}

export async function readPullRequestDetail(
  exec: GitExec,
  cwd: string,
  reference: PullRequestRef,
): Promise<PullRequestDetail> {
  const locator = locate(reference);
  const answer = await graphQl(
    exec,
    "detail",
    cwd,
    locator,
    DETAIL_QUERY,
    { owner: locator.owner, name: locator.name, number: reference.number },
    GhDetail,
  );
  const repository = answer.repository;
  const pull = repository?.pullRequest;
  if (repository == null || pull == null) return notFound("detail", reference);
  const autoMergeMethod = toMergeMethod(pull.autoMergeRequest?.mergeMethod);
  const mergedBy = toActor(pull.mergedBy);
  return {
    provider: GITHUB_PROVIDER,
    capabilities: GITHUB_PULL_REQUEST_CAPABILITIES,
    viewerPermissions: viewerPermissionsOf({
      permission: repository.viewerPermission,
      autoMergeAllowed: repository.autoMergeAllowed,
      canMergeNow: IMMEDIATELY_MERGEABLE.has(pull.mergeStateStatus?.toUpperCase() ?? ""),
      canUpdate: pull.viewerCanUpdate,
      didAuthor: pull.viewerDidAuthor,
      canUpdateBranch: pull.viewerCanUpdateBranch,
      canDeleteBranch:
        pull.state.toUpperCase() !== "OPEN" &&
        canWrite(pull.headRepository?.viewerPermission) &&
        pull.headRef !== null,
      maintainerEdits:
        pull.state.toUpperCase() === "OPEN" &&
        pull.isCrossRepository &&
        pull.viewerDidAuthor &&
        pull.headRepositoryOwner?.__typename === "User" &&
        pull.headRepository !== null &&
        pull.headRef !== null,
    }),
    projectId: reference.projectId,
    projectTitle: repository.nameWithOwner,
    workspaceRoot: cwd,
    repository: reference.repository,
    number: pull.number,
    title: pull.title,
    body: pull.body,
    url: pull.url,
    author: toActor(pull.author),
    state: toState(pull.state, pull.mergedAt),
    isDraft: pull.isDraft,
    mergeability: toMergeability(pull.mergeable),
    additions: pull.additions,
    deletions: pull.deletions,
    changedFiles: pull.changedFiles,
    headBranch: pull.headRefName,
    headRepositoryNameWithOwner: pull.headRepository?.nameWithOwner ?? null,
    headSha: pull.headRefOid,
    baseBranch: pull.baseRefName,
    createdAt: pull.createdAt,
    updatedAt: pull.updatedAt,
    mergedAt: text(pull.mergedAt),
    ...(pull.mergeCommit === null ? {} : { mergeCommitSha: pull.mergeCommit.oid }),
    ...(mergedBy === null ? {} : { mergedBy }),
    closedAt: text(pull.closedAt),
    reviewers: toRequestedReviewers(pull.reviewRequests),
    labels: toLabels(pull.labels),
    checks: toChecks(checkContextsOf(pull.commits)),
    mergeCapabilities: {
      merge: repository.mergeCommitAllowed,
      squash: repository.squashMergeAllowed,
      rebase: repository.rebaseMergeAllowed,
    },
    viewer: answer.viewer.login,
    autoMergeEnabled: pull.autoMergeRequest !== null,
    ...(autoMergeMethod === undefined ? {} : { autoMergeMethod }),
    maintainerCanModify: pull.maintainerCanModify,
  };
}

export function pullRequestSummaryOf(detail: PullRequestDetail): PullRequestSummary {
  return {
    provider: detail.provider,
    projectId: detail.projectId,
    repository: detail.repository,
    number: detail.number,
    title: detail.title,
    url: detail.url,
    state: detail.state,
    isDraft: detail.isDraft,
    headBranch: detail.headBranch,
    baseBranch: detail.baseBranch,
    closedAt: detail.closedAt,
    mergedAt: detail.mergedAt,
    updatedAt: detail.updatedAt,
    author: detail.author,
    additions: detail.additions,
    deletions: detail.deletions,
    changedFiles: detail.changedFiles,
    checksState: rollupPullRequestChecks(detail.checks),
    mergeability: detail.mergeability,
    ...(detail.headSha === undefined ? {} : { headSha: detail.headSha }),
    ...(detail.autoMergeEnabled === undefined ? {} : { autoMergeEnabled: detail.autoMergeEnabled }),
    ...(detail.autoMergeMethod === undefined ? {} : { autoMergeMethod: detail.autoMergeMethod }),
  };
}

const CHECKS_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){state mergedAt ${CHECK_FIELDS}}}}`;

const GhChecks = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(
        Schema.Struct({ state: Schema.String, mergedAt: OptionalText, commits: GhCheckCommits }),
      ),
    }),
  ),
});

export async function readPullRequestChecks(
  exec: GitExec,
  cwd: string,
  reference: PullRequestRef,
  observedAt: number,
): Promise<PullRequestChecks> {
  const locator = locate(reference);
  const answer = await graphQl(
    exec,
    "checks",
    cwd,
    locator,
    CHECKS_QUERY,
    { owner: locator.owner, name: locator.name, number: reference.number },
    GhChecks,
  );
  const pull = answer.repository?.pullRequest;
  if (pull == null) return notFound("checks", reference);
  return {
    observedAt,
    state: toState(pull.state, pull.mergedAt),
    checks: toChecks(checkContextsOf(pull.commits)),
  };
}

const PREVIEW_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){number title url state isDraft createdAt updatedAt mergedAt author{${ACTOR_FIELDS}}}}}`;

const GhPreview = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(
        Schema.Struct({
          number: Schema.Number,
          title: Schema.String,
          url: Schema.String,
          state: Schema.String,
          isDraft: Schema.Boolean,
          createdAt: Schema.String,
          updatedAt: Schema.String,
          mergedAt: OptionalText,
          author: Schema.NullOr(GhActor),
        }),
      ),
    }),
  ),
});

export async function readPullRequestPreview(
  exec: GitExec,
  cwd: string,
  reference: PullRequestRef,
  observedAt: number,
): Promise<PullRequestPreview> {
  const locator = locate(reference);
  const answer = await graphQl(
    exec,
    "preview",
    cwd,
    locator,
    PREVIEW_QUERY,
    { owner: locator.owner, name: locator.name, number: reference.number },
    GhPreview,
  );
  const pull = answer.repository?.pullRequest;
  if (pull == null) return notFound("preview", reference);
  return {
    projectId: reference.projectId,
    repository: reference.repository,
    number: pull.number,
    title: pull.title,
    url: pull.url,
    author: toActor(pull.author),
    state: toState(pull.state, pull.mergedAt),
    isDraft: pull.isDraft,
    createdAt: pull.createdAt,
    updatedAt: pull.updatedAt,
    observedAt,
  };
}

const THREAD_COMMENT_FIELDS = `id author{${ACTOR_FIELDS}}body createdAt lastEditedAt url isMinimized viewerCanUpdate pullRequestReview{url}${REACTION_FIELDS}`;

const GhThreadComment = Schema.Struct({
  id: Schema.String,
  author: Schema.NullOr(GhActor),
  body: Schema.String,
  createdAt: Schema.String,
  lastEditedAt: OptionalText,
  url: OptionalText,
  isMinimized: Schema.Boolean,
  viewerCanUpdate: Schema.Boolean,
  pullRequestReview: Schema.NullOr(Schema.Struct({ url: OptionalText })),
  reactionGroups: ReactionGroups,
});
type GhThreadComment = typeof GhThreadComment.Type;

const GhThreadComments = Schema.Struct({
  totalCount: Schema.optional(Schema.Number),
  pageInfo: PageInfo,
  nodes: Schema.Array(Schema.NullOr(GhThreadComment)),
});

function toThreadComments(
  comments: ReadonlyArray<GhThreadComment>,
  viewer: string | null,
): ReadonlyArray<PullRequestThreadComment> {
  return comments
    .filter((comment) => !comment.isMinimized)
    .map((comment) => ({
      id: comment.id,
      author: toActor(comment.author),
      body: comment.body,
      createdAt: comment.createdAt,
      editedAt: text(comment.lastEditedAt),
      url: text(comment.url),
      reviewUrl: text(comment.pullRequestReview?.url),
      reactions: toReactions(comment.reactionGroups, viewer),
      canEdit: comment.viewerCanUpdate,
    }));
}

const ACTIVITY_QUERY = `query($owner:String!,$name:String!,$number:Int!){viewer{login}repository(owner:$owner,name:$name){pullRequest(number:$number){author{${ACTOR_FIELDS}}${REACTION_FIELDS} reviewRequests(first:50){nodes{requestedReviewer{__typename ...on User{login name avatarUrl}...on Bot{login avatarUrl}...on Team{combinedSlug teamName:name teamAvatarUrl:avatarUrl}}}}comments(last:50){totalCount pageInfo{hasPreviousPage}nodes{id body createdAt lastEditedAt url isMinimized viewerCanUpdate author{${ACTOR_FIELDS}}${REACTION_FIELDS}}}reviews(last:40){totalCount pageInfo{hasPreviousPage}nodes{id body state submittedAt lastEditedAt url isMinimized viewerCanUpdate author{${ACTOR_FIELDS}}${REACTION_FIELDS}}}reviewThreads(first:60){pageInfo{hasNextPage}nodes{id isResolved isOutdated path line diffSide viewerCanResolve viewerCanUnresolve comments(first:5){totalCount pageInfo{hasNextPage endCursor}nodes{${THREAD_COMMENT_FIELDS}}}}}commits(last:60){nodes{commit{oid messageHeadline committedDate authors(first:3){nodes{name avatarUrl user{login}}}}}}}}}`;

const GhRemark = {
  id: Schema.String,
  body: Schema.String,
  lastEditedAt: OptionalText,
  url: OptionalText,
  isMinimized: Schema.Boolean,
  viewerCanUpdate: Schema.Boolean,
  author: Schema.NullOr(GhActor),
  reactionGroups: ReactionGroups,
};

const GhActivity = Schema.Struct({
  viewer: Schema.Struct({ login: Schema.String }),
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(
        Schema.Struct({
          author: Schema.NullOr(GhActor),
          reactionGroups: ReactionGroups,
          reviewRequests: GhReviewRequests,
          comments: Schema.Struct({
            totalCount: Schema.Number,
            pageInfo: PageInfo,
            nodes: Schema.Array(
              Schema.NullOr(Schema.Struct({ ...GhRemark, createdAt: Schema.String })),
            ),
          }),
          reviews: Schema.Struct({
            totalCount: Schema.Number,
            pageInfo: PageInfo,
            nodes: Schema.Array(
              Schema.NullOr(
                Schema.Struct({ ...GhRemark, state: Schema.String, submittedAt: OptionalText }),
              ),
            ),
          }),
          reviewThreads: Schema.Struct({
            pageInfo: PageInfo,
            nodes: Schema.Array(
              Schema.NullOr(
                Schema.Struct({
                  id: Schema.String,
                  isResolved: Schema.Boolean,
                  isOutdated: Schema.Boolean,
                  path: Schema.String,
                  line: Schema.NullOr(Schema.Number),
                  diffSide: Schema.String,
                  viewerCanResolve: Schema.Boolean,
                  viewerCanUnresolve: Schema.Boolean,
                  comments: GhThreadComments,
                }),
              ),
            ),
          }),
          commits: Nodes(
            Schema.Struct({
              commit: Schema.Struct({
                oid: Schema.String,
                messageHeadline: Schema.String,
                committedDate: Schema.String,
                authors: Nodes(
                  Schema.Struct({
                    name: OptionalText,
                    avatarUrl: OptionalText,
                    user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
                  }),
                ),
              }),
            }),
          ),
        }),
      ),
    }),
  ),
});

const REVIEW_VERDICT_STATES = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);

export async function readPullRequestActivity(
  exec: GitExec,
  cwd: string,
  reference: PullRequestRef,
): Promise<PullRequestActivity> {
  const locator = locate(reference);
  const answer = await graphQl(
    exec,
    "activity",
    cwd,
    locator,
    ACTIVITY_QUERY,
    { owner: locator.owner, name: locator.name, number: reference.number },
    GhActivity,
  );
  const pull = answer.repository?.pullRequest;
  if (pull == null) return notFound("activity", reference);
  const viewer = answer.viewer.login;
  const issueComments = nodesOf(pull.comments)
    .filter((comment) => !comment.isMinimized)
    .map((comment): PullRequestComment => ({
      id: comment.id,
      kind: "issue-comment",
      author: toActor(comment.author),
      body: comment.body,
      createdAt: comment.createdAt,
      editedAt: text(comment.lastEditedAt),
      url: text(comment.url),
      path: null,
      reviewState: null,
      reactions: toReactions(comment.reactionGroups, viewer),
      canEdit: comment.viewerCanUpdate,
    }));
  const reviews = nodesOf(pull.reviews).flatMap((review): ReadonlyArray<PullRequestComment> => {
    const submittedAt = text(review.submittedAt);
    const state = text(review.state);
    if (
      review.isMinimized ||
      submittedAt === null ||
      (review.body.trim().length === 0 && !REVIEW_VERDICT_STATES.has(state ?? ""))
    ) {
      return [];
    }
    return [
      {
        id: review.id,
        kind: "review",
        author: toActor(review.author),
        body: review.body,
        createdAt: submittedAt,
        editedAt: text(review.lastEditedAt),
        url: text(review.url),
        path: null,
        reviewState: state,
        reactions: toReactions(review.reactionGroups, viewer),
        canEdit: review.viewerCanUpdate,
      },
    ];
  });
  const comments = [...issueComments, ...reviews].sort((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  );
  const commentsTruncated =
    pull.comments.pageInfo.hasPreviousPage === true ||
    pull.reviews.pageInfo.hasPreviousPage === true;
  const reviewThreads = nodesOf(pull.reviewThreads).flatMap(
    (thread): ReadonlyArray<PullRequestReviewThread> => {
      if (thread.path.length === 0) return [];
      const cursor = text(thread.comments.pageInfo.endCursor);
      return [
        {
          id: thread.id,
          path: thread.path,
          line: thread.line !== null && thread.line > 0 ? thread.line : null,
          side: thread.diffSide.toUpperCase() === "LEFT" ? "left" : "right",
          isResolved: thread.isResolved,
          isOutdated: thread.isOutdated,
          comments: toThreadComments(nodesOf(thread.comments), viewer),
          ...(thread.comments.totalCount === undefined
            ? {}
            : { commentCount: thread.comments.totalCount }),
          ...(thread.comments.pageInfo.hasNextPage === true && cursor !== null
            ? { nextCommentsCursor: cursor }
            : {}),
          canResolve: thread.isResolved ? thread.viewerCanUnresolve : thread.viewerCanResolve,
        },
      ];
    },
  );
  return {
    author: toActor(pull.author),
    reviewers: toRequestedReviewers(pull.reviewRequests),
    comments,
    commentCount: commentsTruncated
      ? pull.comments.totalCount + pull.reviews.totalCount
      : comments.length,
    commentsTruncated,
    reviewThreadsTruncated: pull.reviewThreads.pageInfo.hasNextPage === true,
    reviewThreads,
    commits: nodesOf(pull.commits).map(({ commit }) => ({
      oid: commit.oid,
      messageHeadline: commit.messageHeadline,
      committedDate: commit.committedDate,
      authors: nodesOf(commit.authors).flatMap((author) => {
        const login = text(author.user?.login) ?? text(author.name);
        return login === null
          ? []
          : [{ login, name: text(author.name), avatarUrl: text(author.avatarUrl) }];
      }),
    })),
    reactions: toReactions(pull.reactionGroups, viewer),
  };
}

const THREAD_COMMENTS_QUERY = `query($threadId:ID!,$after:String){viewer{login}node(id:$threadId){...on PullRequestReviewThread{comments(first:100,after:$after){pageInfo{hasNextPage endCursor}nodes{${THREAD_COMMENT_FIELDS}}}}}}`;

const GhThreadCommentsPage = Schema.Struct({
  viewer: Schema.Struct({ login: Schema.String }),
  node: Schema.NullOr(Schema.Struct({ comments: Schema.optional(GhThreadComments) })),
});

export async function readPullRequestThreadComments(
  exec: GitExec,
  cwd: string,
  input: PullRequestThreadCommentsInput,
): Promise<PullRequestThreadCommentsResult> {
  const locator = locate(input);
  const answer = await graphQl(
    exec,
    "threadComments",
    cwd,
    locator,
    THREAD_COMMENTS_QUERY,
    { threadId: input.threadId, after: input.cursor },
    GhThreadCommentsPage,
  );
  const page = answer.node?.comments;
  if (page === undefined) {
    throw new PaddockGitHubError({
      operation: "threadComments",
      failure: "not_found",
      detail: "The review thread was not found.",
    });
  }
  const all = nodesOf(page);
  const comments = toThreadComments(all, answer.viewer.login);
  const cursor = text(page.pageInfo.endCursor);
  return {
    comments,
    nextCursor: page.pageInfo.hasNextPage === true ? cursor : null,
    ...(all.length > comments.length ? { hiddenCount: all.length - comments.length } : {}),
  };
}

function diffSections(patch: string): ReadonlyArray<string> {
  const starts = [...patch.matchAll(/^diff --git /gm)].map((match) => match.index);
  return starts.map((start, index) => patch.slice(start, starts[index + 1] ?? patch.length));
}

function keepWithinLimit(sections: ReadonlyArray<string>): {
  readonly patch: string;
  readonly cut: boolean;
} {
  let patch = "";
  for (const section of sections) {
    if (patch.length + section.length > MAX_DIFF_CHARS) return { patch, cut: true };
    patch += section;
  }
  return { patch, cut: false };
}

const GhChangedFile = Schema.Struct({
  filename: Schema.String,
  previous_filename: Schema.optional(Schema.String),
  status: Schema.String,
  additions: Schema.Number,
  deletions: Schema.Number,
  patch: Schema.optional(Schema.String),
});
type GhChangedFile = typeof GhChangedFile.Type;
const GhChangedFiles = Schema.Array(GhChangedFile);
const GhCommitFiles = Schema.Struct({ files: Schema.optional(GhChangedFiles) });

function fileSection(file: GhChangedFile & { readonly patch: string }): string {
  const oldPath = file.previous_filename ?? file.filename;
  const header = [`diff --git a/${oldPath} b/${file.filename}`];
  if (file.status === "renamed")
    header.push(`rename from ${oldPath}`, `rename to ${file.filename}`);
  header.push(
    file.status === "added" ? "--- /dev/null" : `--- a/${oldPath}`,
    file.status === "removed" ? "+++ /dev/null" : `+++ b/${file.filename}`,
  );
  return `${header.join("\n")}\n${file.patch.endsWith("\n") ? file.patch : `${file.patch}\n`}`;
}

function filesDiff(
  files: ReadonlyArray<GhChangedFile>,
  nextCursor: string | null,
): PullRequestDiffResult {
  const omitted = files.filter((file) => file.patch === undefined);
  const { patch, cut } = keepWithinLimit(
    files.flatMap((file) =>
      file.patch === undefined ? [] : [fileSection({ ...file, patch: file.patch })],
    ),
  );
  return {
    patch,
    truncated: cut || omitted.length > 0,
    nextCursor,
    ...(omitted.length === 0
      ? {}
      : {
          omittedFileStats: omitted.map((file) => ({
            path: file.filename,
            additions: file.additions,
            deletions: file.deletions,
          })),
        }),
  };
}

const FILES_PAGE_SIZE = 50;
const FILES_PAGE_LIMIT = 60;

function readFilesPage(
  exec: GitExec,
  cwd: string,
  locator: Locator,
  number: number,
  page: number,
): Promise<ReadonlyArray<GhChangedFile>> {
  return rest(
    exec,
    "diff",
    cwd,
    locator,
    { path: `${repoPath(locator)}/pulls/${number}/files?per_page=${FILES_PAGE_SIZE}&page=${page}` },
    GhChangedFiles,
  );
}

async function readChangedFile(
  exec: GitExec,
  cwd: string,
  locator: Locator,
  input: PullRequestDiffInput & { readonly path: string },
): Promise<PullRequestDiffResult> {
  const matches = (file: GhChangedFile) =>
    file.filename === input.path || file.previous_filename === input.path;
  if (input.commit !== undefined) {
    const commit = await rest(
      exec,
      "diff",
      cwd,
      locator,
      { path: `${repoPath(locator)}/commits/${encodeURIComponent(input.commit)}` },
      GhCommitFiles,
    );
    return filesDiff((commit.files ?? []).filter(matches), null);
  }
  for (let page = 1; page <= FILES_PAGE_LIMIT; page += 1) {
    const files = await readFilesPage(exec, cwd, locator, input.number, page);
    const file = files.find(matches);
    if (file !== undefined) return filesDiff([file], null);
    if (files.length < FILES_PAGE_SIZE) break;
  }
  return { patch: "", truncated: false, nextCursor: null };
}

const DIFF_REFUSED = /HTTP 406|too_large|maximum number of files|diff is taking too long/i;

export async function readPullRequestDiff(
  exec: GitExec,
  cwd: string,
  input: PullRequestDiffInput,
): Promise<PullRequestDiffResult> {
  const locator = locate(input);
  if (input.path !== undefined) {
    return readChangedFile(exec, cwd, locator, { ...input, path: input.path });
  }
  if (input.cursor !== undefined && input.commit === undefined) {
    const page = Number(input.cursor);
    const files = await readFilesPage(exec, cwd, locator, input.number, page);
    return filesDiff(
      files,
      files.length === FILES_PAGE_SIZE && page < FILES_PAGE_LIMIT ? String(page + 1) : null,
    );
  }
  const path =
    input.commit === undefined
      ? `${repoPath(locator)}/pulls/${input.number}`
      : `${repoPath(locator)}/commits/${encodeURIComponent(input.commit)}`;
  const output = await runGhOutput(
    exec,
    "diff",
    cwd,
    ["api", ...hostnameArgs(locator), "-H", "Accept: application/vnd.github.diff", path],
    { timeoutSeconds: 120 },
  ).catch((cause: unknown) => {
    if (
      input.commit === undefined &&
      isPaddockGitHubError(cause) &&
      cause.failure === "command_failed" &&
      DIFF_REFUSED.test(cause.detail)
    ) {
      return null;
    }
    throw cause;
  });
  if (output === null) {
    const files = await readFilesPage(exec, cwd, locator, input.number, 1);
    return filesDiff(files, files.length === FILES_PAGE_SIZE ? "2" : null);
  }
  const sections = diffSections(output.stdout);
  if (sections.length === 0) {
    return { patch: output.stdout, truncated: output.truncated, nextCursor: null };
  }
  const { patch, cut } = keepWithinLimit(output.truncated ? sections.slice(0, -1) : sections);
  return { patch, truncated: cut || output.truncated, nextCursor: null };
}

const REVISIONS_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){baseRefOid headRefOid}}}`;
const COMMIT_PARENT_QUERY = `query($owner:String!,$name:String!,$oid:GitObjectID!){repository(owner:$owner,name:$name){object(oid:$oid){...on Commit{oid parents(first:1){nodes{oid}}}}}}`;

const GhRevisions = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(
        Schema.Struct({ baseRefOid: Schema.String, headRefOid: Schema.String }),
      ),
    }),
  ),
});
const GhCommitParent = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      object: Schema.NullOr(
        Schema.Struct({
          oid: Schema.optional(Schema.String),
          parents: Schema.optional(Nodes(Schema.Struct({ oid: Schema.String }))),
        }),
      ),
    }),
  ),
});
const GhCompare = Schema.Struct({ merge_base_commit: Schema.Struct({ sha: Schema.String }) });

async function diffRevisions(
  exec: GitExec,
  cwd: string,
  locator: Locator,
  input: PullRequestDiffFileContentsInput,
): Promise<{ readonly old: string | null; readonly new: string }> {
  const variables = { owner: locator.owner, name: locator.name };
  if (input.commit !== undefined) {
    const answer = await graphQl(
      exec,
      "diffFileContents",
      cwd,
      locator,
      COMMIT_PARENT_QUERY,
      { ...variables, oid: input.commit },
      GhCommitParent,
    );
    const commit = answer.repository?.object;
    if (commit?.oid === undefined) return notFound("diffFileContents", input);
    return { old: nodesOf(commit.parents)[0]?.oid ?? null, new: commit.oid };
  }
  const answer = await graphQl(
    exec,
    "diffFileContents",
    cwd,
    locator,
    REVISIONS_QUERY,
    { ...variables, number: input.number },
    GhRevisions,
  );
  const pull = answer.repository?.pullRequest;
  if (pull == null) return notFound("diffFileContents", input);
  const compare = await rest(
    exec,
    "diffFileContents",
    cwd,
    locator,
    { path: `${repoPath(locator)}/compare/${pull.baseRefOid}...${pull.headRefOid}` },
    GhCompare,
  );
  return { old: compare.merge_base_commit.sha, new: pull.headRefOid };
}

function readFileAt(
  exec: GitExec,
  cwd: string,
  locator: Locator,
  path: string,
  revision: string,
): Promise<string> {
  return runGh(exec, "diffFileContents", cwd, [
    "api",
    ...hostnameArgs(locator),
    "-H",
    "Accept: application/vnd.github.raw",
    `${repoPath(locator)}/contents/${encodePath(path)}?ref=${encodeURIComponent(revision)}`,
  ]);
}

export async function readPullRequestDiffFileContents(
  exec: GitExec,
  cwd: string,
  input: PullRequestDiffFileContentsInput,
): Promise<PullRequestDiffFileContentsResult> {
  const locator = locate(input);
  const revisions = await diffRevisions(exec, cwd, locator, input);
  const [oldContents, newContents] = await Promise.all([
    input.changeType === "new" || revisions.old === null
      ? ""
      : readFileAt(exec, cwd, locator, input.oldPath, revisions.old),
    input.changeType === "deleted"
      ? ""
      : readFileAt(exec, cwd, locator, input.newPath, revisions.new),
  ]);
  return { oldContents, newContents };
}

const FILES_VIEWED_PAGES = 10;
const FILES_VIEWED_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){files(first:100,after:$after){pageInfo{hasNextPage endCursor}nodes{path viewerViewedState}}}}}`;

const GhFilesViewed = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(
        Schema.Struct({
          files: Schema.NullOr(
            Schema.Struct({
              pageInfo: PageInfo,
              nodes: Schema.Array(
                Schema.NullOr(
                  Schema.Struct({ path: Schema.String, viewerViewedState: Schema.String }),
                ),
              ),
            }),
          ),
        }),
      ),
    }),
  ),
});

function toViewedState(state: string): PullRequestFileViewedState {
  switch (state.toUpperCase()) {
    case "VIEWED":
      return "viewed";
    case "DISMISSED":
      return "dismissed";
    default:
      return "unviewed";
  }
}

export async function readPullRequestFilesViewed(
  exec: GitExec,
  cwd: string,
  reference: PullRequestRef,
): Promise<PullRequestFilesViewedResult> {
  const locator = locate(reference);
  const files: Array<PullRequestFilesViewedResult["files"][number]> = [];
  let after: string | null = null;
  for (let page = 0; page < FILES_VIEWED_PAGES; page += 1) {
    const answer: typeof GhFilesViewed.Type = await graphQl(
      exec,
      "filesViewed",
      cwd,
      locator,
      FILES_VIEWED_QUERY,
      { owner: locator.owner, name: locator.name, number: reference.number, after },
      GhFilesViewed,
    );
    const pull = answer.repository?.pullRequest;
    if (pull == null) return notFound("filesViewed", reference);
    for (const file of nodesOf(pull.files)) {
      if (file.path.length > 0) {
        files.push({ path: file.path, state: toViewedState(file.viewerViewedState) });
      }
    }
    after = text(pull.files?.pageInfo.endCursor);
    if (pull.files?.pageInfo.hasNextPage !== true || after === null) {
      return { files, truncated: false };
    }
  }
  return { files, truncated: true };
}

const NODE_ID_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){id}}}`;
const GhNodeId = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({ pullRequest: Schema.NullOr(Schema.Struct({ id: Schema.String })) }),
  ),
});

async function pullRequestNodeId(
  exec: GitExec,
  cwd: string,
  locator: Locator,
  reference: PullRequestRef,
  operation: string,
): Promise<string> {
  const answer = await graphQl(
    exec,
    operation,
    cwd,
    locator,
    NODE_ID_QUERY,
    { owner: locator.owner, name: locator.name, number: reference.number },
    GhNodeId,
  );
  return answer.repository?.pullRequest?.id ?? notFound(operation, reference);
}

const Mutated = Schema.Unknown;

export async function setPullRequestFilesViewed(
  exec: GitExec,
  cwd: string,
  input: PullRequestSetFilesViewedInput,
): Promise<void> {
  if (input.files.length === 0) return;
  const locator = locate(input);
  const pullRequestId = await pullRequestNodeId(exec, cwd, locator, input, "setFilesViewed");
  const declarations = input.files.map((_, index) => `$p${index}:String!`).join(",");
  const fields = input.files
    .map(
      (file, index) =>
        `f${index}:${file.viewed ? "markFileAsViewed" : "unmarkFileAsViewed"}(input:{pullRequestId:$id,path:$p${index}}){clientMutationId}`,
    )
    .join(" ");
  const variables: Record<string, unknown> = { id: pullRequestId };
  input.files.forEach((file, index) => {
    variables[`p${index}`] = file.path;
  });
  await graphQl(
    exec,
    "setFilesViewed",
    cwd,
    locator,
    `mutation($id:ID!,${declarations}){${fields}}`,
    variables,
    Mutated,
  );
}

const LABEL_CANDIDATES_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){labels(first:100,orderBy:{field:NAME,direction:ASC}){pageInfo{hasNextPage}nodes{name color description}}pullRequest(number:$number){labels(first:100){nodes{name}}}}}`;

const GhLabelCandidates = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      labels: Schema.NullOr(
        Schema.Struct({ pageInfo: PageInfo, nodes: Schema.Array(Schema.NullOr(GhLabel)) }),
      ),
      pullRequest: Schema.NullOr(
        Schema.Struct({ labels: Nodes(Schema.Struct({ name: Schema.String })) }),
      ),
    }),
  ),
});

export async function readPullRequestLabelCandidates(
  exec: GitExec,
  cwd: string,
  reference: PullRequestRef,
): Promise<PullRequestLabelCandidateList> {
  const locator = locate(reference);
  const answer = await graphQl(
    exec,
    "labelCandidates",
    cwd,
    locator,
    LABEL_CANDIDATES_QUERY,
    { owner: locator.owner, name: locator.name, number: reference.number },
    GhLabelCandidates,
  );
  const repository = answer.repository;
  if (repository?.pullRequest == null) return notFound("labelCandidates", reference);
  const applied = new Set(nodesOf(repository.pullRequest.labels).map((label) => label.name));
  return {
    candidates: toLabels(repository.labels).map((label) => ({
      ...label,
      description: label.description ?? null,
      isApplied: applied.has(label.name),
    })),
    truncated: repository.labels?.pageInfo.hasNextPage === true,
  };
}

export async function setPullRequestLabels(
  exec: GitExec,
  cwd: string,
  input: PullRequestLabelChangeInput,
): Promise<void> {
  const locator = locate(input);
  const labelsPath = `${repoPath(locator)}/issues/${input.number}/labels`;
  if (input.applied) {
    await rest(
      exec,
      "setLabels",
      cwd,
      locator,
      { path: labelsPath, method: "POST", body: { labels: input.labels } },
      Mutated,
    );
    return;
  }
  for (const label of input.labels) {
    await rest(
      exec,
      "setLabels",
      cwd,
      locator,
      { path: `${labelsPath}/${encodeURIComponent(label)}`, method: "DELETE" },
      Mutated,
    );
  }
}

const REVIEWER_CANDIDATES_QUERY = `query($owner:String!,$name:String!,$number:Int!,$query:String){repository(owner:$owner,name:$name){assignableUsers(first:100,query:$query){pageInfo{hasNextPage}nodes{login name avatarUrl}}pullRequest(number:$number){author{login}reviewRequests(first:100){nodes{requestedReviewer{__typename ...on User{login}}}}}}}`;

const GhReviewerCandidates = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      assignableUsers: Schema.Struct({
        pageInfo: PageInfo,
        nodes: Schema.Array(
          Schema.NullOr(
            Schema.Struct({ login: Schema.String, name: OptionalText, avatarUrl: OptionalText }),
          ),
        ),
      }),
      pullRequest: Schema.NullOr(
        Schema.Struct({
          author: Schema.NullOr(Schema.Struct({ login: Schema.String })),
          reviewRequests: Nodes(
            Schema.Struct({
              requestedReviewer: Schema.NullOr(
                Schema.Struct({ __typename: Schema.String, login: OptionalText }),
              ),
            }),
          ),
        }),
      ),
    }),
  ),
});

export async function readPullRequestReviewerCandidates(
  exec: GitExec,
  cwd: string,
  input: PullRequestReviewerCandidatesInput,
): Promise<PullRequestReviewerCandidateList> {
  const locator = locate(input);
  const answer = await graphQl(
    exec,
    "reviewerCandidates",
    cwd,
    locator,
    REVIEWER_CANDIDATES_QUERY,
    {
      owner: locator.owner,
      name: locator.name,
      number: input.number,
      query: input.query ?? null,
    },
    GhReviewerCandidates,
  );
  const repository = answer.repository;
  const pull = repository?.pullRequest;
  if (repository == null || pull == null) return notFound("reviewerCandidates", input);
  const author = pull.author?.login.toLowerCase();
  const requested = new Set(
    nodesOf(pull.reviewRequests).flatMap(
      ({ requestedReviewer }) => text(requestedReviewer?.login)?.toLowerCase() ?? [],
    ),
  );
  const candidates = nodesOf(repository.assignableUsers)
    .filter((user) => user.login.toLowerCase() !== author)
    .map((user) => ({
      id: user.login,
      kind: "user" as const,
      login: user.login,
      name: text(user.name),
      avatarUrl: text(user.avatarUrl),
      isRequested: requested.has(user.login.toLowerCase()),
    }))
    .sort((left, right) => Number(right.isRequested) - Number(left.isRequested));
  return { candidates, truncated: repository.assignableUsers.pageInfo.hasNextPage === true };
}

export async function requestPullRequestReviewers(
  exec: GitExec,
  cwd: string,
  input: PullRequestReviewerRequestInput,
): Promise<void> {
  const locator = locate(input);
  const reviewers = input.reviewers.filter((reviewer) => reviewer.kind === "user");
  const teams = input.reviewers.filter((reviewer) => reviewer.kind === "team");
  await rest(
    exec,
    "requestReviewers",
    cwd,
    locator,
    {
      path: `${repoPath(locator)}/pulls/${input.number}/requested_reviewers`,
      method: input.requested ? "POST" : "DELETE",
      body: {
        reviewers: reviewers.map((reviewer) => reviewer.id),
        team_reviewers: teams.map((team) => team.id.split("/").pop() ?? team.id),
      },
    },
    Mutated,
  );
}

export async function setPullRequestReaction(
  exec: GitExec,
  cwd: string,
  input: PullRequestReactionInput,
): Promise<void> {
  const locator = locate(input);
  const subjectId =
    input.subjectId ?? (await pullRequestNodeId(exec, cwd, locator, input, "setReaction"));
  const mutation = input.reacted ? "addReaction" : "removeReaction";
  await graphQl(
    exec,
    "setReaction",
    cwd,
    locator,
    `mutation($subjectId:ID!,$content:ReactionContent!){${mutation}(input:{subjectId:$subjectId,content:$content}){clientMutationId}}`,
    { subjectId, content: GITHUB_BY_REACTION[input.content] },
    Mutated,
  );
}

export async function commentOnPullRequest(
  exec: GitExec,
  cwd: string,
  input: PullRequestCommentInput,
): Promise<void> {
  const locator = locate(input);
  await rest(
    exec,
    "comment",
    cwd,
    locator,
    {
      path: `${repoPath(locator)}/issues/${input.number}/comments`,
      method: "POST",
      body: { body: input.body },
    },
    Mutated,
  );
}

export async function updatePullRequestComment(
  exec: GitExec,
  cwd: string,
  input: PullRequestCommentUpdateInput,
): Promise<void> {
  const locator = locate(input);
  const query =
    input.kind === "issue-comment"
      ? "mutation($id:ID!,$body:String!){updateIssueComment(input:{id:$id,body:$body}){clientMutationId}}"
      : "mutation($id:ID!,$body:String!){updatePullRequestReviewComment(input:{pullRequestReviewCommentId:$id,body:$body}){clientMutationId}}";
  await graphQl(
    exec,
    "updateComment",
    cwd,
    locator,
    query,
    { id: input.commentId, body: input.body },
    Mutated,
  );
}

export async function updatePullRequest(
  exec: GitExec,
  cwd: string,
  input: PullRequestUpdateInput,
): Promise<void> {
  const locator = locate(input);
  await rest(
    exec,
    "update",
    cwd,
    locator,
    {
      path: `${repoPath(locator)}/pulls/${input.number}`,
      method: "PATCH",
      body: {
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.body === undefined ? {} : { body: input.body }),
        ...(input.maintainerCanModify === undefined
          ? {}
          : { maintainer_can_modify: input.maintainerCanModify }),
      },
    },
    Mutated,
  );
}

function reviewPosition(position: PullRequestReviewPosition): {
  readonly line: number;
  readonly side: "LEFT" | "RIGHT";
} {
  switch (position.kind) {
    case "added":
      return { line: position.newLine, side: "RIGHT" };
    case "deleted":
      return { line: position.oldLine, side: "LEFT" };
    case "context":
      return position.side === "left"
        ? { line: position.oldLine, side: "LEFT" }
        : { line: position.newLine, side: "RIGHT" };
  }
}

const REVIEW_EVENTS = {
  comment: "COMMENT",
  approve: "APPROVE",
  "request-changes": "REQUEST_CHANGES",
} as const;

export async function submitPullRequestReview(
  exec: GitExec,
  cwd: string,
  input: PullRequestSubmitReviewInput,
): Promise<void> {
  const locator = locate(input);
  await rest(
    exec,
    "submitReview",
    cwd,
    locator,
    {
      path: `${repoPath(locator)}/pulls/${input.number}/reviews`,
      method: "POST",
      body: {
        ...(input.expectedHeadSha === undefined ? {} : { commit_id: input.expectedHeadSha }),
        event: REVIEW_EVENTS[input.verdict],
        body: input.body,
        comments: input.comments.map((comment) => {
          const end = reviewPosition(comment.position);
          const start =
            comment.startPosition === undefined ? null : reviewPosition(comment.startPosition);
          const ranged = start !== null && (start.line !== end.line || start.side !== end.side);
          return {
            path: comment.path,
            ...(ranged ? { start_line: start.line, start_side: start.side } : {}),
            ...end,
            body: comment.body,
          };
        }),
      },
    },
    Mutated,
  );
}

export async function replyToPullRequestThread(
  exec: GitExec,
  cwd: string,
  input: PullRequestThreadReplyInput,
): Promise<void> {
  const locator = locate(input);
  await graphQl(
    exec,
    "replyToThread",
    cwd,
    locator,
    "mutation($threadId:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$threadId,body:$body}){clientMutationId}}",
    { threadId: input.threadId, body: input.body },
    Mutated,
  );
}

export async function setPullRequestThreadResolution(
  exec: GitExec,
  cwd: string,
  input: PullRequestThreadResolutionInput,
): Promise<void> {
  const locator = locate(input);
  const mutation = input.resolved ? "resolveReviewThread" : "unresolveReviewThread";
  await graphQl(
    exec,
    "setThreadResolution",
    cwd,
    locator,
    `mutation($threadId:ID!){${mutation}(input:{threadId:$threadId}){clientMutationId}}`,
    { threadId: input.threadId },
    Mutated,
  );
}

const MERGE_FLAGS: Readonly<Record<PullRequestMergeMethod, string | null>> = {
  merge: "--merge",
  squash: "--squash",
  rebase: "--rebase",
  "fast-forward": null,
};

function mergeFlag(method: PullRequestMergeMethod | undefined): string {
  const flag = MERGE_FLAGS[method ?? "merge"];
  if (flag === null) {
    throw new PaddockGitHubError({
      operation: "runAction",
      failure: "unsupported",
      detail: "GitHub has no fast-forward merge.",
    });
  }
  return flag;
}

const GhHeadBranch = Schema.Struct({
  headRefName: Schema.String,
  headRepository: Schema.NullOr(Schema.Struct({ name: Schema.String })),
  headRepositoryOwner: Schema.NullOr(Schema.Struct({ login: Schema.String })),
});

const decodeHeadBranch = Schema.decodeUnknownSync(GhHeadBranch);

async function deleteHeadBranch(exec: GitExec, cwd: string, locator: Locator, number: number) {
  const stdout = await runGh(exec, "runAction", cwd, [
    "pr",
    "view",
    String(number),
    "-R",
    repoFlag(locator),
    "--json",
    "headRefName,headRepository,headRepositoryOwner",
  ]);
  const head = decodeHeadBranch(JSON.parse(stdout));
  if (head.headRepository === null || head.headRepositoryOwner === null) {
    throw new PaddockGitHubError({
      operation: "runAction",
      failure: "not_found",
      detail: "The head repository of this pull request no longer exists.",
    });
  }
  await runGh(exec, "runAction", cwd, [
    "api",
    ...hostnameArgs(locator),
    "--method",
    "DELETE",
    `repos/${encodeURIComponent(head.headRepositoryOwner.login)}/${encodeURIComponent(head.headRepository.name)}/git/refs/heads/${encodePath(head.headRefName)}`,
  ]);
}

export async function runPullRequestAction(
  exec: GitExec,
  cwd: string,
  input: PullRequestActionInput,
): Promise<void> {
  const locator = locate(input);
  const pr = (...args: ReadonlyArray<string>) =>
    runGh(exec, "runAction", cwd, ["pr", ...args, String(input.number), "-R", repoFlag(locator)], {
      timeoutSeconds: 120,
    });
  switch (input.action) {
    case "merge":
      await pr(
        "merge",
        mergeFlag(input.mergeMethod),
        ...(input.expectedHeadSha === undefined
          ? []
          : ["--match-head-commit", input.expectedHeadSha]),
      );
      return;
    case "enable-auto-merge":
      await pr("merge", "--auto", mergeFlag(input.mergeMethod));
      return;
    case "disable-auto-merge":
      await pr("merge", "--disable-auto");
      return;
    case "ready":
      await pr("ready");
      return;
    case "draft":
      await pr("ready", "--undo");
      return;
    case "close":
      await pr("close");
      return;
    case "reopen":
      await pr("reopen");
      return;
    case "update-branch":
      await pr("update-branch", ...(input.updateMethod === "rebase" ? ["--rebase"] : []));
      return;
    case "delete-branch":
      await deleteHeadBranch(exec, cwd, locator, input.number);
      return;
    case "revert":
    case "approve-workflows":
      throw new PaddockGitHubError({
        operation: "runAction",
        failure: "unsupported",
        detail: `"${input.action}" is not available for pull requests here.`,
      });
  }
}

const SEARCH_QUERY = `query($q:String!,$first:Int!,$after:String){viewer{login}search(query:$q,type:ISSUE,first:$first,after:$after){pageInfo{hasNextPage endCursor}nodes{__typename ...on PullRequest{number title url state isDraft mergeable reviewDecision additions deletions createdAt updatedAt mergedAt headRefName baseRefName author{${ACTOR_FIELDS}}repository{nameWithOwner isPrivate}labels(first:20){nodes{name color description}}reviewRequests(first:20){nodes{requestedReviewer{__typename ...on User{login}}}}commits(last:1){nodes{commit{statusCheckRollup{state}}}}}}}}`;

const GhSearch = Schema.Struct({
  viewer: Schema.Struct({ login: Schema.String }),
  search: Schema.Struct({
    pageInfo: PageInfo,
    nodes: Schema.Array(
      Schema.NullOr(
        Schema.Struct({
          __typename: Schema.String,
          number: Schema.optional(Schema.Number),
          title: Schema.optional(Schema.String),
          url: Schema.optional(Schema.String),
          state: Schema.optional(Schema.String),
          isDraft: Schema.optional(Schema.Boolean),
          mergeable: OptionalText,
          reviewDecision: OptionalText,
          additions: Schema.optional(Schema.Number),
          deletions: Schema.optional(Schema.Number),
          createdAt: Schema.optional(Schema.String),
          updatedAt: Schema.optional(Schema.String),
          mergedAt: OptionalText,
          headRefName: Schema.optional(Schema.String),
          baseRefName: Schema.optional(Schema.String),
          author: Schema.optional(Schema.NullOr(GhActor)),
          repository: Schema.optional(
            Schema.Struct({ nameWithOwner: Schema.String, isPrivate: Schema.Boolean }),
          ),
          labels: Schema.optional(Schema.NullOr(Nodes(GhLabel))),
          reviewRequests: Schema.optional(
            Schema.NullOr(
              Nodes(
                Schema.Struct({
                  requestedReviewer: Schema.NullOr(Schema.Struct({ login: OptionalText })),
                }),
              ),
            ),
          ),
          commits: Schema.optional(
            Nodes(
              Schema.Struct({
                commit: Schema.Struct({
                  statusCheckRollup: Schema.NullOr(Schema.Struct({ state: Schema.String })),
                }),
              }),
            ),
          ),
        }),
      ),
    ),
  }),
});

const quoted = (value: string) => `"${value.replaceAll('"', "")}"`;

export function pullRequestSearchQuery(input: PullRequestListInput): string {
  const terms = ["is:pr", "archived:false", "sort:updated-desc"];
  switch (input.state) {
    case "open":
      terms.push("is:open");
      break;
    case "closed":
      terms.push("is:closed", "is:unmerged");
      break;
    case "merged":
      terms.push("is:merged");
      break;
    case "all":
      break;
  }
  switch (input.involvement ?? "all") {
    case "reviewing":
      terms.push("review-requested:@me");
      break;
    case "authored":
      terms.push("author:@me");
      break;
    case "all":
      terms.push("involves:@me");
      break;
  }
  const filters = input.filters;
  if (filters?.draft === "only") terms.push("draft:true");
  if (filters?.draft === "hide") terms.push("draft:false");
  switch (filters?.review) {
    case "approved":
      terms.push("review:approved");
      break;
    case "changes-requested":
      terms.push("review:changes_requested");
      break;
    case "review-required":
      terms.push("review:required");
      break;
    case "none":
      terms.push("review:none");
      break;
    case undefined:
      break;
  }
  if (filters?.checks === "passing") terms.push("status:success");
  if (filters?.checks === "failing") terms.push("status:failure");
  for (const group of filters?.labels ?? []) terms.push(`label:${group.map(quoted).join(",")}`);
  for (const label of filters?.excludedLabels ?? []) terms.push(`-label:${quoted(label)}`);
  if (filters?.author !== undefined) terms.push(`author:${quoted(filters.author)}`);
  if (input.query !== undefined) terms.push(input.query);
  return terms.join(" ");
}

function toChecksState(rollup: string | undefined): PullRequestChecksState | undefined {
  switch (rollup?.toUpperCase()) {
    case "SUCCESS":
      return "passing";
    case "FAILURE":
    case "ERROR":
      return "failing";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    default:
      return undefined;
  }
}

export async function listPullRequests(
  exec: GitExec,
  cwd: string,
  projectId: ProjectId,
  input: PullRequestListInput,
): Promise<PullRequestListResult> {
  const answer = await ghGraphQl(
    exec,
    "list",
    cwd,
    {
      query: SEARCH_QUERY,
      variables: {
        q: pullRequestSearchQuery(input),
        first: Math.min(input.limit ?? 50, 100),
        after: input.cursors?.[GITHUB_HOST] ?? null,
      },
    },
    GhSearch,
  );
  const viewer = answer.viewer.login;
  const entries = nodesOf(answer.search).flatMap((node): ReadonlyArray<PullRequestListEntry> => {
    if (
      node.__typename !== "PullRequest" ||
      node.number === undefined ||
      node.repository === undefined ||
      node.title === undefined ||
      node.url === undefined ||
      node.createdAt === undefined ||
      node.updatedAt === undefined
    ) {
      return [];
    }
    const reviewDecision = toReviewDecision(node.reviewDecision);
    const checksState = toChecksState(nodesOf(node.commits)[0]?.commit.statusCheckRollup?.state);
    return [
      {
        provider: GITHUB_PROVIDER,
        host: GITHUB_HOST,
        projectId,
        projectTitle: node.repository.nameWithOwner,
        repository: node.repository.nameWithOwner,
        number: node.number,
        title: node.title,
        url: node.url,
        author: toActor(node.author),
        headBranch: node.headRefName ?? "",
        baseBranch: node.baseRefName ?? "",
        state: toState(node.state ?? "OPEN", node.mergedAt),
        isDraft: node.isDraft ?? false,
        mergeability: toMergeability(node.mergeable),
        additions: node.additions ?? 0,
        deletions: node.deletions ?? 0,
        createdAt: node.createdAt,
        updatedAt: node.updatedAt,
        viewerReviewRequested: nodesOf(node.reviewRequests).some(
          ({ requestedReviewer }) =>
            text(requestedReviewer?.login)?.toLowerCase() === viewer.toLowerCase(),
        ),
        labels: toLabels(node.labels),
        ...(reviewDecision === null ? {} : { reviewDecision }),
        ...(checksState === undefined ? {} : { checksState }),
        visibility: node.repository.isPrivate ? "private" : "public",
      },
    ];
  });
  const cursor = text(answer.search.pageInfo.endCursor);
  const more = answer.search.pageInfo.hasNextPage === true && cursor !== null;
  return {
    viewers: { [GITHUB_HOST]: viewer },
    providers: [
      {
        host: GITHUB_HOST,
        kind: GITHUB_PROVIDER,
        searchesOnHost: true,
        actions: SUPPORTED_ACTIONS,
        projectCount: 1,
        configured: true,
        detail: null,
      },
    ],
    entries,
    errors: [],
    truncated: more,
    nextCursors: more ? { [GITHUB_HOST]: cursor } : {},
  };
}

const GhStats = Schema.Record(
  Schema.String,
  Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(
        Schema.Struct({ additions: Schema.Number, deletions: Schema.Number }),
      ),
    }),
  ),
);
const STATS_BATCH = 50;

export async function readPullRequestStats(
  exec: GitExec,
  cwd: string,
  refs: ReadonlyArray<PullRequestRef>,
): Promise<PullRequestListStatsResult> {
  const stats: Array<PullRequestListStatsResult["stats"][number]> = [];
  for (let start = 0; start < refs.length; start += STATS_BATCH) {
    const batch = refs.slice(start, start + STATS_BATCH).flatMap((reference) => {
      const locator = locate(reference);
      return locator.hostname === undefined ? [{ reference, locator }] : [];
    });
    if (batch.length === 0) continue;
    const variables: Record<string, unknown> = {};
    const declarations: Array<string> = [];
    const fields: Array<string> = [];
    batch.forEach(({ reference, locator }, index) => {
      variables[`o${index}`] = locator.owner;
      variables[`n${index}`] = locator.name;
      variables[`x${index}`] = reference.number;
      declarations.push(`$o${index}:String!,$n${index}:String!,$x${index}:Int!`);
      fields.push(
        `p${index}:repository(owner:$o${index},name:$n${index}){pullRequest(number:$x${index}){additions deletions}}`,
      );
    });
    const answer = await ghGraphQl(
      exec,
      "listStats",
      cwd,
      { query: `query(${declarations.join(",")}){${fields.join(" ")}}`, variables },
      GhStats,
    );
    batch.forEach(({ reference }, index) => {
      const pull = answer[`p${index}`]?.pullRequest;
      if (pull == null) return;
      stats.push({
        projectId: reference.projectId,
        host: GITHUB_HOST,
        repository: reference.repository,
        number: reference.number,
        additions: pull.additions,
        deletions: pull.deletions,
      });
    });
  }
  return { stats };
}

const FILTER_OPTIONS_LIMIT = 100;

/** Exact matches first, then names that begin with the query, then the rest that contain it. */
function rankFilterOptions<A>(
  found: { readonly items: ReadonlyArray<A>; readonly truncated: boolean },
  input: {
    readonly query: string | undefined;
    readonly keyOf: (item: A) => string;
    readonly textsOf: (item: A) => ReadonlyArray<string | null>;
    readonly hostOrder?: boolean;
  },
): { readonly items: ReadonlyArray<A>; readonly truncated: boolean } {
  const query = foldPullRequestCompletionSearch(input.query?.trim() ?? "");
  const unique = new Map<string, A>();
  for (const item of found.items) {
    const key = input.keyOf(item).toLowerCase();
    if (!unique.has(key)) unique.set(key, item);
  }
  const rank = (item: A) => {
    if (query.length === 0) return 0;
    const texts = input
      .textsOf(item)
      .flatMap((value) => (value ? [foldPullRequestCompletionSearch(value)] : []));
    if (texts.includes(query)) return 0;
    if (texts.some((value) => value.startsWith(query))) return 1;
    if (texts.some((value) => value.includes(query))) return 2;
    return null;
  };
  const ranked = [...unique.values()]
    .flatMap((item) => {
      const score = rank(item);
      return score === null ? [] : [{ item, score, key: input.keyOf(item) }];
    })
    .sort(
      (left, right) =>
        left.score - right.score ||
        (input.hostOrder === true
          ? 0
          : left.key.localeCompare(right.key, undefined, { sensitivity: "base" })),
    );
  return {
    items: ranked.slice(0, FILTER_OPTIONS_LIMIT).map(({ item }) => item),
    truncated: ranked.length > FILTER_OPTIONS_LIMIT || found.truncated,
  };
}

const NO_OPTIONS = { labels: [], authors: [], references: [] } as const;

function rankedLabels(
  found: { readonly items: ReadonlyArray<PullRequestLabel>; readonly truncated: boolean },
  query: string | undefined,
): PullRequestFilterOptions {
  const { items, truncated } = rankFilterOptions(found, {
    query,
    keyOf: (label) => label.name,
    textsOf: (label) => [label.name],
  });
  return { ...NO_OPTIONS, labels: items, truncated };
}

function rankedAuthors(
  found: { readonly items: ReadonlyArray<PullRequestActor>; readonly truncated: boolean },
  query: string | undefined,
): PullRequestFilterOptions {
  const { items, truncated } = rankFilterOptions(found, {
    query,
    keyOf: (author) => author.login,
    textsOf: (author) => [author.login, author.name],
  });
  return { ...NO_OPTIONS, authors: items, truncated };
}

const INVOLVED_FACETS_QUERY = `query($q:String!){search(query:$q,type:ISSUE,first:100){pageInfo{hasNextPage}nodes{__typename ...on PullRequest{author{${ACTOR_FIELDS}}labels(first:20){nodes{name color description}}}}}}`;

const GhInvolvedFacets = Schema.Struct({
  search: Schema.Struct({
    pageInfo: PageInfo,
    nodes: Schema.Array(
      Schema.NullOr(
        Schema.Struct({
          __typename: Schema.String,
          author: Schema.optional(Schema.NullOr(GhActor)),
          labels: Schema.optional(Schema.NullOr(Nodes(GhLabel))),
        }),
      ),
    ),
  }),
});

/** The authors and labels of the pull requests the listing covers, most recently updated first. */
export interface InvolvedPullRequestFacets {
  readonly authors: ReadonlyArray<PullRequestActor>;
  readonly labels: ReadonlyArray<PullRequestLabel>;
  readonly truncated: boolean;
}

export async function readInvolvedPullRequestFacets(
  exec: GitExec,
  cwd: string,
): Promise<InvolvedPullRequestFacets> {
  const answer = await ghGraphQl(
    exec,
    "filterOptions",
    cwd,
    {
      query: INVOLVED_FACETS_QUERY,
      variables: { q: pullRequestSearchQuery({ state: "all" }) },
    },
    GhInvolvedFacets,
  );
  const pulls = nodesOf(answer.search).filter((node) => node.__typename === "PullRequest");
  return {
    authors: pulls.flatMap((node) => {
      const author = toActor(node.author);
      return author === null ? [] : [author];
    }),
    labels: pulls.flatMap((node) => toLabels(node.labels)),
    truncated: answer.search.pageInfo.hasNextPage === true,
  };
}

/** Options for a listing that spans the account: those its pull requests carry, by `query`. */
export function involvedFilterOptions(
  facets: InvolvedPullRequestFacets,
  input: Pick<PullRequestFilterOptionsInput, "kind" | "query">,
): PullRequestFilterOptions {
  const { truncated } = facets;
  switch (input.kind) {
    case "labels":
      return rankedLabels({ items: facets.labels, truncated }, input.query);
    case "authors":
      return rankedAuthors(
        { items: facets.authors.filter((author) => author.isBot !== true), truncated },
        input.query,
      );
    case "references":
      return { ...NO_OPTIONS, truncated: false };
  }
}

const REPOSITORY_LABELS_QUERY = `query($owner:String!,$name:String!,$query:String){repository(owner:$owner,name:$name){labels(first:100,query:$query,orderBy:{field:NAME,direction:ASC}){pageInfo{hasNextPage}nodes{name color description}}}}`;
const REPOSITORY_AUTHORS_QUERY = `query($owner:String!,$name:String!,$query:String){repository(owner:$owner,name:$name){mentionableUsers(first:50,query:$query){pageInfo{hasNextPage}nodes{${ACTOR_FIELDS}}}}}`;
const REFERENCE_FIELDS =
  "__typename ...on Issue{number title issueState:state}...on PullRequest{number title pullRequestState:state}";
const REPOSITORY_REFERENCES_QUERY = `query($owner:String!,$name:String!,$q:String!,$number:Int!,$exact:Boolean!){search(query:$q,type:ISSUE,first:20){pageInfo{hasNextPage}nodes{${REFERENCE_FIELDS}}}repository(owner:$owner,name:$name)@include(if:$exact){issueOrPullRequest(number:$number){${REFERENCE_FIELDS}}}}`;

const Connection = <S extends Schema.Top>(node: S) =>
  Schema.Struct({ pageInfo: PageInfo, nodes: Schema.Array(Schema.NullOr(node)) });
const GhRepositoryLabels = Schema.Struct({
  repository: Schema.NullOr(Schema.Struct({ labels: Schema.NullOr(Connection(GhLabel)) })),
});
const GhRepositoryAuthors = Schema.Struct({
  repository: Schema.NullOr(Schema.Struct({ mentionableUsers: Connection(GhActor) })),
});
const GhReferenceNode = Schema.Struct({
  __typename: Schema.String,
  number: Schema.optional(Schema.Int),
  title: Schema.optional(Schema.String),
  issueState: Schema.optional(Schema.String),
  pullRequestState: Schema.optional(Schema.String),
});
const GhRepositoryReferences = Schema.Struct({
  search: Connection(GhReferenceNode),
  repository: Schema.optional(
    Schema.NullOr(Schema.Struct({ issueOrPullRequest: Schema.NullOr(GhReferenceNode) })),
  ),
});

function toReferenceCandidate(
  node: typeof GhReferenceNode.Type,
): PullRequestReferenceCandidate | null {
  if (node.number === undefined || node.number < 1) return null;
  const base = { reference: `#${node.number}`, number: node.number, title: node.title ?? "" };
  if (node.__typename === "Issue") {
    return { ...base, kind: "issue", state: node.issueState === "OPEN" ? "open" : "closed" };
  }
  if (node.__typename !== "PullRequest") return null;
  const state = node.pullRequestState;
  return {
    ...base,
    kind: "change-request",
    state: state === "OPEN" ? "open" : state === "MERGED" ? "merged" : "closed",
  };
}

const searchPhrase = (query: string) =>
  `"${query.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

/** A numeric query also looks the number up, since `search` cannot match a number. */
function referenceSearch(repository: string, query: string | undefined) {
  const typed = query?.trim() ?? "";
  const numeric = /^\d+$/.test(typed);
  const titled = typed.length === 0 || numeric ? [] : [`in:title ${searchPhrase(typed)}`];
  const number = numeric ? Number(typed) : 0;
  return {
    q: [`repo:${repository}`, ...titled, "sort:updated-desc"].join(" "),
    number: number > 0 && number <= 2_147_483_647 ? number : null,
  };
}

/** Options within one repository: its labels, the users it can mention, its issues and PRs. */
export async function readRepositoryFilterOptions(
  exec: GitExec,
  cwd: string,
  input: PullRequestFilterOptionsInput & { readonly repository: string },
): Promise<PullRequestFilterOptions> {
  const locator = locate({ repository: input.repository, host: input.host });
  const repository = { owner: locator.owner, name: locator.name };
  const query = input.query ?? null;
  if (input.kind === "labels") {
    const answer = await graphQl(
      exec,
      "filterOptions",
      cwd,
      locator,
      REPOSITORY_LABELS_QUERY,
      { ...repository, query },
      GhRepositoryLabels,
    );
    const labels = answer.repository?.labels ?? null;
    return rankedLabels(
      { items: toLabels(labels), truncated: labels?.pageInfo.hasNextPage === true },
      input.query,
    );
  }
  if (input.kind === "authors") {
    const answer = await graphQl(
      exec,
      "filterOptions",
      cwd,
      locator,
      REPOSITORY_AUTHORS_QUERY,
      { ...repository, query },
      GhRepositoryAuthors,
    );
    const users = answer.repository?.mentionableUsers ?? null;
    return rankedAuthors(
      {
        items: nodesOf(users).flatMap((node) => {
          const actor = toActor(node);
          return actor === null ? [] : [actor];
        }),
        truncated: users?.pageInfo.hasNextPage === true,
      },
      input.query,
    );
  }
  const search = referenceSearch(input.repository, input.query);
  const read = (exact: boolean) =>
    graphQl(
      exec,
      "filterOptions",
      cwd,
      locator,
      REPOSITORY_REFERENCES_QUERY,
      { ...repository, q: search.q, number: exact ? search.number : 0, exact },
      GhRepositoryReferences,
    );
  // A missing number fails the whole query, which would drop the search's answers with it.
  const answer =
    search.number === null
      ? await read(false)
      : await read(true).catch((error: unknown) => {
          if (isPaddockGitHubError(error) && error.failure === "not_found") return read(false);
          throw error;
        });
  const exact = answer.repository?.issueOrPullRequest ?? null;
  const { items, truncated } = rankFilterOptions(
    {
      items: [...(exact === null ? [] : [exact]), ...nodesOf(answer.search)].flatMap((node) => {
        const candidate = toReferenceCandidate(node);
        return candidate === null ? [] : [candidate];
      }),
      truncated: answer.search.pageInfo.hasNextPage === true,
    },
    {
      query: input.query,
      keyOf: (candidate) => candidate.reference,
      textsOf: (candidate) => [String(candidate.number), candidate.title],
      hostOrder: true,
    },
  );
  return { ...NO_OPTIONS, references: items, truncated };
}

function parsePullRequestUrl(
  url: string,
): { readonly host: string; readonly repository: string; readonly number: number } | null {
  const match = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:[/?#]|$)/i.exec(url.trim());
  if (match === null) return null;
  const [, host = "", owner = "", name = "", number = ""] = match;
  return { host: host.toLowerCase(), repository: `${owner}/${name}`, number: Number(number) };
}

export function pullRequestUrlMatches(
  url: string,
  reference: Pick<PullRequestRef, "host" | "repository" | "number">,
): boolean {
  const parsed = parsePullRequestUrl(url);
  return (
    parsed !== null &&
    parsed.number === reference.number &&
    parsed.repository.toLowerCase() === reference.repository.toLowerCase() &&
    parsed.host === (reference.host?.toLowerCase() ?? GITHUB_HOST)
  );
}
