import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_remove(payload_json, '$.handoff')
    WHERE instr(payload_json, '"handoff"') > 0
      AND CASE
        WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.handoff.state')
      END IN ('pending', 'departing')
  `;
});
