/**
 * A user's state on local disk and in GCS. The T3 server keeps it under `<home>/userdata`:
 * `statev2.sqlite` is restored and replicated by Litestream (`<prefix>/litestream`), and the small
 * files beside it travel as one tarball (`<prefix>/files.tar.gz`). Logs, caches and the process
 * lock stay local and are dropped with the directory.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { sha256 } from "./crypto.ts";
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

export interface UserLocation {
  readonly bucket: string;
  /** Bucket-relative prefix of the user's objects, e.g. `users/user_2abc`. */
  readonly prefix: string;
}

export const stateDirOf = (home: string) => NodePath.join(home, "userdata");
export const replicaUrl = (location: UserLocation) =>
  `gs://${location.bucket}/${location.prefix}/litestream`;
const filesObject = (location: UserLocation) => `${location.prefix}/files.tar.gz`;

export function run(
  command: string,
  args: ReadonlyArray<string>,
  options: { cwd?: string; input?: Buffer } = {},
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, args, {
      cwd: options.cwd,
      stdio: [options.input ? "pipe" : "ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else
        reject(
          new Error(
            `${NodePath.basename(command)} exited with ${code}: ${Buffer.concat(err).toString().trim().slice(0, 500)}`,
          ),
        );
    });
    if (options.input) child.stdin?.end(options.input);
  });
}

/** Restores the user's files and database into `home` (which must be empty). */
export async function restoreState(
  location: UserLocation,
  home: string,
  litestreamBin: string,
): Promise<void> {
  const stateDir = stateDirOf(home);
  await NodeFS.promises.mkdir(stateDir, { recursive: true, mode: 0o700 });
  const archive = await getObject(location.bucket, filesObject(location));
  if (archive) {
    await run("tar", ["-xf", "-", "-C", stateDir], { input: NodeZlib.gunzipSync(archive) });
  }
  await run(litestreamBin, [
    "restore",
    "-if-replica-exists",
    "-o",
    NodePath.join(stateDir, DATABASE_FILE),
    replicaUrl(location),
  ]);
}

/** Packs the persisted files; the hash is of the uncompressed tar, so unchanged files compare equal. */
export async function packFiles(home: string): Promise<{ archive: Buffer; hash: string } | null> {
  const stateDir = stateDirOf(home);
  const present = PERSISTED.filter((name) => NodeFS.existsSync(NodePath.join(stateDir, name)));
  if (present.length === 0) return null;
  const tar = await run("tar", ["-cf", "-", "--exclude=*.tmp", ...present], { cwd: stateDir });
  return { archive: NodeZlib.gzipSync(tar), hash: sha256(tar).toString("hex") };
}

/** Uploads the files when they changed since `lastHash`; returns the hash now stored. */
export async function saveFiles(
  location: UserLocation,
  home: string,
  lastHash: string | undefined,
): Promise<string | undefined> {
  const packed = await packFiles(home);
  if (!packed || packed.hash === lastHash) return lastHash;
  await putObject(location.bucket, filesObject(location), packed.archive);
  return packed.hash;
}

/**
 * Replicates the database once, for a process that changed it while no Litestream was following
 * it (the admin seed): Litestream starts, catches up with the file, and is stopped.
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
  await exited;
}
