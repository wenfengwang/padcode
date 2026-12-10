import { Paddock } from "@paddockai/server";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";

import { ApiConfig, type DevLoginConfig, type PaddockLoginConfig } from "./config.ts";
import { decrypt, deriveKey, encrypt } from "./crypto.ts";
import { ApiError } from "./http.ts";
import * as OAuth from "./oauth.ts";

export interface PaddockCredential {
  readonly baseUrl: string;
  readonly projectId: string;
  readonly credential: () => Promise<string>;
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
    ...(credential.fetch === undefined ? {} : { fetch: credential.fetch }),
  });

export const DEV_USER_ID = "dev";

const REFRESH_BEFORE = Duration.minutes(5);
const REJECTION_CHECK_EVERY = Duration.seconds(30);
const REFRESH_LOCK = 2_002;

const noCredential = new ApiError({
  status: 409,
  code: "no_paddock_credential",
  message: "Sign in again to reconnect Padcode to Paddock",
});

const tokenKey = (login: PaddockLoginConfig) =>
  deriveKey(Redacted.value(login.keySecret), "padcode-paddock-oauth-tokens");

const tokenAad = (userId: string, kind: "access" | "refresh") => `paddock_tokens:${userId}:${kind}`;

export const storeTokens = Effect.fn("storeTokens")(function* (
  login: PaddockLoginConfig,
  userId: string,
  tokens: OAuth.OAuthTokens,
) {
  const sql = yield* SqlClient.SqlClient;
  const key = tokenKey(login);
  const access = encrypt(key, tokens.accessToken, tokenAad(userId, "access"));
  const refresh = encrypt(key, tokens.refreshToken, tokenAad(userId, "refresh"));
  yield* sql`
      INSERT INTO paddock_tokens (user_id, access_ciphertext, refresh_ciphertext, access_expires_at)
      VALUES (${userId}, ${access}, ${refresh}, to_timestamp(${tokens.expiresAt / 1000}))
      ON CONFLICT (user_id) DO UPDATE
        SET access_ciphertext = EXCLUDED.access_ciphertext,
            refresh_ciphertext = EXCLUDED.refresh_ciphertext,
            access_expires_at = EXCLUDED.access_expires_at,
            updated_at = now()
    `;
  yield* sql`UPDATE users SET signed_out_at = NULL WHERE user_id = ${userId}`;
});

/** Ends every Padcode session of the user and drops their tokens; background work skips them. */
export const signOutEverywhere = Effect.fn("signOutEverywhere")(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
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
      const checked = new Map<string, number>();
      const margin = Duration.toMillis(REFRESH_BEFORE);

      const fresh = (token: LiveToken | undefined, now: number) =>
        token !== undefined && token.expiresAt - now > margin ? token : undefined;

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

      const read = Effect.fn("PaddockCredentials.read")(function* (userId: string, lock: boolean) {
        if (lock) yield* sql`SELECT pg_advisory_xact_lock(${REFRESH_LOCK}, hashtext(${userId}))`;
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

      const refreshed = Effect.fn("PaddockCredentials.refreshed")(function* (
        userId: string,
        force: boolean,
      ) {
        const outcome = yield* sql.withTransaction(
          Effect.gen(function* () {
            const stored = yield* read(userId, true);
            if (stored === undefined) return { _tag: "Missing" } as const;
            const now = yield* Clock.currentTimeMillis;
            if (!force && fresh(stored, now) !== undefined) {
              return { _tag: "Live", token: stored } as const;
            }
            const tokens = yield* oauth.refresh(stored.refreshToken);
            if (tokens === undefined) return { _tag: "Revoked" } as const;
            yield* storeTokens(login, userId, tokens);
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
      });

      const current = Effect.fn("PaddockCredentials.current")(
        function* (userId: string) {
          const now = yield* Clock.currentTimeMillis;
          const cached = fresh(live.get(userId), now);
          if (cached !== undefined) return cached;
          const stored = yield* read(userId, false);
          if (stored === undefined) return yield* noCredential;
          const token = fresh(stored, now);
          if (token === undefined) return yield* refreshed(userId, false);
          live.set(userId, token);
          return token;
        },
        Effect.catchTags({
          OAuthError: (error) =>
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
            ),
          SqlError: Effect.die,
        }),
      );

      const checkRejected = Effect.fn("PaddockCredentials.checkRejected")(
        function* (userId: string, projectId: string) {
          const now = yield* Clock.currentTimeMillis;
          if (now - (checked.get(userId) ?? 0) < Duration.toMillis(REJECTION_CHECK_EVERY)) return;
          checked.set(userId, now);
          live.delete(userId);
          const token = yield* current(userId);
          const lookup = yield* oauth.grant(token.accessToken);
          if (lookup._tag === "Refused" && lookup.status === 401) {
            const renewed = yield* refreshed(userId, true);
            const again = yield* oauth.grant(renewed.accessToken);
            if (again._tag === "Refused" && again.status === 401) {
              return yield* signOut(userId, "token_refused");
            }
            if (again._tag === "GrantRequired") return yield* signOut(userId, "grant_revoked");
            if (again._tag === "Granted" && again.projectId !== projectId) {
              return yield* signOut(userId, "grant_moved");
            }
            return;
          }
          if (lookup._tag === "GrantRequired") return yield* signOut(userId, "grant_revoked");
          if (lookup._tag === "Granted" && lookup.projectId !== projectId) {
            return yield* signOut(userId, "grant_moved");
          }
        },
        Effect.catchCause((cause) =>
          Effect.logWarning("paddock credential check failed", { cause: String(cause) }),
        ),
      );

      const forUser = Effect.fn("PaddockCredentials.forUser")(
        function* (userId: string) {
          const token = yield* current(userId);
          const fetchFor: typeof globalThis.fetch = async (input, init) => {
            // @effect-diagnostics-next-line globalFetch:off
            const response = await globalThis.fetch(input, init);
            if (response.status === 401) await run(checkRejected(userId, token.projectId));
            return response;
          };
          return {
            baseUrl: login.paddockBaseUrl,
            projectId: token.projectId,
            credential: () => run(current(userId).pipe(Effect.map((live) => live.accessToken))),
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
