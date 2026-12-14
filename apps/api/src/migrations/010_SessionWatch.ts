import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE stream_cursors`;
  yield* sql`DROP TABLE search_backfills`;
  yield* sql`
    CREATE TABLE stream_cursors (
      user_id    text NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      session_id text NOT NULL,
      seq        bigint NOT NULL,
      PRIMARY KEY (user_id, session_id)
    )
  `;
  yield* sql`
    CREATE TABLE stream_watches (
      user_id text PRIMARY KEY REFERENCES users (user_id) ON DELETE CASCADE,
      cursor  text NOT NULL
    )
  `;
});
