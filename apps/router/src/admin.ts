/**
 * Offline admin, run in a router pod: `node src/admin.ts seed --user <id> --file <handover.json>
 * [--project-id <prj> [--key-stdin] [--key-id <id>]] [--email <address>]`. See `seedUser`.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import pg from "pg";

import { LEASE_TTL_MS, isValidUserId } from "./children.ts";
import { type RouterConfig, readConfig } from "./config.ts";
import { decrypt, encrypt, randomToken } from "./crypto.ts";
import * as Db from "./db.ts";
import { pushDatabase, restoreState, saveFiles, stateDirOf, type UserLocation } from "./state.ts";

/** As root, the seed and its file handling run as this uid, outside the users' uid pool. */
const ADMIN_UID = 29_999;

/** The T3 server subcommand `seed` runs. */
export const SEED_SUBCOMMAND = "padcode-seed";

export class AdminError extends Error {
  readonly status: number;
  constructor(message: string, status = 1) {
    super(message);
    this.status = status;
  }
}

export interface SeedInput {
  readonly userId: string;
  readonly file: string;
  readonly projectId?: string;
  readonly key?: string;
  readonly keyId?: string;
  readonly email?: string;
}

/**
 * Seeds a user's T3 state, before their first sign-in too: creates their row (with a pre-provisioned
 * project and key when given), takes their lease (refused while their server runs anywhere),
 * restores their state, runs `node <t3Bin> padcode-seed --home <T3CODE_HOME> --file <file>`
 * (idempotent, 0 on success), replicates the result back and releases the lease.
 */
export async function seedUser(
  config: RouterConfig,
  db: Db.Queryable,
  input: SeedInput,
): Promise<string> {
  const { userId } = input;
  if (!isValidUserId(userId)) throw new AdminError("--user is not a valid user id");
  if (!NodeFS.existsSync(input.file)) throw new AdminError(`${input.file} does not exist`);
  if (input.key && !input.projectId) throw new AdminError("a key needs --project-id");

  await Db.migrate(db);
  await Db.upsertUser(db, {
    userId,
    email: input.email ?? null,
    statePrefix: `${config.statePrefix}users/${userId}`,
  });
  if (input.projectId) {
    await Db.storeProject(db, {
      userId,
      projectId: input.projectId,
      ...(input.key ? { keyCiphertext: encrypt(config.keySecret, input.key, userId) } : {}),
      ...(input.keyId ? { keyId: input.keyId } : {}),
    });
  }
  const user = (await Db.getUser(db, userId))!;

  const owner = `admin:${config.podName}:${process.pid}`;
  if (!(await Db.acquireLease(db, { userId, owner, ttlMs: LEASE_TTL_MS }))) {
    throw new AdminError(
      "the user's server is running, or another process holds their lease; try later",
      2,
    );
  }
  const renew = setInterval(
    () => void Db.renewLease(db, { userId, owner, ttlMs: LEASE_TTL_MS }).catch(() => undefined),
    30_000,
  );
  const home = NodePath.join(config.dataDir, "admin", `${userId}-${randomToken(6)}`);
  try {
    const uid = process.getuid?.() === 0 ? ADMIN_UID : undefined;
    await NodeFS.promises.mkdir(NodePath.dirname(home), { recursive: true, mode: 0o711 });
    for (const dir of [home, stateDirOf(home)]) {
      await NodeFS.promises.mkdir(dir, { mode: 0o700 });
      if (uid !== undefined) await NodeFS.promises.chown(dir, uid, uid);
    }
    // The hand-over file is read by the seed, as that uid.
    if (uid !== undefined)
      await NodeFS.promises.copyFile(input.file, NodePath.join(home, "handover.json"));
    const handover = uid === undefined ? input.file : NodePath.join(home, "handover.json");
    if (uid !== undefined) await NodeFS.promises.chown(handover, uid, uid);
    const location: UserLocation | undefined = config.stateBucket
      ? { bucket: config.stateBucket, prefix: user.state_prefix }
      : undefined;
    if (location) await restoreState(location, home, config.litestreamBin, uid);

    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      NODE_ENV: "production",
      T3CODE_HOME: home,
      ...config.childEnv,
      PADDOCK_BASE_URL: config.paddockBaseUrl,
      ...(user.project_id ? { PADDOCK_PROJECT_ID: user.project_id } : {}),
      ...(user.key_ciphertext
        ? { PADDOCK_API_KEY: decrypt(config.keySecret, user.key_ciphertext, userId) }
        : {}),
    };
    const status = await new Promise<number | null>((resolve, reject) => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        [config.t3Bin, SEED_SUBCOMMAND, "--home", home, "--file", handover],
        { env, stdio: "inherit", ...(uid === undefined ? {} : { uid, gid: uid }) },
      );
      child.once("error", reject);
      child.once("exit", resolve);
    });
    if (status !== 0) {
      throw new AdminError(
        status === 78
          ? `${SEED_SUBCOMMAND}: a server holds the user's home (exit 78); nothing was saved`
          : `${SEED_SUBCOMMAND} exited with ${status}; nothing was saved`,
      );
    }
    if (!location) return `seeded ${userId} (no bucket: nothing saved)`;
    // The seed's result is written back only while the lease is still ours.
    if (!(await Db.renewLease(db, { userId, owner, ttlMs: LEASE_TTL_MS }))) {
      throw new AdminError("lost the user's lease while seeding; nothing was saved");
    }
    await pushDatabase(location, home, config.litestreamBin, { uid });
    await saveFiles(location, home, undefined, uid);
    return `seeded ${userId}, saved to gs://${location.bucket}/${location.prefix}`;
  } finally {
    clearInterval(renew);
    await Db.releaseLease(db, { userId, owner }).catch(() => undefined);
    await NodeFS.promises.rm(home, { recursive: true, force: true });
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function main(argv: string[]) {
  const [command, ...args] = argv;
  if (command !== "seed") {
    throw new AdminError(
      "usage: admin.ts seed --user <id> --file <handover.json> [--project-id <prj> [--key-stdin] [--key-id <id>]] [--email <address>]",
    );
  }
  const { values } = NodeUtil.parseArgs({
    args,
    options: {
      user: { type: "string" },
      file: { type: "string" },
      "project-id": { type: "string" },
      "key-stdin": { type: "boolean", default: false },
      "key-id": { type: "string" },
      email: { type: "string" },
    },
  });
  if (!values.user || !values.file) throw new AdminError("--user and --file are required");
  const key = values["key-stdin"] ? await readStdin() : undefined;
  if (values["key-stdin"] && !key) throw new AdminError("no key on stdin");
  const config = readConfig();
  const db = new pg.Pool({ connectionString: config.databaseUrl, max: 2 });
  try {
    const result = await seedUser(config, db, {
      userId: values.user,
      file: NodePath.resolve(values.file),
      ...(values["project-id"] ? { projectId: values["project-id"] } : {}),
      ...(key ? { key } : {}),
      ...(values["key-id"] ? { keyId: values["key-id"] } : {}),
      ...(values.email ? { email: values.email } : {}),
    });
    process.stdout.write(`${result}\n`);
  } finally {
    await db.end();
  }
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (cause) {
    process.stderr.write(
      `padcode-admin: ${cause instanceof Error ? cause.message : String(cause)}\n`,
    );
    process.exitCode = cause instanceof AdminError ? cause.status : 1;
  }
}
