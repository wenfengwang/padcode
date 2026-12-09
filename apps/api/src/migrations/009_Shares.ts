import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE shares (
      share_id   text PRIMARY KEY,
      user_id    text NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      agent_id   text NOT NULL,
      session_id text NOT NULL,
      allow_send boolean NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL,
      revoked_at timestamptz
    )
  `;
  yield* sql`CREATE INDEX shares_session ON shares (user_id, session_id)`;
});
