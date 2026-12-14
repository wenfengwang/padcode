import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE users (
      user_id    text PRIMARY KEY,
      email      text,
      project_id text NOT NULL,
      bound_at   timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`
    CREATE TABLE paddock_credentials (
      user_id        text PRIMARY KEY REFERENCES users (user_id) ON DELETE CASCADE,
      key_id         text,
      key_ciphertext bytea NOT NULL,
      updated_at     timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`
    CREATE TABLE sessions (
      token_hash bytea PRIMARY KEY,
      user_id    text NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      kind       text NOT NULL CHECK (kind IN ('web', 'app')),
      created_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL,
      revoked_at timestamptz
    )
  `;
  yield* sql`CREATE INDEX sessions_user_id ON sessions (user_id)`;
  yield* sql`
    CREATE TABLE app_codes (
      code_hash     bytea PRIMARY KEY,
      user_id       text NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      app_challenge text NOT NULL,
      expires_at    timestamptz NOT NULL
    )
  `;
});
