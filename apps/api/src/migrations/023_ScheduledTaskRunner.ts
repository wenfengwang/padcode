import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE scheduled_tasks
      ADD COLUMN failures integer NOT NULL DEFAULT 0,
      ADD COLUMN waiting_sign_in boolean NOT NULL DEFAULT false,
      ADD COLUMN resumed_at timestamptz
  `;
  yield* sql`DROP INDEX scheduled_tasks_due`;
  yield* sql`
    CREATE INDEX scheduled_tasks_due ON scheduled_tasks ((COALESCE(retry_at, next_run_at)))
    WHERE enabled AND NOT waiting_sign_in
  `;
  yield* sql`CREATE INDEX scheduled_tasks_waiting ON scheduled_tasks (user_id) WHERE waiting_sign_in`;
  yield* sql`
    CREATE TABLE scheduled_task_runner (
      id          boolean PRIMARY KEY DEFAULT true CHECK (id),
      scanned_at  timestamptz NOT NULL DEFAULT now(),
      alive_since timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`INSERT INTO scheduled_task_runner DEFAULT VALUES`;
});
