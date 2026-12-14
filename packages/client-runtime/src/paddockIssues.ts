import {
  type IssueActor,
  type IssueCandidates,
  type IssueCandidatesInput,
  type IssueCapabilities,
  type IssueComment,
  type IssueCommentInput,
  type IssueCommentsPage,
  type IssueCommentsPageInput,
  type IssueCreateInput,
  type IssueCreateResult,
  type IssueDetail,
  type IssueEvent,
  type IssueLabel,
  type IssueLinkedPullRequest,
  type IssueListEntry,
  type IssueListCursors,
  type IssueListInput,
  type IssueListProjectError,
  type IssueListResult,
  IssueOperationError,
  type IssueReaction,
  type IssueReactionContent,
  type IssueReactionInput,
  type IssueRef,
  type IssueScopeRef,
  type IssueSetStateInput,
  type IssueState,
  type IssueTemplate,
  type IssueTemplateList,
  IssueTrackerKind,
  type IssueUpdateInput,
  type IssueViewerPermissions,
  type ProjectId,
  type PullRequestState,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { mFallback, msg } from "gt-i18n";
import { parse as parseYaml } from "yaml";

import type { GitExec } from "./paddockGit.ts";
import { ghApi, ghGraphQl, isPaddockGitHubError, PaddockGitHubError } from "./paddockGitHub.ts";

export const GITHUB_TRACKER = IssueTrackerKind.make("github");
const PUBLIC_HOST = "github.com";

const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: true,
  templates: true,
  linkedPullRequests: true,
  events: true,
  search: true,
};

const OPEN: IssueState = { category: "open", name: "Open" };
const COMPLETED: IssueState = { category: "closed", name: "Completed", closeReason: "completed" };
const NOT_PLANNED: IssueState = {
  category: "closed",
  name: "Not planned",
  closeReason: "not-planned",
};
const DUPLICATE: IssueState = { category: "closed", name: "Duplicate", closeReason: "duplicate" };
const ISSUE_STATES: ReadonlyArray<IssueState> = [OPEN, COMPLETED, NOT_PLANNED, DUPLICATE];

const REACTION_BY_GITHUB: Readonly<Record<string, IssueReactionContent>> = {
  THUMBS_UP: "thumbs-up",
  THUMBS_DOWN: "thumbs-down",
  LAUGH: "laugh",
  HOORAY: "hooray",
  CONFUSED: "confused",
  HEART: "heart",
  ROCKET: "rocket",
  EYES: "eyes",
};
const GITHUB_BY_REACTION: Readonly<Record<IssueReactionContent, string>> = {
  "thumbs-up": "THUMBS_UP",
  "thumbs-down": "THUMBS_DOWN",
  laugh: "LAUGH",
  hooray: "HOORAY",
  confused: "CONFUSED",
  heart: "HEART",
  rocket: "ROCKET",
  eyes: "EYES",
};

const Nullable = <S extends Schema.Top>(schema: S) => Schema.optional(Schema.NullOr(schema));
const NodesOf = <S extends Schema.Top>(schema: S) =>
  Schema.Struct({ nodes: Nullable(Schema.Array(Schema.NullOr(schema))) });

const RawActor = Schema.Struct({
  login: Nullable(Schema.String),
  name: Nullable(Schema.String),
  avatarUrl: Nullable(Schema.String),
});
type RawActor = typeof RawActor.Type;
const RawLabel = Schema.Struct({ name: Schema.String, color: Nullable(Schema.String) });
const RawPageInfo = Schema.Struct({
  hasNextPage: Schema.optional(Schema.Boolean),
  endCursor: Nullable(Schema.String),
  hasPreviousPage: Schema.optional(Schema.Boolean),
  startCursor: Nullable(Schema.String),
});
const RawReactionGroup = Schema.Struct({
  content: Schema.String,
  viewerHasReacted: Schema.Boolean,
  reactors: Schema.Struct({
    totalCount: Schema.Int,
    nodes: Nullable(Schema.Array(Schema.NullOr(Schema.Struct({ login: Nullable(Schema.String) })))),
  }),
});
type RawReactionGroup = typeof RawReactionGroup.Type;

const ISSUE_ROW_FIELDS = {
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  state: Schema.String,
  stateReason: Nullable(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  closedAt: Nullable(Schema.String),
  author: Nullable(RawActor),
  assignees: NodesOf(RawActor),
  labels: Nullable(NodesOf(RawLabel)),
};

const RawSearchIssue = Schema.Struct({
  __typename: Schema.Literal("Issue"),
  ...ISSUE_ROW_FIELDS,
  repository: Schema.Struct({ nameWithOwner: Schema.String }),
  comments: Schema.Struct({ totalCount: Schema.Int }),
});
const decodeSearchIssue = Schema.decodeUnknownSync(RawSearchIssue);
type RawSearchIssue = typeof RawSearchIssue.Type;

const RawSearch = Schema.Struct({
  viewer: Schema.Struct({ login: Schema.String }),
  search: Schema.Struct({
    pageInfo: RawPageInfo,
    nodes: Nullable(Schema.Array(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)))),
  }),
});

const RawComment = Schema.Struct({
  id: Schema.String,
  author: Nullable(RawActor),
  body: Nullable(Schema.String),
  createdAt: Schema.String,
  url: Nullable(Schema.String),
  reactionGroups: Nullable(Schema.Array(RawReactionGroup)),
});
const RawComments = Schema.Struct({
  totalCount: Schema.optional(Schema.Int),
  pageInfo: RawPageInfo,
  nodes: Nullable(Schema.Array(Schema.NullOr(RawComment))),
});
type RawComments = typeof RawComments.Type;

const RawPullRequestRef = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  state: Schema.String,
  isDraft: Nullable(Schema.Boolean),
  repository: Schema.Struct({ nameWithOwner: Schema.String }),
});
type RawPullRequestRef = typeof RawPullRequestRef.Type;

const RawTimelineItem = Schema.Struct({
  __typename: Schema.String,
  id: Nullable(Schema.String),
  createdAt: Nullable(Schema.String),
  actor: Nullable(RawActor),
  label: Nullable(Schema.Struct({ name: Nullable(Schema.String) })),
  assignee: Nullable(Schema.Struct({ login: Nullable(Schema.String) })),
  currentTitle: Nullable(Schema.String),
  source: Nullable(
    Schema.Struct({
      __typename: Schema.String,
      number: Nullable(Schema.Int),
      title: Nullable(Schema.String),
      url: Nullable(Schema.String),
      state: Nullable(Schema.String),
      isDraft: Nullable(Schema.Boolean),
      repository: Nullable(Schema.Struct({ nameWithOwner: Schema.String })),
    }),
  ),
});
type RawTimelineItem = typeof RawTimelineItem.Type;

const RawDetail = Schema.Struct({
  viewer: Schema.Struct({ login: Schema.String }),
  repository: Schema.NullOr(
    Schema.Struct({
      viewerPermission: Nullable(Schema.String),
      issue: Schema.NullOr(
        Schema.Struct({
          ...ISSUE_ROW_FIELDS,
          body: Nullable(Schema.String),
          viewerCanUpdate: Schema.Boolean,
          viewerCanClose: Schema.Boolean,
          viewerCanReopen: Schema.Boolean,
          reactionGroups: Nullable(Schema.Array(RawReactionGroup)),
          comments: RawComments,
          closedByPullRequestsReferences: Nullable(NodesOf(RawPullRequestRef)),
          timelineItems: NodesOf(RawTimelineItem),
        }),
      ),
    }),
  ),
});

const RawCommentsPage = Schema.Struct({
  viewer: Schema.Struct({ login: Schema.String }),
  repository: Schema.NullOr(
    Schema.Struct({ issue: Schema.NullOr(Schema.Struct({ comments: RawComments })) }),
  ),
});

const RawCandidates = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      labels: Nullable(
        Schema.Struct({
          pageInfo: RawPageInfo,
          nodes: Nullable(
            Schema.Array(
              Schema.NullOr(
                Schema.Struct({
                  name: Schema.String,
                  color: Nullable(Schema.String),
                  description: Nullable(Schema.String),
                }),
              ),
            ),
          ),
        }),
      ),
      assignableUsers: Schema.Struct({
        pageInfo: RawPageInfo,
        nodes: Nullable(Schema.Array(Schema.NullOr(RawActor))),
      }),
    }),
  ),
});

const RawTemplates = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      templateDirectory: Nullable(
        Schema.Struct({
          entries: Nullable(
            Schema.Array(
              Schema.Struct({
                name: Schema.String,
                object: Nullable(
                  Schema.Struct({
                    text: Nullable(Schema.String),
                    isTruncated: Schema.optional(Schema.Boolean),
                  }),
                ),
              }),
            ),
          ),
        }),
      ),
      issueTemplates: Nullable(
        Schema.Array(
          Schema.NullOr(
            Schema.Struct({
              filename: Schema.String,
              name: Schema.String,
              about: Nullable(Schema.String),
              title: Nullable(Schema.String),
              body: Nullable(Schema.String),
              assignees: NodesOf(Schema.Struct({ login: Schema.String })),
              labels: Nullable(NodesOf(Schema.Struct({ name: Schema.String }))),
            }),
          ),
        ),
      ),
    }),
  ),
});

const Names = Schema.Union([Schema.String, Schema.Array(Schema.String)]);
const FormOption = Schema.Union([
  Schema.String,
  Schema.Struct({ label: Schema.String, required: Schema.optional(Schema.Boolean) }),
]);
const FormField = Schema.Struct({
  type: Schema.String,
  id: Schema.optional(Schema.String),
  attributes: Schema.optional(
    Schema.Struct({
      label: Schema.optional(Schema.String),
      description: Schema.optional(Schema.String),
      value: Schema.optional(Schema.String),
      placeholder: Schema.optional(Schema.String),
      render: Schema.optional(Schema.String),
      multiple: Schema.optional(Schema.Boolean),
      default: Schema.optional(Schema.Union([Schema.Int, Schema.Array(Schema.Int)])),
      options: Schema.optional(Schema.Array(FormOption)),
    }),
  ),
  validations: Schema.optional(
    Schema.Struct({
      required: Schema.optional(Schema.Boolean),
      accept: Schema.optional(Schema.String),
    }),
  ),
});
const decodeForm = Schema.decodeUnknownSync(
  Schema.Struct({
    name: Schema.String.check(Schema.isNonEmpty()),
    description: Schema.String,
    title: Schema.optional(Schema.String),
    labels: Schema.optional(Names),
    assignees: Schema.optional(Names),
    body: Schema.Array(FormField),
  }),
);
const decodeConfig = Schema.decodeUnknownSync(
  Schema.Struct({ blank_issues_enabled: Schema.optional(Schema.Boolean) }),
);

const RawIssueNode = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      issue: Schema.NullOr(
        Schema.Struct({
          id: Schema.String,
          state: Schema.String,
          stateReason: Nullable(Schema.String),
        }),
      ),
    }),
  ),
});

const RawSubject = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({ issue: Schema.NullOr(Schema.Struct({ id: Schema.String })) }),
  ),
  node: Nullable(Schema.Struct({ issue: Schema.optional(Schema.Struct({ id: Schema.String })) })),
});

const RawApplied = Schema.Struct({
  labels: Schema.Array(Schema.Union([Schema.String, Schema.Struct({ name: Schema.String })])),
  assignees: Schema.Array(Schema.Struct({ login: Schema.String })),
});
const RawCreated = Schema.Struct({
  number: Schema.Int,
  html_url: Schema.String,
  ...RawApplied.fields,
});
const ISSUE_ROW = `number title url state stateReason createdAt updatedAt closedAt
  author { login avatarUrl ... on User { name } }`;

const REACTIONS = `reactionGroups { content viewerHasReacted reactors(first: 10) { totalCount
  nodes { ... on User { login } ... on Bot { login } ... on Organization { login } ... on Mannequin { login } } } }`;

const COMMENT_FIELDS = `pageInfo { hasPreviousPage startCursor }
  nodes { id author { login avatarUrl } body createdAt url ${REACTIONS} }`;

const ACTOR = "actor { login avatarUrl }";

const COMMENTS_PAGE = 30;

const SEARCH_QUERY = `query IssueSearch($q: String!, $cursor: String, $rows: Int!) {
  viewer { login }
  search(query: $q, type: ISSUE, first: $rows, after: $cursor) {
    pageInfo { hasNextPage endCursor }
    nodes { __typename ... on Issue { ${ISSUE_ROW}
      repository { nameWithOwner }
      assignees(first: 20) { nodes { login name avatarUrl } }
      labels(first: 20) { nodes { name color } }
      comments { totalCount } } }
  }
}`;

const DETAIL_QUERY = `query IssueDetail($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    viewerPermission
    issue(number: $number) { ${ISSUE_ROW}
      assignees(first: 50) { nodes { login name avatarUrl } }
      labels(first: 50) { nodes { name color } }
      body viewerCanUpdate viewerCanClose viewerCanReopen ${REACTIONS}
      comments(last: ${COMMENTS_PAGE}) { totalCount ${COMMENT_FIELDS} }
      closedByPullRequestsReferences(first: 10, includeClosedPrs: true) {
        nodes { number title url state isDraft repository { nameWithOwner } } }
      timelineItems(last: 50, itemTypes: [CLOSED_EVENT, REOPENED_EVENT, LABELED_EVENT,
        UNLABELED_EVENT, ASSIGNED_EVENT, UNASSIGNED_EVENT, RENAMED_TITLE_EVENT, CROSS_REFERENCED_EVENT]) {
        nodes { __typename
          ... on ClosedEvent { id createdAt ${ACTOR} }
          ... on ReopenedEvent { id createdAt ${ACTOR} }
          ... on LabeledEvent { id createdAt ${ACTOR} label { name } }
          ... on UnlabeledEvent { id createdAt ${ACTOR} label { name } }
          ... on AssignedEvent { id createdAt ${ACTOR} assignee { ... on User { login } ... on Bot { login } } }
          ... on UnassignedEvent { id createdAt ${ACTOR} assignee { ... on User { login } ... on Bot { login } } }
          ... on RenamedTitleEvent { id createdAt ${ACTOR} currentTitle }
          ... on CrossReferencedEvent { id createdAt ${ACTOR} source { __typename
            ... on PullRequest { number title url state isDraft repository { nameWithOwner } }
            ... on Issue { number url repository { nameWithOwner } } } } } }
    }
  }
}`;

const COMMENTS_QUERY = `query IssueComments($owner: String!, $name: String!, $number: Int!, $cursor: String!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    issue(number: $number) { comments(last: ${COMMENTS_PAGE}, before: $cursor) { ${COMMENT_FIELDS} } }
  }
}`;

const CANDIDATES_QUERY = `query IssueCandidates($owner: String!, $name: String!, $query: String) {
  repository(owner: $owner, name: $name) {
    labels(first: 100) { pageInfo { hasNextPage } nodes { name color description } }
    assignableUsers(first: 100, query: $query) { pageInfo { hasNextPage } nodes { login name avatarUrl } }
  }
}`;

const TEMPLATES_QUERY = `query IssueTemplates($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    templateDirectory: object(expression: "HEAD:.github/ISSUE_TEMPLATE") {
      ... on Tree { entries { name object { ... on Blob { text isTruncated } } } }
    }
    issueTemplates { filename name about title body
      assignees(first: 25) { nodes { login } } labels(first: 50) { nodes { name } } }
  }
}`;

const SUBJECT_QUERY = `query IssueReactionSubject($owner: String!, $name: String!, $number: Int!, $commentId: ID!, $withComment: Boolean!) {
  repository(owner: $owner, name: $name) { issue(number: $number) { id } }
  node(id: $commentId) @include(if: $withComment) { ... on IssueComment { issue { id } } }
}`;

const ISSUE_NODE_QUERY = `query IssueNode($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { issue(number: $number) { id state stateReason } }
}`;

const ADD_REACTION = `mutation AddReaction($subjectId: ID!, $content: ReactionContent!) {
  addReaction(input: { subjectId: $subjectId, content: $content }) { clientMutationId }
}`;

const REMOVE_REACTION = `mutation RemoveReaction($subjectId: ID!, $content: ReactionContent!) {
  removeReaction(input: { subjectId: $subjectId, content: $content }) { clientMutationId }
}`;

const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/;

function invalid(operation: string, detail: string, failure: "command_failed" | "not_found") {
  return new PaddockGitHubError({ operation, failure, detail });
}

function repositoryOf(scope: string, operation: string) {
  const trimmed = scope.trim();
  if (!REPOSITORY.test(trimmed) || trimmed.endsWith("/.") || trimmed.endsWith("/..")) {
    throw invalid(operation, "A repository was named that GitHub cannot address.", "not_found");
  }
  const [owner = "", name = ""] = trimmed.split("/");
  return { owner, name };
}

function issueOf(ref: Pick<IssueRef, "scope" | "key">, operation: string) {
  const repository = repositoryOf(ref.scope, operation);
  const number = Number(ref.key);
  if (!/^[1-9]\d*$/.test(ref.key) || !Number.isSafeInteger(number) || number > 2_147_483_647) {
    throw invalid(operation, "GitHub could not find the requested issue.", "not_found");
  }
  return {
    ...repository,
    number,
    path: `repos/${repository.owner}/${repository.name}/issues/${number}`,
  };
}

function hostOf(ref: { readonly host?: string | undefined }): string {
  return ref.host ?? PUBLIC_HOST;
}

function hostname(ref: { readonly host?: string | undefined }) {
  const host = hostOf(ref);
  return host.toLowerCase() === PUBLIC_HOST ? {} : { hostname: host };
}

function trimmed(value: string | null | undefined): string | null {
  const text = value?.trim() ?? "";
  return text.length > 0 ? text : null;
}

function toActor(raw: RawActor | null | undefined): IssueActor | null {
  const login = trimmed(raw?.login);
  return login === null
    ? null
    : { login, name: trimmed(raw?.name), avatarUrl: trimmed(raw?.avatarUrl) };
}

function toActors(
  raw: ReadonlyArray<RawActor | null> | null | undefined,
): ReadonlyArray<IssueActor> {
  return (raw ?? []).flatMap((entry) => toActor(entry) ?? []);
}

function toLabels(
  raw: ReadonlyArray<typeof RawLabel.Type | null> | null | undefined,
): ReadonlyArray<IssueLabel> {
  return (raw ?? []).flatMap((label) => {
    const name = trimmed(label?.name);
    return name === null ? [] : [{ name, color: trimmed(label?.color) }];
  });
}

function toIssueState(state: string, stateReason: string | null | undefined): IssueState {
  if (state.trim().toUpperCase() !== "CLOSED") return OPEN;
  const reason = stateReason?.trim().toUpperCase();
  if (reason === "COMPLETED") return COMPLETED;
  if (reason === "NOT_PLANNED") return NOT_PLANNED;
  return reason === "DUPLICATE" ? DUPLICATE : { category: "closed", name: "Closed" };
}

function toReactions(
  groups: ReadonlyArray<RawReactionGroup> | null | undefined,
  viewer: string | null,
): ReadonlyArray<IssueReaction> {
  const normalizedViewer = viewer?.toLowerCase() ?? null;
  return (groups ?? []).flatMap((group) => {
    const content = REACTION_BY_GITHUB[group.content.trim().toUpperCase()];
    if (content === undefined) return [];
    const logins = (group.reactors.nodes ?? []).flatMap((node) => trimmed(node?.login) ?? []);
    const count = Math.max(group.reactors.totalCount, logins.length);
    if (count <= 0) return [];
    const actors =
      normalizedViewer === null
        ? logins
        : logins.filter((login) => login.toLowerCase() !== normalizedViewer);
    return [{ content, count, actors, viewerHasReacted: group.viewerHasReacted }];
  });
}

function toComments(raw: RawComments | null | undefined, viewer: string | null) {
  return (raw?.nodes ?? []).flatMap((comment): ReadonlyArray<IssueComment> => {
    const id = trimmed(comment?.id);
    if (comment == null || id === null) return [];
    return [
      {
        id,
        author: toActor(comment.author),
        body: comment.body ?? "",
        createdAt: comment.createdAt,
        url: trimmed(comment.url),
        reactions: toReactions(comment.reactionGroups, viewer),
      },
    ];
  });
}

function olderCursorOf(raw: RawComments | null | undefined): string | null {
  return raw?.pageInfo.hasPreviousPage === true ? trimmed(raw.pageInfo.startCursor) : null;
}

function toPullRequestState(value: string | null | undefined): PullRequestState {
  const state = value?.trim().toUpperCase();
  return state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : "open";
}

function toLinkedPullRequest(
  raw: RawPullRequestRef,
  closesIssue: boolean,
): IssueLinkedPullRequest | null {
  const repository = trimmed(raw.repository.nameWithOwner);
  const title = trimmed(raw.title);
  const url = trimmed(raw.url);
  if (repository === null || title === null || url === null || raw.number <= 0) return null;
  return {
    repository,
    number: raw.number,
    title,
    url,
    state: toPullRequestState(raw.state),
    isDraft: raw.isDraft ?? false,
    closesIssue,
  };
}

function toEventFields(
  raw: RawTimelineItem,
): Pick<IssueEvent, "kind" | "detail" | "reference"> | null {
  switch (raw.__typename) {
    case "ClosedEvent":
      return { kind: "closed", detail: null };
    case "ReopenedEvent":
      return { kind: "reopened", detail: null };
    case "LabeledEvent":
      return { kind: "labeled", detail: trimmed(raw.label?.name) };
    case "UnlabeledEvent":
      return { kind: "unlabeled", detail: trimmed(raw.label?.name) };
    case "AssignedEvent":
      return { kind: "assigned", detail: trimmed(raw.assignee?.login) };
    case "UnassignedEvent":
      return { kind: "unassigned", detail: trimmed(raw.assignee?.login) };
    case "RenamedTitleEvent":
      return { kind: "renamed", detail: trimmed(raw.currentTitle) };
    case "CrossReferencedEvent": {
      const source = raw.source;
      const repository = trimmed(source?.repository?.nameWithOwner);
      const number = source?.number ?? 0;
      if (
        source == null ||
        (source.__typename !== "PullRequest" && source.__typename !== "Issue") ||
        repository === null ||
        number <= 0
      ) {
        return { kind: "referenced", detail: null };
      }
      const url = trimmed(source.url);
      return {
        kind: "referenced",
        detail: `${repository}#${number}`,
        ...(url === null
          ? {}
          : {
              reference: {
                repository,
                number,
                kind: source.__typename === "PullRequest" ? "pull-request" : "issue",
                url,
              },
            }),
      };
    }
    default:
      return null;
  }
}

function toViewerPermissions(
  viewerPermission: string | null | undefined,
  issue: {
    readonly state: string;
    readonly viewerCanUpdate: boolean;
    readonly viewerCanClose: boolean;
    readonly viewerCanReopen: boolean;
  },
): IssueViewerPermissions {
  const canTriage = ["ADMIN", "MAINTAIN", "WRITE", "TRIAGE"].includes(
    viewerPermission?.trim().toUpperCase() ?? "",
  );
  return {
    setState: issue.state === "CLOSED" ? issue.viewerCanReopen : issue.viewerCanClose,
    comment: true,
    edit: issue.viewerCanUpdate,
    labels: canTriage,
    assignees: canTriage,
  };
}

function toSummary(
  raw: Omit<RawSearchIssue, "__typename" | "comments" | "repository">,
  ref: { readonly host: string; readonly scope: string },
  commentCount: number,
) {
  return {
    tracker: GITHUB_TRACKER,
    host: ref.host,
    scope: ref.scope,
    key: String(raw.number),
    displayKey: `#${raw.number}`,
    title: raw.title,
    url: raw.url,
    author: toActor(raw.author),
    state: toIssueState(raw.state, raw.stateReason),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    closedAt: trimmed(raw.closedAt),
    assignees: toActors(raw.assignees.nodes),
    labels: toLabels(raw.labels?.nodes),
    commentCount: Math.max(0, commentCount),
  };
}

function quoted(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

const INVOLVEMENT_QUALIFIER = {
  assigned: "assignee:@me",
  authored: "author:@me",
  mentioned: "mentions:@me",
} as const;

function searchQuery(scope: string, listing: IssueListInput): string {
  return [
    "is:issue",
    `repo:${scope}`,
    ...(listing.state === "all" ? [] : [`is:${listing.state}`]),
    ...(listing.involvement === undefined || listing.involvement === "all"
      ? []
      : [INVOLVEMENT_QUALIFIER[listing.involvement]]),
    ...(listing.labels ?? []).map((label) => `label:${quoted(label)}`),
    ...(listing.assignee === undefined ? [] : [`assignee:${quoted(listing.assignee)}`]),
    `sort:${listing.sort ?? "updated"}-desc`,
    ...(listing.query ?? "")
      .split(/\s+/)
      .filter((word) => word.length > 0)
      .map(quoted),
  ].join(" ");
}

const REMOTES_SCRIPT = `for dir in . ./* ./*/*; do
  [ -e "$dir/.git" ] || continue
  git -C "$dir" remote get-url origin 2>/dev/null
done
exit 0`;

const REMOTE_URL =
  /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[/:]([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;

export function githubRepositoriesOf(remotes: string): ReadonlyArray<string> {
  const scopes = new Map<string, string>();
  for (const line of remotes.split("\n")) {
    const match = REMOTE_URL.exec(line.trim());
    if (match === null || match[1]?.toLowerCase() !== PUBLIC_HOST) continue;
    const scope = `${match[2]}/${match[3]}`;
    if (!scopes.has(scope.toLowerCase())) scopes.set(scope.toLowerCase(), scope);
  }
  return [...scopes.values()];
}

export async function readWorkspaceRepositories(
  exec: GitExec,
  cwd: string,
): Promise<ReadonlyArray<string>> {
  const result = await exec({ command: ["sh", "-c", REMOTES_SCRIPT], cwd, timeoutSeconds: 30 });
  if (result.exitCode !== 0) {
    throw invalid(
      "listIssues",
      result.stderr.trim() || "The workspace could not be read.",
      "command_failed",
    );
  }
  return githubRepositoriesOf(result.stdout);
}

const cursorKey = (scope: string) => `${PUBLIC_HOST} ${scope}`;

export function repositoriesOfCursors(cursors: IssueListCursors): ReadonlyArray<string> {
  return Object.keys(cursors).flatMap((key) => {
    const [host = "", scope = ""] = key.split(" ");
    return host.toLowerCase() === PUBLIC_HOST && REPOSITORY.test(scope) ? [scope] : [];
  });
}

function searchIssueOf(node: unknown, operation: string): RawSearchIssue {
  try {
    return decodeSearchIssue(node);
  } catch (cause) {
    throw new PaddockGitHubError({
      operation,
      failure: "invalid_response",
      detail: cause instanceof Error ? cause.message.slice(0, 500) : String(cause),
    });
  }
}

export async function listGitHubIssues(
  exec: GitExec,
  input: {
    readonly cwd: string;
    readonly projectId: ProjectId;
    readonly projectTitle: string;
    readonly repositories: ReadonlyArray<string>;
    readonly listing: IssueListInput;
  },
): Promise<IssueListResult> {
  const { listing, projectId } = input;
  const chosenHost = listing.host?.toLowerCase();
  const repositories =
    chosenHost === undefined || chosenHost === PUBLIC_HOST ? input.repositories : [];
  const reads = repositories.flatMap((scope) => {
    const cursor = listing.cursors?.[cursorKey(scope)];
    return listing.cursors !== undefined && cursor === undefined ? [] : [{ scope, cursor }];
  });
  const settled = await Promise.allSettled(
    reads.map(({ scope, cursor }) =>
      ghGraphQl(
        exec,
        "listIssues",
        input.cwd,
        {
          query: SEARCH_QUERY,
          variables: {
            q: searchQuery(scope, listing),
            cursor: cursor ?? null,
            rows: Math.min(listing.limit ?? 30, 100),
          },
        },
        RawSearch,
      ).then(({ viewer, search }) => ({
        viewer,
        search,
        issues: (search.nodes ?? []).flatMap((node) =>
          node?.["__typename"] === "Issue" ? [searchIssueOf(node, "listIssues")] : [],
        ),
      })),
    ),
  );
  const failures = settled.flatMap((answer) =>
    answer.status === "rejected" ? [answer.reason] : [],
  );
  if (failures.length > 0 && failures.length === settled.length) throw failures[0];
  const entries: IssueListEntry[] = [];
  const errors: IssueListProjectError[] = [];
  const nextCursors: Record<string, string> = {};
  const viewers: Record<string, string> = {};
  if (input.repositories.length === 0 && listing.cursors === undefined) {
    errors.push({
      projectId,
      projectTitle: input.projectTitle,
      message: mFallback(msg("No GitHub repository is checked out in this agent's workspace.")),
    });
  }
  settled.forEach((answer, index) => {
    const scope = reads[index]!.scope;
    if (answer.status === "rejected") {
      errors.push({
        projectId,
        projectTitle: scope,
        message: issueErrorDetail("listIssues", answer.reason),
      });
      return;
    }
    const { viewer, search, issues } = answer.value;
    const login = trimmed(viewer.login);
    if (login !== null) viewers[PUBLIC_HOST] = login;
    for (const issue of issues) {
      if (issue.repository.nameWithOwner.toLowerCase() !== scope.toLowerCase()) continue;
      entries.push({
        ...toSummary(issue, { host: PUBLIC_HOST, scope }, issue.comments.totalCount),
        projectId,
        projectTitle: scope,
      });
    }
    const next = trimmed(search.pageInfo.endCursor);
    if (search.pageInfo.hasNextPage === true && next !== null) nextCursors[cursorKey(scope)] = next;
  });
  const sortKey = listing.sort === "created" ? "createdAt" : "updatedAt";
  entries.sort((a, b) => Date.parse(b[sortKey]) - Date.parse(a[sortKey]));
  return {
    viewers,
    trackers:
      repositories.length === 0
        ? []
        : [
            {
              tracker: GITHUB_TRACKER,
              host: PUBLIC_HOST,
              projectCount: repositories.length,
              capabilities: CAPABILITIES,
              configured: true,
              detail: null,
            },
          ],
    entries,
    errors,
    nextCursors,
    scopes: repositories.map((scope) => ({
      projectId,
      tracker: GITHUB_TRACKER,
      host: PUBLIC_HOST,
      scope,
    })),
  };
}

export async function readGitHubIssue(
  exec: GitExec,
  cwd: string,
  ref: IssueRef,
): Promise<IssueDetail> {
  const { owner, name, number } = issueOf(ref, "getIssue");
  const { viewer, repository } = await ghGraphQl(
    exec,
    "getIssue",
    cwd,
    { query: DETAIL_QUERY, variables: { owner, name, number }, ...hostname(ref) },
    RawDetail,
  );
  const issue = repository?.issue;
  if (repository == null || issue == null) {
    throw invalid("getIssue", "GitHub could not find the requested issue.", "not_found");
  }
  const viewerLogin = trimmed(viewer.login);
  const links = new Map<string, IssueLinkedPullRequest>();
  for (const node of issue.closedByPullRequestsReferences?.nodes ?? []) {
    const link = node === null ? null : toLinkedPullRequest(node, true);
    if (link !== null) links.set(`${link.repository.toLowerCase()}#${link.number}`, link);
  }
  const events: IssueEvent[] = [];
  for (const item of issue.timelineItems.nodes ?? []) {
    if (item === null) continue;
    const source = item.source;
    if (
      item.__typename === "CrossReferencedEvent" &&
      source?.__typename === "PullRequest" &&
      source.repository != null
    ) {
      const link = toLinkedPullRequest(
        {
          number: source.number ?? 0,
          title: source.title ?? "",
          url: source.url ?? "",
          state: source.state ?? "",
          isDraft: source.isDraft ?? false,
          repository: source.repository,
        },
        false,
      );
      const key = link === null ? null : `${link.repository.toLowerCase()}#${link.number}`;
      if (link !== null && key !== null && !links.has(key)) links.set(key, link);
    }
    const fields = toEventFields(item);
    const id = trimmed(item.id);
    const createdAt = trimmed(item.createdAt);
    if (fields === null || id === null || createdAt === null) continue;
    events.push({ id, ...fields, actor: toActor(item.actor), createdAt });
  }
  const host = hostOf(ref);
  return {
    ...toSummary(
      issue,
      { host, scope: ref.scope },
      issue.comments.totalCount ?? issue.comments.nodes?.length ?? 0,
    ),
    projectId: ref.projectId,
    projectTitle: ref.scope,
    writable: true,
    capabilities: CAPABILITIES,
    viewerPermissions: toViewerPermissions(repository.viewerPermission, issue),
    states: ISSUE_STATES,
    viewer: viewerLogin,
    body: issue.body ?? "",
    reactions: toReactions(issue.reactionGroups, viewerLogin),
    comments: toComments(issue.comments, viewerLogin),
    commentsCursor: olderCursorOf(issue.comments),
    events,
    linkedPullRequests: [...links.values()],
  };
}

export async function readGitHubIssueComments(
  exec: GitExec,
  cwd: string,
  input: IssueCommentsPageInput,
): Promise<IssueCommentsPage> {
  const { owner, name, number } = issueOf(input, "getComments");
  const { viewer, repository } = await ghGraphQl(
    exec,
    "getComments",
    cwd,
    {
      query: COMMENTS_QUERY,
      variables: { owner, name, number, cursor: input.cursor },
      ...hostname(input),
    },
    RawCommentsPage,
  );
  const comments = repository?.issue?.comments;
  if (comments === undefined) {
    throw invalid("getComments", "GitHub could not find the requested issue.", "not_found");
  }
  return {
    comments: toComments(comments, trimmed(viewer.login)),
    nextCursor: olderCursorOf(comments),
  };
}

export async function readGitHubIssueCandidates(
  exec: GitExec,
  cwd: string,
  input: IssueCandidatesInput,
): Promise<IssueCandidates> {
  const { owner, name } = repositoryOf(input.scope, "listCandidates");
  const { repository } = await ghGraphQl(
    exec,
    "listCandidates",
    cwd,
    {
      query: CANDIDATES_QUERY,
      variables: { owner, name, query: trimmed(input.query) },
      ...hostname(input),
    },
    RawCandidates,
  );
  if (repository === null) {
    throw invalid("listCandidates", "GitHub could not find the repository.", "not_found");
  }
  const { labels, assignableUsers } = repository;
  return {
    labels: (labels?.nodes ?? []).flatMap((label) =>
      label === null
        ? []
        : [
            {
              name: label.name,
              color: trimmed(label.color),
              description: label.description ?? null,
            },
          ],
    ),
    assignees: toActors(assignableUsers.nodes).map((actor) => ({ ...actor, id: actor.login })),
    assigneeSearch: assignableUsers.pageInfo.hasNextPage === true,
    truncated:
      labels?.pageInfo.hasNextPage === true || assignableUsers.pageInfo.hasNextPage === true,
  };
}

function names(value: string | ReadonlyArray<string> | undefined): ReadonlyArray<string> {
  return (typeof value === "string" ? value.split(",") : (value ?? []))
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
}

function fieldMarkdown(field: typeof FormField.Type): string {
  const attributes = field.attributes;
  if (field.type === "markdown") return attributes?.value ?? "";
  const sections = [`### ${attributes?.label ?? field.id ?? field.type}`];
  if (attributes?.description) sections.push(attributes.description);
  if (field.validations?.required) sections.push("Required.");
  if (attributes?.placeholder)
    sections.push(`Example:\n> ${attributes.placeholder.trim().replaceAll("\n", "\n> ")}`);
  if (attributes?.render) sections.push(`Format: ${attributes.render}`);
  if (field.validations?.accept) sections.push(`Accepted files: ${field.validations.accept}`);
  const options = attributes?.options ?? [];
  if (field.type === "checkboxes") {
    sections.push(
      options
        .map((option) => {
          const label = typeof option === "string" ? option : option.label;
          const required = typeof option !== "string" && option.required;
          return `- [ ] ${label}${required ? " (required)" : ""}`;
        })
        .join("\n"),
    );
  } else if (field.type === "dropdown") {
    const defaults = attributes?.default;
    const defaultIndices = typeof defaults === "number" ? [defaults] : (defaults ?? []);
    sections.push(attributes?.multiple ? "Choose one or more:" : "Choose one:");
    sections.push(
      options
        .map((option, index) => {
          const label = typeof option === "string" ? option : option.label;
          return `- ${label}${defaultIndices.includes(index) ? " (default)" : ""}`;
        })
        .join("\n"),
    );
  }
  if (attributes?.value) sections.push(attributes.value);
  return sections.filter(Boolean).join("\n\n");
}

export async function readGitHubIssueTemplates(
  exec: GitExec,
  cwd: string,
  input: IssueScopeRef,
): Promise<IssueTemplateList> {
  const { owner, name } = repositoryOf(input.scope, "listTemplates");
  const { repository } = await ghGraphQl(
    exec,
    "listTemplates",
    cwd,
    { query: TEMPLATES_QUERY, variables: { owner, name }, ...hostname(input) },
    RawTemplates,
  );
  if (repository === null) {
    throw invalid("listTemplates", "GitHub could not find the repository.", "not_found");
  }
  const templates = new Map<string, IssueTemplate>();
  for (const template of repository.issueTemplates ?? []) {
    const key = trimmed(template?.filename);
    const title = trimmed(template?.name);
    if (template == null || key === null || title === null) continue;
    templates.set(key.slice(key.lastIndexOf("/") + 1), {
      key,
      name: title,
      about: template.about ?? "",
      title: template.title ?? "",
      body: template.body ?? "",
      labels: (template.labels?.nodes ?? []).flatMap((node) => trimmed(node?.name) ?? []),
      assignees: (template.assignees.nodes ?? []).flatMap((node) => trimmed(node?.login) ?? []),
    });
  }
  let blankIssuesEnabled = true;
  for (const entry of repository.templateDirectory?.entries ?? []) {
    if (!/\.ya?ml$/i.test(entry.name)) continue;
    const text = entry.object?.text;
    if (entry.object?.isTruncated === true || text == null) {
      throw invalid(
        "listTemplates",
        "GitHub returned incomplete issue template contents.",
        "command_failed",
      );
    }
    const isConfig = /^config\.ya?ml$/i.test(entry.name);
    let document: unknown;
    try {
      document = parseYaml(text);
      if (isConfig) {
        blankIssuesEnabled = decodeConfig(document ?? {}).blank_issues_enabled ?? true;
        continue;
      }
      const form = decodeForm(document);
      templates.set(entry.name, {
        key: entry.name,
        name: form.name,
        about: form.description,
        title: form.title ?? "",
        labels: names(form.labels),
        assignees: names(form.assignees),
        body: form.body.map(fieldMarkdown).filter(Boolean).join("\n\n"),
      });
    } catch (cause) {
      if (!isConfig) continue;
      throw invalid(
        "listTemplates",
        `The repository has an unreadable issue template configuration: ${issueErrorDetail("listTemplates", cause)}`,
        "command_failed",
      );
    }
  }
  return { templates: [...templates.values()], blankIssuesEnabled };
}

async function verifiedIssue(exec: GitExec, cwd: string, input: IssueRef, operation: string) {
  const target = issueOf(input, operation);
  const { repository } = await ghGraphQl(
    exec,
    operation,
    cwd,
    {
      query: ISSUE_NODE_QUERY,
      variables: { owner: target.owner, name: target.name, number: target.number },
      ...hostname(input),
    },
    RawIssueNode,
  );
  const issue = repository?.issue;
  if (issue == null) {
    throw invalid(operation, "GitHub could not find the requested issue.", "not_found");
  }
  return { ...target, state: issue.state, stateReason: issue.stateReason ?? null };
}

const appliedNames = (applied: typeof RawApplied.Type) => ({
  labels: applied.labels.map((label) =>
    (typeof label === "string" ? label : label.name).trim().toLowerCase(),
  ),
  assignees: applied.assignees.map((assignee) => assignee.login.trim().toLowerCase()),
});

const sameNames = (wanted: ReadonlyArray<string>, applied: ReadonlyArray<string>) => {
  const names = new Set(wanted.map((name) => name.trim().toLowerCase()));
  return names.size === new Set(applied).size && [...names].every((name) => applied.includes(name));
};

function droppedNames(
  wanted: {
    readonly labels?: ReadonlyArray<string> | undefined;
    readonly assignees?: ReadonlyArray<string> | undefined;
  },
  applied: typeof RawApplied.Type,
) {
  const { labels, assignees } = appliedNames(applied);
  return (
    (wanted.labels !== undefined && !sameNames(wanted.labels, labels)) ||
    (wanted.assignees !== undefined && !sameNames(wanted.assignees, assignees))
  );
}

export async function createGitHubIssue(
  exec: GitExec,
  cwd: string,
  input: IssueCreateInput,
): Promise<IssueCreateResult> {
  const { owner, name } = repositoryOf(input.scope, "create");
  const created = await ghApi(
    exec,
    "create",
    cwd,
    {
      path: `repos/${owner}/${name}/issues`,
      method: "POST",
      body: {
        title: input.title,
        body: input.body,
        labels: input.labels,
        assignees: input.assignees,
      },
      ...hostname(input),
    },
    RawCreated,
  );
  if (droppedNames(input, created)) {
    throw invalid(
      "create",
      `GitHub created #${created.number} without the labels or assignees. Setting them needs triage access to the repository.`,
      "command_failed",
    );
  }
  return { key: String(created.number), displayKey: `#${created.number}`, url: created.html_url };
}

export async function commentOnGitHubIssue(
  exec: GitExec,
  cwd: string,
  input: IssueCommentInput,
): Promise<void> {
  if (input.body.trim().length === 0) {
    throw invalid("comment", "A comment needs some text.", "command_failed");
  }
  const { path } = await verifiedIssue(exec, cwd, input, "comment");
  await ghApi(
    exec,
    "comment",
    cwd,
    { path: `${path}/comments`, method: "POST", body: { body: input.body }, ...hostname(input) },
    Schema.Unknown,
  );
}

export async function updateGitHubIssue(
  exec: GitExec,
  cwd: string,
  input: IssueUpdateInput,
): Promise<void> {
  const body = {
    ...(input.title === undefined ? {} : { title: input.title }),
    ...(input.body === undefined ? {} : { body: input.body }),
    ...(input.labels === undefined ? {} : { labels: input.labels }),
    ...(input.assignees === undefined ? {} : { assignees: input.assignees }),
  };
  if (Object.keys(body).length === 0) {
    throw invalid("update", "Nothing was asked to change.", "command_failed");
  }
  const { path } = await verifiedIssue(exec, cwd, input, "update");
  const applied = await ghApi(
    exec,
    "update",
    cwd,
    { path, method: "PATCH", body, ...hostname(input) },
    RawApplied,
  );
  if (droppedNames(input, applied)) {
    throw invalid(
      "update",
      "GitHub did not apply the labels or assignees. Changing them needs triage access to the repository.",
      "command_failed",
    );
  }
}

export async function setGitHubIssueState(
  exec: GitExec,
  cwd: string,
  input: IssueSetStateInput,
): Promise<void> {
  const wanted = ISSUE_STATES.find((state) => state.name === input.state);
  if (wanted === undefined) {
    throw invalid("setState", `A GitHub issue has no "${input.state}" state.`, "command_failed");
  }
  const { path, state, stateReason } = await verifiedIssue(exec, cwd, input, "setState");
  const reason = wanted.closeReason?.replace("-", "_");
  if (
    reason !== undefined &&
    state.toUpperCase() === "CLOSED" &&
    stateReason?.toLowerCase() !== reason
  ) {
    throw invalid(
      "setState",
      "GitHub cannot change why a closed issue was closed. Reopen it, then close it again.",
      "command_failed",
    );
  }
  await ghApi(
    exec,
    "setState",
    cwd,
    {
      path,
      method: "PATCH",
      body: { state: wanted.category, ...(reason === undefined ? {} : { state_reason: reason }) },
      ...hostname(input),
    },
    Schema.Unknown,
  );
}

export async function reactToGitHubIssue(
  exec: GitExec,
  cwd: string,
  input: IssueReactionInput,
): Promise<void> {
  const { owner, name, number } = issueOf(input, "setReaction");
  const scope = await ghGraphQl(
    exec,
    "setReaction",
    cwd,
    {
      query: SUBJECT_QUERY,
      variables: {
        owner,
        name,
        number,
        commentId: input.subjectId ?? "",
        withComment: input.subjectId !== undefined,
      },
      ...hostname(input),
    },
    RawSubject,
  );
  const issueId = scope.repository?.issue?.id;
  if (issueId === undefined) {
    throw invalid("setReaction", "GitHub could not find the requested issue.", "not_found");
  }
  if (input.subjectId !== undefined && scope.node?.issue?.id !== issueId) {
    throw invalid(
      "setReaction",
      "The comment does not belong to the selected issue.",
      "command_failed",
    );
  }
  await ghGraphQl(
    exec,
    "setReaction",
    cwd,
    {
      query: input.reacted ? ADD_REACTION : REMOVE_REACTION,
      variables: {
        subjectId: input.subjectId ?? issueId,
        content: GITHUB_BY_REACTION[input.content],
      },
      ...hostname(input),
    },
    Schema.Unknown,
  );
}

function issueErrorDetail(operation: string, cause: unknown): string {
  const detail = (cause instanceof Error ? cause.message : String(cause)).trim();
  return detail.length > 0
    ? detail
    : new PaddockGitHubError({ operation, failure: "command_failed", detail: "" }).message;
}

const RATE_LIMITED = /rate limit|HTTP 429|abuse detection/i;

export function toIssueError(operation: string, cause: unknown): IssueOperationError {
  const reason = !isPaddockGitHubError(cause)
    ? undefined
    : RATE_LIMITED.test(cause.detail)
      ? ("rate-limited" as const)
      : cause.failure === "not_found"
        ? ("not-found" as const)
        : undefined;
  return new IssueOperationError({
    operation,
    detail: issueErrorDetail(operation, cause),
    ...(reason === undefined ? {} : { reason }),
    cause,
  });
}
