import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE stream_retries (
      user_id    text NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      session_id text NOT NULL,
      agent_id   text NOT NULL,
      attempts   integer NOT NULL,
      retry_at   timestamptz NOT NULL,
      error      text NOT NULL,
      hinted     boolean NOT NULL,
      PRIMARY KEY (user_id, session_id)
    )
  `;
  yield* sql`
    ALTER TABLE queue_sessions
      ADD COLUMN failures integer NOT NULL DEFAULT 0,
      ADD COLUMN retry_at timestamptz
  `;
});
