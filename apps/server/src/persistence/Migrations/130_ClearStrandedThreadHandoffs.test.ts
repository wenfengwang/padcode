import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import Migration0130 from "./130_ClearStrandedThreadHandoffs.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

layer("130_ClearStrandedThreadHandoffs", (it) => {
  it.effect("clears pending and departing handoffs and leaves other threads alone", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 129 });
      const at = "2026-12-08T00:00:00.000Z";
      const move = { handoffId: "handoff-1", environmentId: "env-1", label: "Laptop" };

      const payloads: Record<string, string> = {
        pending: JSON.stringify({ title: "pending", handoff: { state: "pending", ...move } }),
        departing: JSON.stringify({
          title: "departing",
          handoff: { state: "departing", ...move, confirmingImport: true },
        }),
        departed: JSON.stringify({
          title: "departed",
          handoff: { state: "departed", ...move, threadId: "remote-thread" },
        }),
        failed: JSON.stringify({
          title: "failed",
          handoff: { state: "failed", ...move, lastError: "Peer unreachable." },
        }),
        none: JSON.stringify({ title: "none", note: "handoff" }),
        malformed: '{"handoff":',
      };
      for (const [id, payload] of Object.entries(payloads)) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          ) VALUES (
            ${id}, 'project-1', ${id}, 'codex', 'full-access', 'default', ${at}, ${at}, ${payload}
          )
        `;
      }

      const read = () =>
        sql<{
          readonly thread_id: string;
          readonly updated_at: string;
          readonly payload_json: string;
        }>`
          SELECT thread_id, updated_at, payload_json FROM orchestration_v2_projection_threads
        `.pipe(
          Effect.map((rows) => {
            assert.ok(rows.every((row) => row.updated_at === at));
            return Object.fromEntries(rows.map((row) => [row.thread_id, row.payload_json]));
          }),
        );

      yield* runMigrations({ toMigrationInclusive: 130 });
      const migrated = yield* read();
      assert.deepStrictEqual(JSON.parse(migrated.pending!), { title: "pending" });
      assert.deepStrictEqual(JSON.parse(migrated.departing!), { title: "departing" });
      assert.strictEqual(migrated.departed, payloads.departed);
      assert.strictEqual(migrated.failed, payloads.failed);
      assert.strictEqual(migrated.none, payloads.none);
      assert.strictEqual(migrated.malformed, payloads.malformed);

      yield* Migration0130;
      assert.deepStrictEqual(yield* read(), migrated);
    }),
  );
});
