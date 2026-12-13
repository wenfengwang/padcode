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
  yield* sql`
    UPDATE stream_cursors c SET agent_id = s.agent_id
    FROM search_sessions s
    WHERE s.user_id = c.user_id AND s.session_id = c.session_id
  `;
  yield* sql`
    UPDATE stream_cursors c SET agent_id = r.agent_id
    FROM stream_retries r
    WHERE c.agent_id IS NULL AND r.user_id = c.user_id AND r.session_id = c.session_id
  `;
});
