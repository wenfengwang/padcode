import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { randomToken, sha256 } from "./crypto.ts";

export type SessionKind = "web" | "app";

export const SESSION_TTL = Duration.days(7);
const APP_CODE_TTL = Duration.minutes(1);

/**
 * Records the user and binds them to `projectId` on their first sign-in, refreshing the email
 * later. The binding never changes: false when the user is already bound to another project.
 */
export const bindUser = Effect.fn("bindUser")(function* (input: {
  readonly userId: string;
  readonly email: string | null;
  readonly projectId: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
      INSERT INTO users (user_id, email, project_id)
      VALUES (${input.userId}, ${input.email}, ${input.projectId})
      ON CONFLICT (user_id) DO UPDATE
        SET email = COALESCE(EXCLUDED.email, users.email), updated_at = now()
        WHERE users.project_id = EXCLUDED.project_id
      RETURNING user_id
    `;
  return rows.length > 0;
});

/** Starts a session and returns its token; only the token's hash is stored. */
export const createSession = Effect.fn("createSession")(function* (input: {
  readonly userId: string;
  readonly kind: SessionKind;
}) {
  const sql = yield* SqlClient.SqlClient;
  const token = randomToken();
  yield* sql`
      DELETE FROM sessions
      WHERE user_id = ${input.userId} AND (expires_at < now() OR revoked_at IS NOT NULL)
    `;
  yield* sql`
      INSERT INTO sessions (token_hash, user_id, kind, expires_at)
      VALUES (${sha256(token)}, ${input.userId}, ${input.kind},
        now() + ${Duration.toMillis(SESSION_TTL)} * interval '1 millisecond')
    `;
  return token;
});

export interface SessionUser {
  readonly userId: string;
  readonly email: string | null;
}

export const sessionUser = Effect.fn("sessionUser")(function* (token: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly user_id: string; readonly email: string | null }>`
      SELECT s.user_id, u.email FROM sessions s JOIN users u USING (user_id)
      WHERE s.token_hash = ${sha256(token)} AND s.revoked_at IS NULL AND s.expires_at > now()
    `;
  return row === undefined ? undefined : ({ userId: row.user_id, email: row.email } as SessionUser);
});

export const revokeSession = Effect.fn("revokeSession")(function* (token: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE sessions SET revoked_at = now()
      WHERE token_hash = ${sha256(token)} AND revoked_at IS NULL
    `;
});

/** A one-time code for the app sign-in, redeemable once within a minute with the PKCE verifier. */
export const createAppCode = Effect.fn("createAppCode")(function* (input: {
  readonly userId: string;
  readonly appChallenge: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const code = randomToken();
  yield* sql`DELETE FROM app_codes WHERE expires_at < now()`;
  yield* sql`
      INSERT INTO app_codes (code_hash, user_id, app_challenge, expires_at)
      VALUES (${sha256(code)}, ${input.userId}, ${input.appChallenge},
        now() + ${Duration.toMillis(APP_CODE_TTL)} * interval '1 millisecond')
    `;
  return code;
});

/** Spends a code: it is deleted whether or not it is still valid. */
export const takeAppCode = Effect.fn("takeAppCode")(function* (code: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    readonly user_id: string;
    readonly app_challenge: string;
    readonly live: boolean;
  }>`
      DELETE FROM app_codes WHERE code_hash = ${sha256(code)}
      RETURNING user_id, app_challenge, expires_at > now() AS live
    `;
  return row?.live ? { userId: row.user_id, appChallenge: row.app_challenge } : undefined;
});
