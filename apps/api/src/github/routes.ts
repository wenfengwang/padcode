import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";

import * as Auth from "../auth.ts";
import { ApiConfig, type GitHubConfig } from "../config.ts";
import { type GitHubStatus, PullRequestStatus } from "../contract/github.ts";
import {
  decrypt,
  encrypt,
  pkceChallenge,
  randomToken,
  sha256,
  timingSafeEqualStrings,
} from "../crypto.ts";
import { ApiError } from "../http.ts";
import { userPaddock } from "../paddock.ts";
import * as Pages from "../pages.ts";
import * as Store from "../store.ts";
import {
  deleteAccount,
  disabled,
  pendingAad,
  readAccount,
  saveAccount,
  setAgentsSynced,
  statusOf,
  syncAgentSecrets,
  tokenKey,
} from "./accounts.ts";
import { GitHubApi } from "./api.ts";
import { currentLink } from "./tracker.ts";

const CALLBACK_PATH = "/github/connect/callback";
const APP_CALLBACK_PATH = "/github/connect/app-callback";
const STATE_TTL = Duration.minutes(10);
const APP_CODE_TTL = Duration.minutes(2);
const MAX_RETURN_TO = 512;

const noStore = { "cache-control": "no-store" };
const json = (body: unknown) => HttpServerResponse.jsonUnsafe(body, { headers: noStore });

const htmlPage = (body: string, status: number) =>
  HttpServerResponse.text(body, {
    status,
    contentType: "text/html; charset=utf-8",
    headers: noStore,
  });

const invalid = (message: string) =>
  new ApiError({ status: 400, code: "invalid_request", message });

const decodeStatus = Schema.decodeUnknownOption(PullRequestStatus);

const searchParam = (params: HttpServerRequest.ParsedSearchParams["Service"], name: string) => {
  const value = params[name];
  return typeof value === "string" ? value : undefined;
};

/** A path in the web app; anything else could send the browser to another site. */
const isWebPath = (value: string) =>
  value.length <= MAX_RETURN_TO &&
  value.startsWith("/") &&
  !value.startsWith("//") &&
  !/[\\\s]/.test(value);

const AppStartBody = Schema.Struct({ appChallenge: Schema.String });
const FinishBody = Schema.Struct({ code: Schema.String, codeVerifier: Schema.String });

const body = <A>(schema: Schema.Decoder<A>, message: string) =>
  HttpServerRequest.schemaBodyJson(schema, { onExcessProperty: "error" }).pipe(
    Effect.mapError(() => invalid(message)),
  );

const routes = Effect.gen(function* () {
  const config = yield* ApiConfig;
  const api = yield* GitHubApi;
  const redirectUri = new URL(CALLBACK_PATH, config.publicUrl).toString();
  const requireGitHub = Effect.fromOption(api.config).pipe(Effect.mapError(() => disabled));

  const beginAuthorization = Effect.fn("GitHub.beginAuthorization")(function* (
    github: GitHubConfig,
    input: {
      readonly userId: string;
      readonly client: "web" | "app";
      readonly returnTo: string | null;
      readonly appChallenge: string | null;
    },
  ) {
    const sql = yield* SqlClient.SqlClient;
    const state = randomToken();
    const verifier = randomToken(48);
    yield* sql`DELETE FROM github_oauth_states WHERE expires_at < now()`;
    yield* sql`
      INSERT INTO github_oauth_states
        (state_hash, user_id, verifier, client, return_to, app_challenge, expires_at)
      VALUES (${sha256(state)}, ${input.userId}, ${verifier}, ${input.client}, ${input.returnTo},
        ${input.appChallenge}, now() + ${Duration.toMillis(STATE_TTL)} * interval '1 millisecond')
    `;
    return api.authorizeUrl(github, {
      state,
      codeChallenge: pkceChallenge(verifier),
      redirectUri,
    });
  });

  const connectAccount = Effect.fn("GitHub.connectAccount")(function* (
    github: GitHubConfig,
    userId: string,
    account: {
      readonly githubId: number;
      readonly login: string;
      readonly scopes: string;
      readonly token: string;
    },
  ) {
    const previous = yield* readAccount(github, userId);
    const version = yield* saveAccount(github, userId, account);
    const synced = yield* syncAgentSecrets(
      yield* userPaddock.pipe(Effect.provideService(Auth.CurrentUser, { userId, email: null })),
      account.token,
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning("could not give the agents the GitHub token", {
          userId,
          code: error.code,
        }).pipe(Effect.as(undefined)),
      ),
    );
    if (synced?.failed === 0) yield* setAgentsSynced(userId, version);
    if (previous?.token !== undefined && Redacted.value(previous.token) !== account.token) {
      yield* api.revoke(github, Redacted.value(previous.token), "token");
    }
    yield* Effect.logInfo("GitHub connected", { userId, login: account.login, ...synced });
  });

  const status = Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    if (Option.isNone(api.config)) {
      return json({
        enabled: false,
        connected: false,
        login: null,
        needsReconnect: false,
      } satisfies GitHubStatus);
    }
    return json(statusOf(yield* readAccount(api.config.value, user.userId)));
  });

  const start = Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const github = yield* requireGitHub;
    const params = yield* HttpServerRequest.ParsedSearchParams;
    const returnTo = searchParam(params, "return_to") ?? "/";
    if (!isWebPath(returnTo)) return yield* invalid("return_to must be a path in the web app");
    const location = yield* beginAuthorization(github, {
      userId: user.userId,
      client: "web",
      returnTo,
      appChallenge: null,
    });
    return HttpServerResponse.redirect(location, { headers: noStore });
  });

  const appStart = Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const github = yield* requireGitHub;
    const { appChallenge } = yield* body(AppStartBody, "The body must be {appChallenge}");
    if (!/^[A-Za-z0-9_-]{43}$/.test(appChallenge)) {
      return yield* invalid("appChallenge must be a base64url SHA-256 PKCE challenge");
    }
    const url = yield* beginAuthorization(github, {
      userId: user.userId,
      client: "app",
      returnTo: null,
      appChallenge,
    });
    return json({ url });
  });

  const callback = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpServerRequest.ParsedSearchParams;
    const failPage = (message: string, status: number) =>
      htmlPage(Pages.errorPage(message, config.webUrl), status);
    if (Option.isNone(api.config)) return failPage("GitHub is not set up on this server.", 404);
    const github = api.config.value;

    const state = searchParam(params, "state");
    const [pending] =
      state === undefined
        ? []
        : yield* sql<{
            readonly user_id: string;
            readonly verifier: string;
            readonly client: "web" | "app";
            readonly return_to: string | null;
            readonly app_challenge: string | null;
          }>`
            DELETE FROM github_oauth_states
            WHERE state_hash = ${sha256(state)} AND token_ciphertext IS NULL AND expires_at > now()
            RETURNING user_id, verifier, client, return_to, app_challenge
          `;
    if (pending === undefined) {
      return failPage("The GitHub connection expired or was started elsewhere. Try again.", 400);
    }

    const back = (outcome: "connected" | "cancelled" | "failed") => {
      const location = new URL(pending.return_to ?? "/", config.webUrl);
      location.searchParams.set("github", outcome);
      return HttpServerResponse.redirect(location, { headers: noStore });
    };

    const toApp = (params: Record<string, string>) => {
      const location = new URL(APP_CALLBACK_PATH, config.publicUrl);
      for (const [name, value] of Object.entries(params)) location.searchParams.set(name, value);
      return HttpServerResponse.redirect(location, { headers: noStore });
    };

    if (pending.client === "web") {
      const credential = Auth.requestCredential(config, request);
      const session =
        credential?.source === "cookie" ? yield* Store.sessionUser(credential.token) : undefined;
      if (session?.userId !== pending.user_id) {
        return failPage("Finish connecting GitHub in the browser you started it from.", 403);
      }
    }

    if (searchParam(params, "error") !== undefined) {
      return pending.client === "web" ? back("cancelled") : toApp({ error: "cancelled" });
    }
    const code = searchParam(params, "code");
    if (code === undefined) return failPage("GitHub sent no code.", 400);

    const connected = yield* Effect.gen(function* () {
      const exchanged = yield* api.exchangeCode(github, {
        code,
        verifier: pending.verifier,
        redirectUri,
      });
      const viewer = yield* api.viewer(github, exchanged.token);
      return {
        githubId: viewer.id,
        login: viewer.login,
        scopes: exchanged.scopes,
        token: exchanged.token,
      };
    }).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("GitHub connect failed", {
          userId: pending.user_id,
          reason: error.message,
        }),
      ),
      Effect.option,
    );
    if (Option.isNone(connected)) {
      return pending.client === "web" ? back("failed") : toApp({ error: "failed" });
    }

    if (pending.client === "web") {
      yield* connectAccount(github, pending.user_id, connected.value);
      return back("connected");
    }

    const appCode = randomToken();
    const account = connected.value;
    yield* sql`
      INSERT INTO github_oauth_states
        (state_hash, user_id, verifier, client, app_challenge, github_id, login, scopes,
          token_ciphertext, expires_at)
      VALUES (${sha256(appCode)}, ${pending.user_id}, '', 'app', ${pending.app_challenge},
        ${account.githubId}, ${account.login}, ${account.scopes},
        ${encrypt(tokenKey(github), account.token, pendingAad(pending.user_id))},
        now() + ${Duration.toMillis(APP_CODE_TTL)} * interval '1 millisecond')
    `;
    return toApp({ code: appCode });
  });

  const appCallback = Effect.succeed(htmlPage(Pages.githubAppCallbackPage(), 200));

  const finish = Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const github = yield* requireGitHub;
    const sql = yield* SqlClient.SqlClient;
    const input = yield* body(FinishBody, "The body must be {code, codeVerifier}");
    const [pending] = yield* sql<{
      readonly user_id: string;
      readonly app_challenge: string | null;
      readonly github_id: string;
      readonly login: string;
      readonly scopes: string;
      readonly token_ciphertext: Uint8Array;
    }>`
      DELETE FROM github_oauth_states
      WHERE state_hash = ${sha256(input.code)} AND user_id = ${user.userId}
        AND token_ciphertext IS NOT NULL AND expires_at > now()
      RETURNING user_id, app_challenge, github_id, login, scopes, token_ciphertext
    `;
    if (
      pending === undefined ||
      pending.app_challenge === null ||
      !timingSafeEqualStrings(pkceChallenge(input.codeVerifier), pending.app_challenge)
    ) {
      return yield* new ApiError({
        status: 400,
        code: "invalid_code",
        message: "The GitHub connection expired or belongs to another sign-in. Try again.",
      });
    }
    const token = yield* Effect.try({
      try: () => decrypt(tokenKey(github), pending.token_ciphertext, pendingAad(user.userId)),
      catch: () => new ApiError({ status: 400, code: "invalid_code", message: "Try again." }),
    });
    yield* connectAccount(github, user.userId, {
      githubId: Number(pending.github_id),
      login: pending.login,
      scopes: pending.scopes,
      token,
    });
    return json(statusOf({ login: pending.login, needsReconnect: false }));
  });

  const disconnect = Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const github = yield* requireGitHub;
    const account = yield* readAccount(github, user.userId);
    yield* deleteAccount(user.userId);
    if (account?.token !== undefined) {
      yield* api.revoke(github, Redacted.value(account.token), "grant");
    }
    const synced = yield* syncAgentSecrets(yield* userPaddock, undefined);
    if (synced.failed > 0) {
      return yield* new ApiError({
        status: 502,
        code: "agents_not_updated",
        message: "GitHub is disconnected, but some agents still hold the old token. Try again.",
      });
    }
    return HttpServerResponse.empty({ status: 204 });
  });

  const pullRequestStatuses = Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly status: unknown }>`
      SELECT p.status FROM github_pull_requests p JOIN github_accounts a USING (user_id)
      WHERE p.user_id = ${user.userId} AND p.status IS NOT NULL AND NOT p.missing
        AND p.agent_id = p.status->>'agentId' AND p.session_id = p.status->>'sessionId'
        AND p.pr_key = p.status->>'key' AND p.url = p.status->>'url'
      ORDER BY p.session_id
    `;
    const statuses = rows.flatMap((row) => Option.toArray(decodeStatus(row.status)));
    const data = yield* Effect.filter(statuses, (status) => currentLink(user.userId, status), {
      concurrency: 4,
    });
    return json({ data });
  });

  const authenticated = Layer.mergeAll(
    HttpRouter.add("GET", "/github", status),
    HttpRouter.add("DELETE", "/github", disconnect),
    HttpRouter.add("GET", "/github/connect/start", start),
    HttpRouter.add("POST", "/github/connect/app", appStart),
    HttpRouter.add("POST", "/github/connect/finish", finish),
    HttpRouter.add("GET", "/github/pr-status", pullRequestStatuses),
  ).pipe(Layer.provide(Auth.layerMiddleware));

  return Layer.mergeAll(
    authenticated,
    HttpRouter.add("GET", CALLBACK_PATH, callback),
    HttpRouter.add("GET", APP_CALLBACK_PATH, appCallback),
  );
});

/**
 * GitHub account connection (web redirect, or app PKCE code + finish) and pull request status.
 * On connect the token becomes `GITHUB_TOKEN` on every Padcode agent of the user.
 */
export const layer = Layer.unwrap(routes);
