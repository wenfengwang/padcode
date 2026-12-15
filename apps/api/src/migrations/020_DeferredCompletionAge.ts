import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE queue_sessions ADD COLUMN deferred_at timestamptz`;
  yield* sql`DROP INDEX queue_sessions_deferred`;
  yield* sql`
    CREATE INDEX queue_sessions_deferred_held ON queue_sessions (deferred_retry_at NULLS FIRST)
    WHERE held AND deferred_turn IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX queue_sessions_deferred_at ON queue_sessions (deferred_at)
    WHERE deferred_turn IS NOT NULL
  `;
});
