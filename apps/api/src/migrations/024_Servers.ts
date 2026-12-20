import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE servers (
      agent_id          text PRIMARY KEY,
      owner_id          text NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      project_id        text NOT NULL,
      invite_hash       bytea UNIQUE,
      invite_expires_at timestamptz,
      CHECK ((invite_hash IS NULL) = (invite_expires_at IS NULL))
    )
  `;
  yield* sql`CREATE INDEX servers_project ON servers (project_id, owner_id)`;
  yield* sql`
    CREATE TABLE server_members (
      agent_id text NOT NULL REFERENCES servers (agent_id) ON DELETE CASCADE,
      user_id  text NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      PRIMARY KEY (agent_id, user_id)
    )
  `;
  yield* sql`CREATE INDEX server_members_user ON server_members (user_id)`;
  yield* sql`CREATE INDEX shares_agent ON shares (agent_id)`;
});
