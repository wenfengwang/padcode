/**
 * A user's state on local disk and in GCS. The T3 server keeps it under `<home>/userdata`:
 * `statev2.sqlite` is restored and replicated by Litestream (`<prefix>/litestream`), and the small
 * files beside it travel as one tarball (`<prefix>/files.tar.gz`). Logs, caches and the process
 * lock stay local and are dropped with the directory.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

import { getObject, putObject } from "./gcs.ts";

/** What survives a restart besides the database; the same list deploy/entrypoint.sh keeps. */
const PERSISTED = [
  "secrets",
  "settings.json",
  "keybindings.json",
  "keybindings-migrations",
  "environment-id",
  "anonymous-id",
  "themes",
  "attachments",
];

export const DATABASE_FILE = "statev2.sqlite";
const RUN_TIMEOUT_MS = 120_000;

export interface UserLocation {
  readonly bucket: string;
  /** Bucket-relative prefix of the user's objects, e.g. `users/user_2abc`. */
  readonly prefix: string;
}

export const stateDirOf = (home: string) => NodePath.join(home, "userdata");
export const replicaUrl = (location: UserLocation) =>
  `gs://${location.bucket}/${location.prefix}/litestream`;
const filesObject = (location: UserLocation) => `${location.prefix}/files.tar.gz`;

/**
 * The environment of the processes that work on a user's files as that user's uid (Litestream,
 * tar): no router secrets, which that uid could otherwise read from /proc.
 */
export function userToolEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home };
  for (const name of ["GCE_METADATA_HOST", "GOOGLE_APPLICATION_CREDENTIALS"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

export interface RunOptions {
  readonly cwd?: string;
  readonly input?: NodeStream.Readable;
  /** Run as this uid (and gid), with `userToolEnv(home)`. */
  readonly as?: { readonly uid: number | undefined; readonly home: string };
  readonly signal?: AbortSignal;
}

/** Runs a command to completion (killed after a timeout or on `signal`); stdin may be a stream. */
export function run(
  command: string,
  args: ReadonlyArray<string>,
  options: RunOptions = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const uid = options.as?.uid;
    const child = NodeChildProcess.spawn(command, args, {
      cwd: options.cwd,
      stdio: [options.input ? "pipe" : "ignore", "ignore", "pipe"],
      timeout: RUN_TIMEOUT_MS,
      killSignal: "SIGKILL",
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.as ? { env: userToolEnv(options.as.home) } : {}),
      ...(uid === undefined ? {} : { uid, gid: uid }),
    });
    const err: Buffer[] = [];
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `${NodePath.basename(command)} exited with ${code ?? signal}: ${Buffer.concat(err).toString().trim().slice(0, 500)}`,
          ),
        );
    });
    if (options.input && child.stdin) {
      options.input.on("error", (cause) => child.stdin?.destroy(cause));
      options.input.pipe(child.stdin);
    }
  });
}

/**
 * Restores the user's files and database into `home`, whose `userdata` must exist and belong to
 * `uid`. Both run as that uid, so nothing in the home can make root write elsewhere.
 */
export async function restoreState(
  location: UserLocation,
  home: string,
  litestreamBin: string,
  uid: number | undefined,
  signal?: AbortSignal,
): Promise<void> {
  const stateDir = stateDirOf(home);
  const as = { uid, home };
  const archive = await getObject(location.bucket, filesObject(location), signal);
  if (archive) {
    await run("tar", ["-xzf", "-", "--no-same-owner", "-C", stateDir], {
      input: archive,
      as,
      ...(signal ? { signal } : {}),
    });
  }
  await run(
    litestreamBin,
    [
      "restore",
      "-if-replica-exists",
      "-o",
      NodePath.join(stateDir, DATABASE_FILE),
      replicaUrl(location),
    ],
    { as, ...(signal ? { signal } : {}) },
  );
}

/** A cheap fingerprint of the persisted files (paths, sizes, mtimes), to skip unchanged uploads. */
async function fingerprint(stateDir: string, present: ReadonlyArray<string>): Promise<string> {
  const hash = NodeCrypto.createHash("sha256");
  const walk = async (relative: string): Promise<void> => {
    const stat = await NodeFS.promises.lstat(NodePath.join(stateDir, relative));
    hash.update(`${relative}\0${stat.size}\0${stat.mtimeMs}\0${stat.mode}\n`);
    if (stat.isDirectory()) {
      const entries = await NodeFS.promises.readdir(NodePath.join(stateDir, relative));
      for (const entry of entries.toSorted()) await walk(NodePath.join(relative, entry));
    }
  };
  for (const name of present) await walk(name);
  return hash.digest("hex");
}

/**
 * Uploads the persisted files when they changed since `last`; returns the fingerprint now stored.
 * The archive streams from `tar` (run as the server's uid, when given) straight to GCS.
 */
export async function saveFiles(
  location: UserLocation,
  home: string,
  last: string | undefined,
  uid?: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const stateDir = stateDirOf(home);
  const present = PERSISTED.filter((name) => NodeFS.existsSync(NodePath.join(stateDir, name)));
  if (present.length === 0) return last;
  const current = await fingerprint(stateDir, present);
  if (current === last) return last;
  // The archive is written to a file first (by tar, as the server's uid) and uploaded only after
  // tar succeeded, so a failed or cut-short tar never replaces the last good archive.
  const archive = NodePath.join(
    home,
    "tmp",
    `files-${NodeCrypto.randomBytes(6).toString("hex")}.tar.gz`,
  );
  try {
    await run("tar", ["-czf", archive, "--exclude=*.tmp", ...present], {
      cwd: stateDir,
      as: { uid, home },
      ...(signal ? { signal } : {}),
    });
    // The directory is the user's: open without following a link, and only their own file.
    const handle = await NodeFS.promises.open(
      archive,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || (uid !== undefined && stat.uid !== uid)) {
        throw new Error("the archive is not the file tar wrote");
      }
      if (signal?.aborted) throw new Error("aborted");
      await putObject(
        location.bucket,
        filesObject(location),
        handle.createReadStream({ autoClose: false }),
        signal,
      );
    } finally {
      await handle.close();
    }
  } finally {
    await NodeFS.promises.rm(archive, { force: true });
  }
  return current;
}

/**
 * Replicates the database once, for a process that changed it while no Litestream was following
 * it: Litestream starts, catches up with the file, and is stopped. Fails if it exits on its own or
 * with an error.
 */
export async function pushDatabase(
  location: UserLocation,
  home: string,
  litestreamBin: string,
  options: { uid?: number | undefined; signal?: AbortSignal; settleMs?: number } = {},
): Promise<void> {
  const settleMs = options.settleMs ?? 5_000;
  if (options.signal?.aborted) throw new Error("aborted");
  const litestream = NodeChildProcess.spawn(
    litestreamBin,
    ["replicate", NodePath.join(stateDirOf(home), DATABASE_FILE), replicaUrl(location)],
    {
      stdio: ["ignore", "inherit", "inherit"],
      env: userToolEnv(home),
      ...(options.signal ? { signal: options.signal, killSignal: "SIGKILL" as const } : {}),
      ...(options.uid === undefined ? {} : { uid: options.uid, gid: options.uid }),
    },
  );
  litestream.on("error", () => undefined);
  const exited = new Promise<number | null>((resolve) => litestream.once("exit", resolve));
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, settleMs))]);
  if (litestream.exitCode !== null) {
    throw new Error(`litestream exited early with ${litestream.exitCode}`);
  }
  litestream.kill("SIGTERM");
  const timer = setTimeout(() => litestream.kill("SIGKILL"), 30_000);
  const code = await exited;
  clearTimeout(timer);
  if (code !== 0 || options.signal?.aborted) {
    throw new Error(`litestream exited with ${code} while stopping`);
  }
}
