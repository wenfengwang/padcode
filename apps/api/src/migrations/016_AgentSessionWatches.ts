import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE stream_watches`;
  yield* sql`
    CREATE TABLE stream_agent_watches (
      user_id  text NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      agent_id text NOT NULL,
      cursor   text NOT NULL,
      PRIMARY KEY (user_id, agent_id)
    )
  `;
  yield* sql`ALTER TABLE stream_cursors ADD COLUMN agent_id text`;
  yield* sql`CREATE INDEX stream_cursors_agent ON stream_cursors (user_id, agent_id)`;
});
