import * as PgClient from "@effect/sql-pg/PgClient";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Migrator from "effect/sql/Migrator";

import { ApiConfig } from "./config.ts";
import Migration001 from "./migrations/001_Baseline.ts";

const migrations = Migrator.fromRecord({
  "001_Baseline": Migration001,
});

export const MIGRATIONS_TABLE = "padcode_api_migrations";

const runMigrations = Migrator.make({})({ loader: migrations, table: MIGRATIONS_TABLE });

const layerClient = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ApiConfig;
    return PgClient.layer({
      url: config.databaseUrl,
      connectTimeout: Duration.seconds(5),
      acquireTimeout: Duration.seconds(10),
      applicationName: "padcode-api",
    });
  }),
);

/** The Postgres client, with every migration applied before it is handed out. */
export const layer = Layer.effectDiscard(runMigrations).pipe(Layer.provideMerge(layerClient));
