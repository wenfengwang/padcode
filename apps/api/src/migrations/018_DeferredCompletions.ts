import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE queue_sessions
      ADD COLUMN deferred_turn text,
      ADD COLUMN deferred_retry_at timestamptz
  `;
  yield* sql`
    CREATE INDEX queue_sessions_deferred ON queue_sessions (deferred_retry_at)
    WHERE deferred_turn IS NOT NULL
  `;
});
