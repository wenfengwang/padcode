/**
 * One T3 server per signed-in user, started on demand and stopped when idle. A start takes the
 * user's lease, restores their state from GCS and spawns the server on a loopback port; a stop
 * saves the state, releases the lease and deletes the directory.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import type { RouterConfig } from "./config.ts";
import { decrypt, randomToken } from "./crypto.ts";
import * as Db from "./db.ts";
import {
  DATABASE_FILE,
  run,
  replicaUrl,
  restoreState,
  saveFiles,
  stateDirOf,
  type UserLocation,
} from "./state.ts";

export const LEASE_TTL_MS = 90_000;
const LEASE_RENEW_MS = 30_000;
const READY_TIMEOUT_MS = 90_000;
const FILE_SYNC_MS = 60_000;
const STOP_GRACE_MS = 20_000;
const CHILD_UID_BASE = 20_000;

export type ChildStartReason = "no_key" | "lease_held" | "capacity" | "closing" | "failed";

export class ChildStartError extends Error {
  readonly reason: ChildStartReason;
  constructor(reason: ChildStartReason, message: string) {
    super(message);
    this.reason = reason;
  }
}

export interface Child {
  readonly userId: string;
  readonly port: number;
  /** Bearer token the child accepts as its owner. */
  readonly secret: string;
  readonly home: string;
  /** The uid the server runs as, when the router runs as root; see `Children.uids`. */
  readonly uid: number | undefined;
  readonly process: NodeChildProcess.ChildProcess;
  litestream: NodeChildProcess.ChildProcess | undefined;
  /** Open proxied WebSockets and in-flight HTTP requests; the child is idle when both are 0. */
  sockets: number;
  requests: number;
  lastActive: number;
  filesHash: string | undefined;
  stopped: boolean;
}

type Log = (message: string, fields?: Record<string, unknown>) => void;

export const isValidUserId = (userId: string) => /^[A-Za-z0-9_-]{1,128}$/.test(userId);

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("no port")),
      );
    });
  });
}

const exited = (child: NodeChildProcess.ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise<void>((resolve) => child.once("exit", () => resolve()));

async function terminate(
  child: NodeChildProcess.ChildProcess | undefined,
  graceMs: number,
): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), graceMs);
  await exited(child);
  clearTimeout(timer);
}

function pipeOutput(child: NodeChildProcess.ChildProcess, prefix: string) {
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    NodeReadline.createInterface({ input: stream }).on("line", (line) =>
      process.stdout.write(`${prefix} ${line}\n`),
    );
  }
}

export class Children {
  private readonly live = new Map<string, Child>();
  private readonly starting = new Map<string, Promise<Child>>();
  private readonly stopping = new Map<string, Promise<void>>();
  private timers: NodeJS.Timeout[] = [];
  private closing = false;
  /**
   * Run as root (the image's default), each user's server gets a uid of its own from this pool and
   * a home only that uid can enter, so servers on one pod cannot read each other's files or the
   * router's secrets. Not root (tests, local dev): everything runs as the router's user.
   */
  private readonly freeUids: number[] | undefined;

  private readonly config: RouterConfig;
  private readonly db: Db.Db;
  private readonly log: Log;

  constructor(config: RouterConfig, db: Db.Db, log: Log) {
    this.config = config;
    this.db = db;
    this.log = log;
    this.freeUids =
      process.getuid?.() === 0
        ? Array.from({ length: config.maxUsers + 4 }, (_, index) => CHILD_UID_BASE + index)
        : undefined;
  }

  /** Forgets leases and files a previous run of this pod left behind. */
  async recover(): Promise<void> {
    await Db.releaseAllLeases(this.db, this.config.podName);
    const users = NodePath.join(this.config.dataDir, "users");
    await NodeFS.promises.rm(users, { recursive: true, force: true });
    // Servers running as their own uid may pass through, but not list it.
    await NodeFS.promises.mkdir(users, { recursive: true });
    await NodeFS.promises.chmod(users, 0o711);
  }

  start(): void {
    this.timers.push(
      setInterval(() => void this.renewLeases(), LEASE_RENEW_MS),
      setInterval(() => void this.reapIdle(), Math.min(30_000, this.config.idleMs / 2)),
    );
    for (const timer of this.timers) timer.unref();
  }

  isClosing(): boolean {
    return this.closing;
  }

  liveCount(): number {
    return this.live.size;
  }

  /** The user's running server, starting it when there is none. */
  async get(userId: string): Promise<Child> {
    if (this.closing) throw new ChildStartError("closing", "this server is shutting down");
    const pendingStop = this.stopping.get(userId);
    if (pendingStop) await pendingStop;
    const live = this.live.get(userId);
    if (live && !live.stopped) return live;
    let pending = this.starting.get(userId);
    if (!pending) {
      pending = this.launch(userId).finally(() => this.starting.delete(userId));
      this.starting.set(userId, pending);
    }
    return pending;
  }

  private location(user: Db.UserRow): UserLocation | undefined {
    return this.config.stateBucket
      ? { bucket: this.config.stateBucket, prefix: user.state_prefix }
      : undefined;
  }

  private async launch(userId: string): Promise<Child> {
    if (!isValidUserId(userId)) throw new ChildStartError("failed", "invalid user id");
    const user = await Db.getUser(this.db, userId);
    if (!user?.key_ciphertext || !user.project_id) {
      throw new ChildStartError("no_key", "the user has no Paddock key yet");
    }
    if (this.live.size + this.starting.size > this.config.maxUsers) {
      throw new ChildStartError("capacity", "this server is full");
    }
    const owner = this.config.podName;
    if (!(await Db.acquireLease(this.db, { userId, owner, ttlMs: LEASE_TTL_MS }))) {
      throw new ChildStartError("lease_held", "the user's workspace is open on another server");
    }
    const home = NodePath.join(this.config.dataDir, "users", userId);
    const location = this.location(user);
    const uid = this.freeUids?.shift();
    let child: NodeChildProcess.ChildProcess | undefined;
    try {
      await NodeFS.promises.rm(home, { recursive: true, force: true });
      await NodeFS.promises.mkdir(stateDirOf(home), { recursive: true, mode: 0o700 });
      const startedAt = Date.now();
      if (location) await restoreState(location, home, this.config.litestreamBin);
      if (uid !== undefined) {
        await run("chown", ["-R", `${uid}:${uid}`, home]);
        await NodeFS.promises.chmod(home, 0o700);
      }
      const restoredAt = Date.now();

      const port = await freePort();
      // Fresh for every start: it is only ever known to this router and that one server.
      const secret = randomToken(32);
      const apiKey = decrypt(this.config.keySecret, user.key_ciphertext, userId);
      child = NodeChildProcess.spawn(process.execPath, [this.config.t3Bin, "serve"], {
        cwd: home,
        env: this.childEnv({ home, port, secret, apiKey, projectId: user.project_id }),
        stdio: ["ignore", "pipe", "pipe"],
        ...(uid === undefined ? {} : { uid, gid: uid }),
      });
      pipeOutput(child, `[t3 ${userId}]`);
      await this.waitReady(child, port);
      await Db.renewLease(this.db, { userId, owner, ttlMs: LEASE_TTL_MS });
      this.log("user server ready", {
        userId,
        port,
        restoreMs: restoredAt - startedAt,
        startMs: Date.now() - restoredAt,
      });

      const entry: Child = {
        userId,
        port,
        secret,
        home,
        uid,
        process: child,
        litestream: undefined,
        sockets: 0,
        requests: 0,
        lastActive: Date.now(),
        filesHash: undefined,
        stopped: false,
      };
      this.live.set(userId, entry);
      child.once("exit", (code, signal) => {
        if (entry.stopped) return;
        this.log("user server exited", { userId, code, signal });
        void this.stop(userId);
      });
      if (location) {
        this.replicate(entry, location);
        const timer = setInterval(() => void this.syncFiles(entry, location), FILE_SYNC_MS);
        timer.unref();
        child.once("exit", () => clearInterval(timer));
      }
      return entry;
    } catch (cause) {
      await terminate(child, STOP_GRACE_MS);
      await Db.releaseLease(this.db, { userId, owner }).catch(() => undefined);
      await NodeFS.promises.rm(home, { recursive: true, force: true }).catch(() => undefined);
      if (uid !== undefined) this.freeUids?.push(uid);
      if (cause instanceof ChildStartError) throw cause;
      this.log("user server failed to start", { userId, error: String(cause) });
      throw new ChildStartError("failed", "the user's server did not start");
    }
  }

  private childEnv(input: {
    home: string;
    port: number;
    secret: string;
    apiKey: string;
    projectId: string;
  }): NodeJS.ProcessEnv {
    // Only what the T3 server needs: none of the router's own secrets.
    const inherited: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (name.startsWith("T3CODE_") || ["PATH", "LANG", "TZ", "NODE_OPTIONS"].includes(name)) {
        inherited[name] = value;
      }
    }
    return {
      ...inherited,
      ...this.config.childEnv,
      HOME: input.home,
      NODE_ENV: "production",
      T3CODE_HOME: input.home,
      T3CODE_HOST: "127.0.0.1",
      T3CODE_PORT: String(input.port),
      T3CODE_MODE: "web",
      T3CODE_NO_BROWSER: "1",
      T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "false",
      T3CODE_TELEMETRY_ENABLED: "false",
      DO_NOT_TRACK: "1",
      PADCODE_ROUTER_SECRET: input.secret,
      PADDOCK_API_KEY: input.apiKey,
      PADDOCK_BASE_URL: this.config.paddockBaseUrl,
      PADDOCK_PROJECT_ID: input.projectId,
    };
  }

  private async waitReady(child: NodeChildProcess.ChildProcess, port: number): Promise<void> {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    const gone = () => child.exitCode !== null || child.signalCode !== null;
    while (Date.now() < deadline && !gone()) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`);
        await response.body?.cancel();
        if (response.status === 200) return;
      } catch {
        // Not listening yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(gone() ? "exited before it was ready" : "not ready in time");
  }

  /** Litestream follows the database for as long as the server runs, restarting if it dies. */
  private replicate(entry: Child, location: UserLocation) {
    const database = NodePath.join(stateDirOf(entry.home), DATABASE_FILE);
    const launch = () => {
      if (entry.stopped) return;
      const litestream = NodeChildProcess.spawn(
        this.config.litestreamBin,
        ["replicate", database, replicaUrl(location)],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      pipeOutput(litestream, `[litestream ${entry.userId}]`);
      entry.litestream = litestream;
      litestream.once("exit", (code, signal) => {
        if (entry.stopped) return;
        this.log("litestream exited; restarting", { userId: entry.userId, code, signal });
        setTimeout(launch, 5_000).unref();
      });
    };
    launch();
  }

  private async syncFiles(entry: Child, location: UserLocation) {
    try {
      entry.filesHash = await saveFiles(location, entry.home, entry.filesHash);
    } catch (cause) {
      this.log("file sync failed", { userId: entry.userId, error: String(cause) });
    }
  }

  /** Stops the user's server, saves their state, releases the lease and deletes the directory. */
  stop(userId: string): Promise<void> {
    const existing = this.stopping.get(userId);
    if (existing) return existing;
    const entry = this.live.get(userId);
    if (!entry) return Promise.resolve();
    entry.stopped = true;
    this.live.delete(userId);
    const done = this.shutdown(entry, true).finally(() => this.stopping.delete(userId));
    this.stopping.set(userId, done);
    return done;
  }

  private async shutdown(entry: Child, save: boolean): Promise<void> {
    const { userId } = entry;
    if (!save) {
      entry.litestream?.kill("SIGKILL");
      entry.process.kill("SIGKILL");
    }
    await terminate(entry.process, STOP_GRACE_MS);
    const user = save ? await Db.getUser(this.db, userId).catch(() => undefined) : undefined;
    const location = user && this.location(user);
    if (location) {
      // Let Litestream pick up the last WAL frames the server wrote before it closed.
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    await terminate(entry.litestream, 30_000);
    if (location) await this.syncFiles(entry, location);
    if (save) {
      await Db.releaseLease(this.db, { userId, owner: this.config.podName }).catch((cause) =>
        this.log("lease release failed", { userId, error: String(cause) }),
      );
    }
    await NodeFS.promises.rm(entry.home, { recursive: true, force: true });
    if (entry.uid !== undefined) this.freeUids?.push(entry.uid);
    this.log("user server stopped", { userId, saved: Boolean(location) });
  }

  /** Refuses new starts, then stops every server in parallel, each saving its state. */
  async stopAll(): Promise<void> {
    this.closing = true;
    for (const timer of this.timers) clearInterval(timer);
    await Promise.allSettled(this.starting.values());
    await Promise.allSettled([...this.live.keys()].map((userId) => this.stop(userId)));
    await Promise.allSettled(this.stopping.values());
  }

  private async reapIdle() {
    const now = Date.now();
    for (const entry of this.live.values()) {
      if (
        entry.sockets === 0 &&
        entry.requests === 0 &&
        now - entry.lastActive >= this.config.idleMs
      ) {
        this.log("stopping idle user server", { userId: entry.userId });
        void this.stop(entry.userId);
      }
    }
  }

  private async renewLeases() {
    for (const entry of this.live.values()) {
      const held = await Db.renewLease(this.db, {
        userId: entry.userId,
        owner: this.config.podName,
        ttlMs: LEASE_TTL_MS,
      }).catch(() => true); // A Postgres blip is not a lost lease; the next renewal retries.
      if (!held && !entry.stopped) {
        // Another pod owns the user now: stop at once and write nothing more to their state.
        this.log("lease lost; stopping without saving", { userId: entry.userId });
        entry.stopped = true;
        this.live.delete(entry.userId);
        await this.shutdown(entry, false);
      }
    }
  }
}
