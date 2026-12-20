import * as PgClient from "@effect/sql-pg/PgClient";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Migrator from "effect/sql/Migrator";

import { ApiConfig } from "./config.ts";
import Migration001 from "./migrations/001_Baseline.ts";
import Migration002 from "./migrations/002_Auth.ts";
import Migration003 from "./migrations/003_Voice.ts";
import Migration004 from "./migrations/004_UserData.ts";
import Migration005 from "./migrations/005_GitHub.ts";
import Migration006 from "./migrations/006_StreamConsumer.ts";
import Migration007 from "./migrations/007_Push.ts";
import Migration008 from "./migrations/008_Search.ts";
import Migration009 from "./migrations/009_Shares.ts";
import Migration010 from "./migrations/010_SessionWatch.ts";
import Migration011 from "./migrations/011_OAuthTokens.ts";
import Migration012 from "./migrations/012_FollowUpQueue.ts";
import Migration013 from "./migrations/013_SearchArchived.ts";
import Migration014 from "./migrations/014_StreamRetries.ts";
import Migration015 from "./migrations/015_UserMessageTimes.ts";
import Migration016 from "./migrations/016_AgentSessionWatches.ts";
import Migration017 from "./migrations/017_AutoSettle.ts";
import Migration018 from "./migrations/018_DeferredCompletions.ts";
import Migration019 from "./migrations/019_AutoSettleClocks.ts";
import Migration020 from "./migrations/020_DeferredCompletionAge.ts";
import Migration021 from "./migrations/021_ScheduledTasks.ts";
import Migration022 from "./migrations/022_PullRequestLinks.ts";
import Migration023 from "./migrations/023_ScheduledTaskRunner.ts";
import Migration024 from "./migrations/024_Servers.ts";
import Migration025 from "./migrations/025_ServerActivity.ts";
import Migration026 from "./migrations/026_PersonalLists.ts";

const migrations = Migrator.fromRecord({
  "001_Baseline": Migration001,
  "002_Auth": Migration002,
  "003_Voice": Migration003,
  "004_UserData": Migration004,
  "005_GitHub": Migration005,
  "006_StreamConsumer": Migration006,
  "007_Push": Migration007,
  "008_Search": Migration008,
  "009_Shares": Migration009,
  "010_SessionWatch": Migration010,
  "011_OAuthTokens": Migration011,
  "012_FollowUpQueue": Migration012,
  "013_SearchArchived": Migration013,
  "014_StreamRetries": Migration014,
  "015_UserMessageTimes": Migration015,
  "016_AgentSessionWatches": Migration016,
  "017_AutoSettle": Migration017,
  "018_DeferredCompletions": Migration018,
  "019_AutoSettleClocks": Migration019,
  "020_DeferredCompletionAge": Migration020,
  "021_ScheduledTasks": Migration021,
  "022_PullRequestLinks": Migration022,
  "023_ScheduledTaskRunner": Migration023,
  "024_Servers": Migration024,
  "025_ServerActivity": Migration025,
  "026_PersonalLists": Migration026,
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
      // Cloud SQL server certificates name the instance, not the address we connect to: the chain
      // is verified against the instance CA, the host name is not.
      ssl: Option.match(config.databaseCa, {
        onNone: () => undefined,
        onSome: (ca) => ({ ca, checkServerIdentity: () => undefined }),
      }),
    });
  }),
);

export const layer = Layer.effectDiscard(runMigrations).pipe(Layer.provideMerge(layerClient));
