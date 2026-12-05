/**
 * Padcode router: Login with Paddock in front of one T3 server per signed-in user.
 * Run with `node src/main.ts`; configuration is in the environment (see config.ts).
 */
import pg from "pg";

import { Children, QUERY_TIMEOUT_MS } from "./children.ts";
import { readConfig } from "./config.ts";
import { migrate } from "./db.ts";
import { createRouterServer } from "./server.ts";

const log = (message: string, fields: Record<string, unknown> = {}) =>
  process.stdout.write(
    `${JSON.stringify({ time: new Date().toISOString(), message, ...fields })}\n`,
  );

const config = readConfig();
// Users' servers each get a uid of their own only when the router is root; without that, one pod
// may serve one user, and only for development.
const root = process.getuid?.() === 0;
if (!root && process.env.PADCODE_DEV_ALLOW_NON_ROOT !== "1") {
  throw new Error("the router must run as root (PADCODE_DEV_ALLOW_NON_ROOT=1 for development)");
}
if (!root && config.maxUsers > 1) {
  throw new Error("without root (a uid per user), PADCODE_MAX_USERS must be 1");
}
const makePool = (max: number) => {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max,
    connectionTimeoutMillis: 5_000,
    query_timeout: QUERY_TIMEOUT_MS,
  });
  pool.on("error", (cause: Error) => log("postgres pool error", { error: cause.message }));
  return pool;
};
const pool = makePool(10);
// Lease renewals have connections of their own, so busy requests cannot starve them.
const leasePool = makePool(2);
const db = pool;

const children = new Children(config, db, log, { leaseDb: leasePool });
let ready = false;
const server = createRouterServer({ config, db, children, log, ready: () => ready });
server.listen(config.port, config.host, () =>
  log("padcode router listening", {
    host: config.host,
    port: config.port,
    pod: config.podName,
    persistence: config.stateBucket ? `gs://${config.stateBucket}/${config.statePrefix}` : "off",
    idleMinutes: config.idleMs / 60_000,
    maxUsers: config.maxUsers,
  }),
);

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  log("shutting down", { signal });
  // /healthz turns 503 at once; connections stay open while users' state is saved.
  const stopped = children.stopAll();
  await stopped;
  server.close();
  server.closeAllConnections();
  await pool.end();
  await leasePool.end();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

// Postgres may not be up yet: keep answering (503) and retry instead of crash-looping.
for (let attempt = 1; !ready; attempt++) {
  try {
    await migrate(db);
    await children.recover();
    children.start();
    ready = true;
    log("padcode router ready");
  } catch (cause) {
    log("postgres not ready; retrying", { attempt, error: String(cause) });
    await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, 1_000 * attempt)));
  }
}
