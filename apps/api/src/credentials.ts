import { Paddock } from "@paddockai/server";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";

import { ApiConfig, type DevLoginConfig, type PaddockLoginConfig } from "./config.ts";
import { decrypt, deriveKey, encrypt } from "./crypto.ts";
import { ApiError, isApiError } from "./http.ts";
import * as OAuth from "./oauth.ts";

export interface PaddockCredential {
  readonly baseUrl: string;
  readonly projectId: string;
  readonly grantId?: Effect.Effect<string | null, ApiError>;
  readonly credential: () => Promise<string>;
  readonly renew?: (stale: string) => Promise<void>;
  readonly fetch?: typeof globalThis.fetch;
}

/**
 * How the server acts as a user in Paddock: the Paddock API, the user's bound project and the
 * credential for it, read again for every request so a refreshed one applies at once. The only
 * place that knows how that credential is obtained.
 */
export class PaddockCredentials extends Context.Service<
  PaddockCredentials,
  { readonly forUser: (userId: string) => Effect.Effect<PaddockCredential, ApiError> }
>()("@t3tools/padcode-api/credentials/PaddockCredentials") {}

export const paddockClient = (credential: PaddockCredential) =>
  new Paddock({
    credential: credential.credential,
    baseUrl: credential.baseUrl,
    ...(credential.renew === undefined ? {} : { renew: credential.renew }),
    ...(credential.fetch === undefined ? {} : { fetch: credential.fetch }),
  });

export const DEV_USER_ID = "dev";

const REFRESH_BEFORE = Duration.minutes(5);
const REJECTION_CHECK_EVERY = Duration.seconds(30);
const FORCED_REFRESH_EVERY = Duration.seconds(30);
const REFRESH_LOCK = 2_002;

const noCredential = new ApiError({
  status: 409,
  code: "no_paddock_credential",
  message: "Sign in again to reconnect Padcode to Paddock",
});

const tokenKey = (login: PaddockLoginConfig) =>
  deriveKey(Redacted.value(login.keySecret), "padcode-paddock-oauth-tokens");

const tokenAad = (userId: string, kind: "access" | "refresh") => `paddock_tokens:${userId}:${kind}`;

const sealTokens = (login: PaddockLoginConfig, userId: string, tokens: OAuth.OAuthTokens) => {
  const key = tokenKey(login);
  return {
    access: encrypt(key, tokens.accessToken, tokenAad(userId, "access")),
    refresh: encrypt(key, tokens.refreshToken, tokenAad(userId, "refresh")),
    expiresAt: tokens.expiresAt / 1000,
  };
};

export const storeTokens = Effect.fn("storeTokens")(function* (
  login: PaddockLoginConfig,
  userId: string,
  tokens: OAuth.OAuthTokens,
) {
  const sql = yield* SqlClient.SqlClient;
  const sealed = sealTokens(login, userId, tokens);
  yield* sql`
      INSERT INTO paddock_tokens (user_id, access_ciphertext, refresh_ciphertext, access_expires_at)
      VALUES (${userId}, ${sealed.access}, ${sealed.refresh}, to_timestamp(${sealed.expiresAt}))
      ON CONFLICT (user_id) DO UPDATE
        SET access_ciphertext = EXCLUDED.access_ciphertext,
            refresh_ciphertext = EXCLUDED.refresh_ciphertext,
            access_expires_at = EXCLUDED.access_expires_at,
            updated_at = now()
    `;
});

const lockTokens = (sql: SqlClient.SqlClient, userId: string) =>
  sql`SELECT pg_advisory_xact_lock(${REFRESH_LOCK}, hashtext(${userId}))`;

export const signOutEverywhere = Effect.fn("signOutEverywhere")(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* lockTokens(sql, userId);
      yield* sql`DELETE FROM paddock_tokens WHERE user_id = ${userId}`;
      yield* sql`DELETE FROM app_codes WHERE user_id = ${userId}`;
      yield* sql`
          UPDATE sessions SET revoked_at = now() WHERE user_id = ${userId} AND revoked_at IS NULL
        `;
      yield* sql`UPDATE users SET signed_out_at = now() WHERE user_id = ${userId}`;
    }),
  );
});

interface LiveToken {
  readonly projectId: string;
  readonly accessToken: string;
  readonly expiresAt: number;
}

const layerOAuth = (login: PaddockLoginConfig) =>
  Layer.effect(PaddockCredentials)(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const oauth = yield* OAuth.make(login);
      const context = yield* Effect.context<SqlClient.SqlClient>();
      const run = Effect.runPromiseWith(context);
      const key = tokenKey(login);
      const live = new Map<string, LiveToken>();
      const refreshing = new Map<string, Deferred.Deferred<LiveToken, ApiError>>();
      const checked = new Map<string, number>();
      const forcedAt = new Map<string, number>();
      const margin = Duration.toMillis(REFRESH_BEFORE);

      const fresh = (token: LiveToken | undefined, now: number) =>
        token !== undefined && token.expiresAt - now > margin ? token : undefined;

      const unavailable = (error: { readonly message: string }) =>
        Effect.logWarning("paddock token refresh failed", error.message).pipe(
          Effect.andThen(
            Effect.fail(
              new ApiError({
                status: 502,
                code: "paddock_unavailable",
                message: "Paddock did not answer",
              }),
            ),
          ),
        );

      const signOut = Effect.fn("PaddockCredentials.signOut")(function* (
        userId: string,
        reason: string,
      ) {
        live.delete(userId);
        yield* signOutEverywhere(userId).pipe(Effect.orDie);
        yield* Effect.logInfo("signed out: Paddock no longer accepts the user's grant", {
          userId,
          reason,
        });
      });

      const read = Effect.fn("PaddockCredentials.read")(function* (userId: string) {
        const [row] = yield* sql<{
          readonly project_id: string;
          readonly access_ciphertext: Uint8Array;
          readonly refresh_ciphertext: Uint8Array;
          readonly expires_at: number;
        }>`
          SELECT u.project_id, t.access_ciphertext, t.refresh_ciphertext,
            (extract(epoch FROM t.access_expires_at) * 1000)::float8 AS expires_at
          FROM users u JOIN paddock_tokens t USING (user_id)
          WHERE u.user_id = ${userId}
        `;
        if (row === undefined) return undefined;
        return yield* Effect.try({
          try: () => ({
            projectId: row.project_id,
            accessToken: decrypt(key, row.access_ciphertext, tokenAad(userId, "access")),
            refreshToken: decrypt(key, row.refresh_ciphertext, tokenAad(userId, "refresh")),
            expiresAt: row.expires_at,
          }),
          catch: () => noCredential,
        });
      });

      const refreshLocked = Effect.fn("PaddockCredentials.refreshLocked")(
        function* (userId: string, force: boolean, stale?: string) {
          const outcome = yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* lockTokens(sql, userId);
              const stored = yield* read(userId);
              if (stored === undefined) return { _tag: "Missing" } as const;
              const now = yield* Clock.currentTimeMillis;
              if (
                (!force && fresh(stored, now) !== undefined) ||
                (stale !== undefined && stored.accessToken !== stale)
              ) {
                return { _tag: "Live", token: stored } as const;
              }
              const tokens = yield* oauth.refresh(stored.refreshToken);
              if (tokens === undefined) return { _tag: "Revoked" } as const;
              const sealed = sealTokens(login, userId, tokens);
              const updated = yield* sql`
                UPDATE paddock_tokens
                SET access_ciphertext = ${sealed.access}, refresh_ciphertext = ${sealed.refresh},
                    access_expires_at = to_timestamp(${sealed.expiresAt}), updated_at = now()
                WHERE user_id = ${userId}
                RETURNING 1
              `;
              if (updated.length === 0) return { _tag: "Missing" } as const;
              return { _tag: "Live", token: { projectId: stored.projectId, ...tokens } } as const;
            }),
          );
          if (outcome._tag === "Missing") return yield* noCredential;
          if (outcome._tag === "Revoked") {
            yield* signOut(userId, "refresh_rejected");
            return yield* noCredential;
          }
          const token: LiveToken = {
            projectId: outcome.token.projectId,
            accessToken: outcome.token.accessToken,
            expiresAt: outcome.token.expiresAt,
          };
          live.set(userId, token);
          return token;
        },
        Effect.catchTags({ OAuthError: unavailable, SqlError: Effect.die }),
      );

      const refreshed = Effect.fn("PaddockCredentials.refreshed")(function* (
        userId: string,
        force: boolean,
        stale?: string,
      ) {
        const pending = refreshing.get(userId);
        if (pending !== undefined) return yield* Deferred.await(pending);
        const deferred = yield* Deferred.make<LiveToken, ApiError>();
        refreshing.set(userId, deferred);
        const exit = yield* Effect.exit(refreshLocked(userId, force, stale));
        refreshing.delete(userId);
        yield* Deferred.done(deferred, exit);
        return yield* exit;
      });

      const current = Effect.fn("PaddockCredentials.current")(
        function* (userId: string) {
          const now = yield* Clock.currentTimeMillis;
          const cached = fresh(live.get(userId), now);
          if (cached !== undefined) return cached;
          const stored = yield* read(userId);
          if (stored === undefined) return yield* noCredential;
          const token = fresh(stored, now);
          if (token === undefined) return yield* refreshed(userId, false);
          live.set(userId, token);
          return token;
        },
        Effect.catchTags({ SqlError: Effect.die }),
      );

      const checkRejected = Effect.fn("PaddockCredentials.checkRejected")(
        function* (userId: string, projectId: string) {
          const now = yield* Clock.currentTimeMillis;
          if (now - (checked.get(userId) ?? 0) < Duration.toMillis(REJECTION_CHECK_EVERY)) return;
          checked.set(userId, now);
          live.delete(userId);
          let lookup = yield* oauth.grant((yield* current(userId)).accessToken);
          if (lookup._tag === "Refused" && lookup.status === 401) {
            lookup = yield* oauth.grant((yield* refreshed(userId, true)).accessToken);
          }
          if (lookup._tag === "GrantRequired") return yield* signOut(userId, "grant_revoked");
          if (lookup._tag === "Granted" && lookup.projectId !== projectId) {
            return yield* signOut(userId, "grant_moved");
          }
          if (lookup._tag === "Refused") {
            yield* Effect.logWarning("cloud-api refused the grant lookup", {
              userId,
              status: lookup.status,
              code: lookup.code,
            });
          }
        },
        Effect.catchCause((cause) => {
          const error = Cause.squash(cause);
          return isApiError(error) && error.code === "no_paddock_credential"
            ? Effect.void
            : Effect.logWarning("paddock credential check failed", { cause: Cause.pretty(cause) });
        }),
      );

      const renew = Effect.fn("PaddockCredentials.renew")(function* (
        userId: string,
        projectId: string,
        stale: string,
      ) {
        const now = yield* Clock.currentTimeMillis;
        if (
          (yield* current(userId)).accessToken === stale &&
          now - (forcedAt.get(userId) ?? 0) >= Duration.toMillis(FORCED_REFRESH_EVERY)
        ) {
          forcedAt.set(userId, now);
          live.delete(userId);
          yield* refreshed(userId, true, stale);
        }
        yield* checkRejected(userId, projectId);
        yield* current(userId);
      });

      const forUser = Effect.fn("PaddockCredentials.forUser")(
        function* (userId: string) {
          const token = yield* current(userId);
          const fetchFor: typeof globalThis.fetch = async (input, init) => {
            // @effect-diagnostics-next-line globalFetch:off
            const response = await globalThis.fetch(input, init);
            if (response.status === 403) await run(checkRejected(userId, token.projectId));
            return response;
          };
          const grantId = yield* Effect.cached(
            oauth.grant(token.accessToken).pipe(
              Effect.flatMap((grant) => {
                if (grant._tag === "Refused" && grant.status >= 500) {
                  return unavailable({ message: "Grant lookup failed" });
                }
                return grant._tag === "Granted" && grant.projectId === token.projectId
                  ? Effect.succeed(grant.id)
                  : Effect.fail(noCredential);
              }),
              Effect.catchTags({ OAuthError: unavailable }),
            ),
          );
          return {
            baseUrl: login.paddockBaseUrl,
            projectId: token.projectId,
            grantId,
            credential: () => run(current(userId).pipe(Effect.map((live) => live.accessToken))),
            renew: (stale) => run(renew(userId, token.projectId, stale)),
            fetch: fetchFor,
          } satisfies PaddockCredential;
        },
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      return PaddockCredentials.of({ forUser });
    }),
  );

const layerDev = (login: DevLoginConfig) =>
  Layer.effect(PaddockCredentials)(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const forUser = Effect.fn("PaddockCredentials.forUser")(function* (userId: string) {
        if (userId !== DEV_USER_ID) return yield* noCredential;
        const [row] = yield* sql<{ readonly project_id: string }>`
          SELECT project_id FROM users WHERE user_id = ${userId}
        `.pipe(Effect.orDie);
        if (row?.project_id !== login.projectId) return yield* noCredential;
        const key = Redacted.value(login.apiKey);
        return {
          baseUrl: login.paddockUrl,
          projectId: login.projectId,
          credential: async () => key,
        } satisfies PaddockCredential;
      });
      return PaddockCredentials.of({ forUser });
    }),
  );

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ApiConfig;
    return config.login._tag === "Dev" ? layerDev(config.login) : layerOAuth(config.login);
  }),
);
