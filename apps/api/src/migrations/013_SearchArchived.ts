import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE search_sessions (
      user_id    text NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      agent_id   text NOT NULL,
      session_id text NOT NULL,
      archived   boolean NOT NULL,
      seq        bigint NOT NULL,
      PRIMARY KEY (user_id, session_id)
    )
  `;
  yield* sql`DELETE FROM stream_watches`;
  yield* sql`DELETE FROM stream_cursors`;
});
