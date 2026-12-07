import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

layer("129_PaddockOriginalModelNames", (it) => {
  it.effect("renames Paddock model selections and leaves other providers alone", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 128 });
      const at = "2026-12-07T00:00:00.000Z";

      const threads = {
        opus: { modelSelection: { instanceId: "paddock-claude", model: "claude-opus" } },
        pi: {
          modelSelection: { instanceId: "paddock-pi", model: "claude-haiku", options: [] },
          history: [{ modelSwitch: { to: { instanceId: "paddock-pi", model: "claude-sonnet" } } }],
        },
        codex: { modelSelection: { instanceId: "paddock-codex", model: "gpt-5.5" } },
        claudeAgent: { modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet" } },
        renamed: { modelSelection: { instanceId: "paddock-claude", model: "claude-opus-5-5" } },
      };
      for (const [id, payload] of Object.entries(threads)) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          ) VALUES (
            ${id}, 'project-1', ${id}, 'paddock', 'full-access', 'default', ${at}, ${at},
            ${JSON.stringify(payload)}
          )
        `;
      }
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, status, requested_at, payload_json
        ) VALUES (
          'queued', 'opus', 0, 'paddock-claude', 'queued', ${at},
          ${JSON.stringify({ modelSelection: { instanceId: "paddock-claude", model: "claude-sonnet" } })}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_sessions (
          provider_session_id, thread_id, provider, status, updated_at, payload_json
        ) VALUES (
          'session', 'opus', 'paddock-claude', 'ready', ${at},
          ${JSON.stringify({ providerInstanceId: "paddock-claude", model: "claude-opus" })}
        )
      `;
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, scripts_json, created_at, updated_at,
          default_model_selection_json
        ) VALUES (
          'project-1', 'Project', '/work', '[]', ${at}, ${at},
          ${JSON.stringify({ instanceId: "paddock-claude", model: "claude-haiku" })}
        )
      `;

      yield* runMigrations({ toMigrationInclusive: 129 });

      const threadRows = yield* sql<{ readonly thread_id: string; readonly payload_json: string }>`
        SELECT thread_id, payload_json FROM orchestration_v2_projection_threads
      `;
      assert.deepStrictEqual(
        Object.fromEntries(threadRows.map((row) => [row.thread_id, JSON.parse(row.payload_json)])),
        {
          opus: { modelSelection: { instanceId: "paddock-claude", model: "claude-opus-5-5" } },
          pi: {
            modelSelection: { instanceId: "paddock-pi", model: "claude-haiku-5-5", options: [] },
            history: [
              { modelSwitch: { to: { instanceId: "paddock-pi", model: "claude-sonnet-5-5" } } },
            ],
          },
          codex: threads.codex,
          claudeAgent: threads.claudeAgent,
          renamed: threads.renamed,
        },
      );
      const [run] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_runs
      `;
      assert.deepStrictEqual(JSON.parse(run!.payload_json), {
        modelSelection: { instanceId: "paddock-claude", model: "claude-sonnet-5-5" },
      });
      const [session] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_provider_sessions
      `;
      assert.deepStrictEqual(JSON.parse(session!.payload_json), {
        providerInstanceId: "paddock-claude",
        model: "claude-opus-5-5",
      });
      const [project] = yield* sql<{ readonly default_model_selection_json: string }>`
        SELECT default_model_selection_json FROM projection_projects
      `;
      assert.deepStrictEqual(JSON.parse(project!.default_model_selection_json), {
        instanceId: "paddock-claude",
        model: "claude-haiku-5-5",
      });
    }),
  );
});

layer("129_PaddockOriginalModelNames keyed updates", (it) => {
  it.effect("renames every duplicate row by key, including WITHOUT ROWID tables", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 128 });
      const at = "2026-12-07T00:00:00.000Z";

      const shortName = JSON.stringify({
        modelSelection: { instanceId: "paddock-claude", model: "claude-opus" },
      });
      const otherProvider = JSON.stringify({
        modelSelection: { instanceId: "claudeAgent", model: "claude-opus" },
      });
      const events = [shortName, otherProvider, shortName, 'not json "paddock-" "claude-opus"'];
      for (const [index, payload] of events.entries()) {
        yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
            actor_kind, payload_json, metadata_json
          ) VALUES (
            ${`event-${index}`}, 'thread', 'thread-1', ${index}, 'thread.turn-start-requested',
            ${at}, 'client', ${payload}, '{}'
          )
        `;
      }
      for (const number of [1, 2]) {
        yield* sql`
          INSERT INTO pull_request_review_guides (host, repository, number, guide_json)
          VALUES ('github.com', 'owner/repo', ${number}, ${shortName})
        `;
      }
      yield* sql`
        INSERT INTO pull_request_review_guides (host, repository, number, guide_json)
        VALUES ('github.com', 'owner/repo', 3, ${otherProvider})
      `;

      yield* runMigrations({ toMigrationInclusive: 129 });

      const renamed = JSON.stringify({
        modelSelection: { instanceId: "paddock-claude", model: "claude-opus-5-5" },
      });
      const eventRows = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events ORDER BY sequence
      `;
      assert.deepStrictEqual(
        eventRows.map((row) => row.payload_json),
        [renamed, otherProvider, renamed, events[3]],
      );
      const guideRows = yield* sql<{ readonly guide_json: string }>`
        SELECT guide_json FROM pull_request_review_guides ORDER BY number
      `;
      assert.deepStrictEqual(
        guideRows.map((row) => row.guide_json),
        [renamed, renamed, otherProvider],
      );
    }),
  );
});
