import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE paddock_credentials`;
  yield* sql`
    CREATE TABLE paddock_tokens (
      user_id            text PRIMARY KEY REFERENCES users (user_id) ON DELETE CASCADE,
      access_ciphertext  bytea NOT NULL,
      refresh_ciphertext bytea NOT NULL,
      access_expires_at  timestamptz NOT NULL,
      updated_at         timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`ALTER TABLE users ADD COLUMN signed_out_at timestamptz`;
});
