import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { ApiConfig, type GitHubConfig } from "../config.ts";
import type { PullRequestRef, PullRequestStatus } from "../contract/github.ts";

/** What `gh` needs for pull requests, checks, reviews and issues, plus pushes that touch workflows. */
export const OAUTH_SCOPES = "repo read:org workflow";

export class GitHubError extends Schema.TaggedError<GitHubError>()("GitHubError", {
  reason: Schema.Literals(["unauthorized", "not_found", "rate_limited", "unavailable"]),
  message: Schema.String,
}) {}

export type PullRequestRead = Omit<PullRequestStatus, "sessionId" | "key" | "agentId" | "syncedAt">;

const TokenResponse = Schema.Struct({
  access_token: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
});

const Viewer = Schema.Struct({ id: Schema.Int, login: Schema.String });

const PullRequestNode = Schema.Struct({
  url: Schema.String,
  number: Schema.Int,
  title: Schema.String,
  state: Schema.Literals(["OPEN", "CLOSED", "MERGED"]),
  isDraft: Schema.Boolean,
  mergeable: Schema.Literals(["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
  reviewDecision: Schema.NullOr(
    Schema.Literals(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"]),
  ),
  headRefName: Schema.String,
  baseRefName: Schema.String,
  updatedAt: Schema.NullOr(Schema.String),
  closedAt: Schema.NullOr(Schema.String),
  repository: Schema.Struct({ nameWithOwner: Schema.String }),
  commits: Schema.Struct({
    nodes: Schema.Array(
      Schema.Struct({
        commit: Schema.Struct({
          statusCheckRollup: Schema.NullOr(Schema.Struct({ state: Schema.String })),
        }),
      }),
    ),
  }),
});

const GraphQlResponse = Schema.Struct({
  data: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        repository: Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(PullRequestNode) })),
      }),
    ),
  ),
  errors: Schema.optionalKey(
    Schema.Array(Schema.Struct({ type: Schema.optionalKey(Schema.String) })),
  ),
});

const PULL_REQUEST_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      url number title state isDraft mergeable reviewDecision headRefName baseRefName updatedAt closedAt
      repository { nameWithOwner }
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
    }
  }
}`;

const checksState = (rollup: string | undefined): PullRequestRead["checks"] => {
  switch (rollup) {
    case "SUCCESS":
      return "passing";
    case "FAILURE":
    case "ERROR":
      return "failing";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    default:
      return null;
  }
};

const toRead = (node: typeof PullRequestNode.Type): PullRequestRead => ({
  url: node.url,
  repository: node.repository.nameWithOwner,
  number: node.number,
  title: node.title,
  state: node.state === "OPEN" ? "open" : node.state === "MERGED" ? "merged" : "closed",
  draft: node.isDraft,
  headBranch: node.headRefName,
  baseBranch: node.baseRefName,
  checks: checksState(node.commits.nodes[0]?.commit.statusCheckRollup?.state),
  review:
    node.reviewDecision === null
      ? null
      : node.reviewDecision === "APPROVED"
        ? "approved"
        : node.reviewDecision === "CHANGES_REQUESTED"
          ? "changes_requested"
          : "review_required",
  mergeable:
    node.mergeable === "MERGEABLE"
      ? "mergeable"
      : node.mergeable === "CONFLICTING"
        ? "conflicting"
        : "unknown",
  updatedAt: node.updatedAt,
  closedAt: node.closedAt,
});

export interface GitHubApiShape {
  readonly config: Option.Option<GitHubConfig>;
  readonly authorizeUrl: (
    github: GitHubConfig,
    input: { readonly state: string; readonly codeChallenge: string; readonly redirectUri: string },
  ) => string;
  readonly exchangeCode: (
    github: GitHubConfig,
    input: { readonly code: string; readonly verifier: string; readonly redirectUri: string },
  ) => Effect.Effect<{ readonly token: string; readonly scopes: string }, GitHubError>;
  readonly viewer: (
    github: GitHubConfig,
    token: string,
  ) => Effect.Effect<typeof Viewer.Type, GitHubError>;
  /** Revokes the token, or with `grant` every token of the user's authorization of the app. */
  readonly revoke: (
    github: GitHubConfig,
    token: string,
    scope: "token" | "grant",
  ) => Effect.Effect<void>;
  readonly pullRequest: (
    github: GitHubConfig,
    token: string,
    ref: PullRequestRef,
  ) => Effect.Effect<PullRequestRead, GitHubError>;
}

/** The few GitHub calls Padcode makes itself: the OAuth exchange and pull request reads. */
export class GitHubApi extends Context.Service<GitHubApi, GitHubApiShape>()(
  "@t3tools/padcode-api/github/api/GitHubApi",
) {}

const unavailable = (message: string) => new GitHubError({ reason: "unavailable", message });

const refusal = (response: HttpClientResponse.HttpClientResponse) => {
  const remaining = response.headers["x-ratelimit-remaining"];
  if (response.status === 401) {
    return new GitHubError({ reason: "unauthorized", message: "GitHub refused the token" });
  }
  if (response.status === 429 || (response.status === 403 && remaining === "0")) {
    return new GitHubError({ reason: "rate_limited", message: "GitHub rate limit reached" });
  }
  if (response.status === 404) {
    return new GitHubError({ reason: "not_found", message: "GitHub has no such resource" });
  }
  return unavailable(`GitHub answered ${response.status}`);
};

export const layer = Layer.effect(GitHubApi)(
  Effect.gen(function* () {
    const { github: config } = yield* ApiConfig;
    const http = (yield* HttpClient.HttpClient).pipe(HttpClient.timeout(Duration.seconds(20)));
    const execute = (request: HttpClientRequest.HttpClientRequest) =>
      http.execute(request.pipe(HttpClientRequest.setHeader("user-agent", "padcode"))).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.mapError(() => unavailable("GitHub did not answer")),
      );
    const apiRequest = (
      github: GitHubConfig,
      token: string,
      request: HttpClientRequest.HttpClientRequest,
    ) =>
      request.pipe(
        HttpClientRequest.prependUrl(github.apiUrl),
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.setHeader("accept", "application/vnd.github+json"),
        HttpClientRequest.setHeader("x-github-api-version", "2022-11-28"),
      );

    return GitHubApi.of({
      config,
      authorizeUrl: (github, input) => {
        const url = new URL("/login/oauth/authorize", github.webUrl);
        url.searchParams.set("client_id", github.clientId);
        url.searchParams.set("redirect_uri", input.redirectUri);
        url.searchParams.set("scope", OAUTH_SCOPES);
        url.searchParams.set("state", input.state);
        url.searchParams.set("code_challenge", input.codeChallenge);
        url.searchParams.set("code_challenge_method", "S256");
        url.searchParams.set("allow_signup", "true");
        return url.toString();
      },
      exchangeCode: Effect.fn("GitHubApi.exchangeCode")(function* (github, input) {
        const response = yield* execute(
          HttpClientRequest.post(`${github.webUrl}/login/oauth/access_token`).pipe(
            HttpClientRequest.acceptJson,
            HttpClientRequest.bodyUrlParams({
              client_id: github.clientId,
              client_secret: Redacted.value(github.clientSecret),
              code: input.code,
              redirect_uri: input.redirectUri,
              code_verifier: input.verifier,
            }),
          ),
        );
        if (response.status !== 200) return yield* refusal(response);
        const body = yield* HttpClientResponse.schemaBodyJson(TokenResponse)(response).pipe(
          Effect.mapError(() => unavailable("GitHub sent an unreadable token response")),
        );
        if (body.access_token === undefined) {
          return yield* unavailable(`GitHub refused the code: ${body.error ?? "no token"}`);
        }
        return { token: body.access_token, scopes: body.scope ?? "" };
      }),
      viewer: Effect.fn("GitHubApi.viewer")(function* (github, token) {
        const response = yield* execute(apiRequest(github, token, HttpClientRequest.get("/user")));
        if (response.status !== 200) return yield* refusal(response);
        return yield* HttpClientResponse.schemaBodyJson(Viewer)(response).pipe(
          Effect.mapError(() => unavailable("GitHub sent an unreadable user")),
        );
      }),
      revoke: Effect.fn("GitHubApi.revoke")(function* (github, token, scope) {
        const response = yield* execute(
          HttpClientRequest.delete(
            `${github.apiUrl}/applications/${github.clientId}/${scope}`,
          ).pipe(
            HttpClientRequest.basicAuth(github.clientId, Redacted.value(github.clientSecret)),
            HttpClientRequest.setHeader("accept", "application/vnd.github+json"),
            HttpClientRequest.bodyJsonUnsafe({ access_token: token }),
          ),
        ).pipe(Effect.option);
        if (
          response._tag === "Some" &&
          (response.value.status === 204 || response.value.status === 404)
        ) {
          return;
        }
        yield* Effect.logWarning("GitHub did not revoke the token");
      }),
      pullRequest: Effect.fn("GitHubApi.pullRequest")(function* (github, token, ref) {
        const response = yield* execute(
          apiRequest(
            github,
            token,
            HttpClientRequest.post("/graphql").pipe(
              HttpClientRequest.bodyJsonUnsafe({
                query: PULL_REQUEST_QUERY,
                variables: { owner: ref.owner, name: ref.name, number: ref.number },
              }),
            ),
          ),
        );
        if (response.status !== 200) return yield* refusal(response);
        const body = yield* HttpClientResponse.schemaBodyJson(GraphQlResponse)(response).pipe(
          Effect.mapError(() => unavailable("GitHub sent an unreadable pull request")),
        );
        const node = body.data?.repository?.pullRequest;
        if (node) return toRead(node);
        if (body.errors?.some((error) => error.type === "RATE_LIMITED")) {
          return yield* new GitHubError({
            reason: "rate_limited",
            message: "GitHub rate limit reached",
          });
        }
        if (
          body.errors === undefined ||
          body.errors.every((error) => error.type === "NOT_FOUND" || error.type === "FORBIDDEN")
        ) {
          return yield* new GitHubError({ reason: "not_found", message: "No such pull request" });
        }
        return yield* unavailable("GitHub could not read the pull request");
      }),
    });
  }),
).pipe(Layer.provide(FetchHttpClient.layer));
