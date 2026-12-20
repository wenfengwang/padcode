import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE read_state
      ADD COLUMN pinned_at timestamptz,
      ADD COLUMN pin_order text,
      ADD COLUMN active_order text,
      ADD COLUMN settled_at timestamptz,
      ADD COLUMN unsettled_at timestamptz,
      ADD COLUMN snoozed_until timestamptz,
      ADD COLUMN auto_settle_disabled_at timestamptz
  `;
});
