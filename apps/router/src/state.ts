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

/** Runs a command to completion (killed after a timeout); stdin may be a stream. */
export function run(
  command: string,
  args: ReadonlyArray<string>,
  options: { cwd?: string; input?: NodeStream.Readable; uid?: number | undefined } = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, args, {
      cwd: options.cwd,
      stdio: [options.input ? "pipe" : "ignore", "ignore", "pipe"],
      timeout: RUN_TIMEOUT_MS,
      killSignal: "SIGKILL",
      ...(options.uid === undefined ? {} : { uid: options.uid, gid: options.uid }),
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

/** Restores the user's files and database into `home`. */
export async function restoreState(
  location: UserLocation,
  home: string,
  litestreamBin: string,
): Promise<void> {
  const stateDir = stateDirOf(home);
  await NodeFS.promises.mkdir(stateDir, { recursive: true, mode: 0o700 });
  const archive = await getObject(location.bucket, filesObject(location));
  if (archive) await run("tar", ["-xzf", "-", "-C", stateDir], { input: archive });
  await run(litestreamBin, [
    "restore",
    "-if-replica-exists",
    "-o",
    NodePath.join(stateDir, DATABASE_FILE),
    replicaUrl(location),
  ]);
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
): Promise<string | undefined> {
  const stateDir = stateDirOf(home);
  const present = PERSISTED.filter((name) => NodeFS.existsSync(NodePath.join(stateDir, name)));
  if (present.length === 0) return last;
  const current = await fingerprint(stateDir, present);
  if (current === last) return last;
  const tar = NodeChildProcess.spawn("tar", ["-czf", "-", "--exclude=*.tmp", ...present], {
    cwd: stateDir,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: RUN_TIMEOUT_MS,
    killSignal: "SIGKILL",
    ...(uid === undefined ? {} : { uid, gid: uid }),
  });
  const exited = new Promise<number | null>((resolve) => tar.once("close", resolve));
  const err: Buffer[] = [];
  tar.stderr.on("data", (chunk: Buffer) => err.push(chunk));
  // A tar that fails must not leave a truncated archive in place of the last good one.
  const failed = exited.then((code) =>
    code === 0
      ? undefined
      : new Error(`tar exited with ${code}: ${Buffer.concat(err).toString().slice(0, 300)}`),
  );
  const upload = putObject(location.bucket, filesObject(location), tar.stdout);
  const tarError = await failed;
  if (tarError) {
    await upload.catch(() => undefined);
    throw tarError;
  }
  await upload;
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
  settleMs = 5_000,
): Promise<void> {
  const litestream = NodeChildProcess.spawn(
    litestreamBin,
    ["replicate", NodePath.join(stateDirOf(home), DATABASE_FILE), replicaUrl(location)],
    { stdio: ["ignore", "inherit", "inherit"] },
  );
  const exited = new Promise<number | null>((resolve) => litestream.once("exit", resolve));
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, settleMs))]);
  if (litestream.exitCode !== null) {
    throw new Error(`litestream exited early with ${litestream.exitCode}`);
  }
  litestream.kill("SIGTERM");
  const timer = setTimeout(() => litestream.kill("SIGKILL"), 30_000);
  const code = await exited;
  clearTimeout(timer);
  if (code !== 0) throw new Error(`litestream exited with ${code} while stopping`);
}
