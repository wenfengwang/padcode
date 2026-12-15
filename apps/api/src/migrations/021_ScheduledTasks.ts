import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE users ADD COLUMN schedule_time_zone text`;
  yield* sql`
    CREATE TABLE scheduled_tasks (
      task_id         text PRIMARY KEY,
      user_id         text NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      agent_id        text NOT NULL,
      cwd             text,
      session_id      text,
      title           text NOT NULL,
      prompt          text NOT NULL,
      enabled         boolean NOT NULL,
      schedule        jsonb NOT NULL,
      new_session     jsonb NOT NULL,
      next_run_at     timestamptz,
      retry_at        timestamptz,
      attempts        integer NOT NULL DEFAULT 0,
      claim           text,
      claimed_until   timestamptz,
      last_run_at     timestamptz,
      last_run_status text NOT NULL DEFAULT 'never',
      last_run_error  text,
      created_at      timestamptz NOT NULL DEFAULT now(),
      updated_at      timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`CREATE INDEX scheduled_tasks_user ON scheduled_tasks (user_id, created_at)`;
  yield* sql`
    CREATE INDEX scheduled_tasks_due ON scheduled_tasks ((COALESCE(retry_at, next_run_at)))
    WHERE enabled
  `;
});
