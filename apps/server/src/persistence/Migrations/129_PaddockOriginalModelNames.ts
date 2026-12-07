import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const PADDOCK_INSTANCE_IDS = new Set(["paddock-claude", "paddock-codex", "paddock-pi"]);

const ORIGINAL_MODEL_NAMES: Readonly<Record<string, string>> = {
  "claude-opus": "claude-opus-5-5",
  "claude-sonnet": "claude-sonnet-5-5",
  "claude-haiku": "claude-haiku-5-5",
};

const JSON_COLUMNS = [
  ["orchestration_events", "payload_json"],
  ["orchestration_v2_effect_outbox", "payload_json"],
  ["orchestration_v2_projection_threads", "payload_json"],
  ["orchestration_v2_projection_runs", "payload_json"],
  ["orchestration_v2_projection_subagents", "payload_json"],
  ["orchestration_v2_projection_provider_threads", "payload_json"],
  ["orchestration_v2_projection_provider_sessions", "payload_json"],
  ["orchestration_v2_projection_turn_items", "payload_json"],
  ["orchestration_v2_projection_context_handoffs", "payload_json"],
  ["projection_projects", "default_model_selection_json"],
  ["projection_threads", "model_selection_json"],
  ["scheduled_tasks", "model_selection_json"],
  ["scheduled_task_webhook_pending", "task_json"],
  ["pull_request_review_guides", "guide_json"],
] as const;

const renameModels = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(renameModels);
  if (value === null || typeof value !== "object") return value;
  const record: Record<string, unknown> = Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, renameModels(child)]),
  );
  const instanceId = record.instanceId ?? record.providerInstanceId;
  const renamed =
    typeof instanceId === "string" &&
    PADDOCK_INSTANCE_IDS.has(instanceId) &&
    typeof record.model === "string"
      ? ORIGINAL_MODEL_NAMES[record.model]
      : undefined;
  return renamed === undefined ? record : { ...record, model: renamed };
};

const renamedJson = (json: string): string | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  const next = JSON.stringify(renameModels(parsed));
  return next === JSON.stringify(parsed) ? undefined : next;
};

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const [table, column] of JSON_COLUMNS) {
    const rows = yield* sql.unsafe<{ readonly json: string }>(
      `SELECT DISTINCT ${column} AS json FROM ${table}
       WHERE ${column} LIKE '%"paddock-%'
         AND (${column} LIKE '%"claude-opus"%'
           OR ${column} LIKE '%"claude-sonnet"%'
           OR ${column} LIKE '%"claude-haiku"%')`,
    );
    for (const row of rows) {
      const next = renamedJson(row.json);
      if (next !== undefined) {
        yield* sql.unsafe(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`, [
          next,
          row.json,
        ]);
      }
    }
  }
});
