/**
 * Padcode router: Login with Paddock in front of one T3 server per signed-in user.
 * Run with `node src/main.ts`; configuration is in the environment (see config.ts).
 */
import pg from "pg";

import { Children } from "./children.ts";
import { readConfig } from "./config.ts";
import { migrate } from "./db.ts";
import { createRouterServer } from "./server.ts";

const log = (message: string, fields: Record<string, unknown> = {}) =>
  process.stdout.write(
    `${JSON.stringify({ time: new Date().toISOString(), message, ...fields })}\n`,
  );

const config = readConfig();
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
pool.on("error", (cause: Error) => log("postgres pool error", { error: cause.message }));
await migrate(pool);

const children = new Children(config, pool, log);
await children.recover();
children.start();

const server = createRouterServer({ config, db: pool, children, log });
server.listen(config.port, config.host, () =>
  log("padcode router listening", {
    host: config.host,
    port: config.port,
    pod: config.podName,
    persistence: config.stateBucket ? `gs://${config.stateBucket}` : "off",
    idleMinutes: config.idleMs / 60_000,
    maxUsers: config.maxUsers,
  }),
);

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  log("shutting down", { signal });
  server.close();
  server.closeAllConnections();
  await children.stopAll();
  await pool.end();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
