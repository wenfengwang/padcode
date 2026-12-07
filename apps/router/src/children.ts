/**
 * One T3 server per signed-in user, started on demand and stopped when idle. A start takes the
 * user's lease, restores their state from GCS and spawns the server on a loopback port; a stop
 * saves the state, releases the lease and deletes the directory. The lease is the fence.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import type { RouterConfig } from "./config.ts";
import { agentIdKey, decrypt, randomToken } from "./crypto.ts";
import * as Db from "./db.ts";
import {
  DATABASE_FILE,
  pushDatabase,
  replicaUrl,
  restoreState,
  userToolEnv,
  saveFiles,
  stateDirOf,
  type UserLocation,
} from "./state.ts";

const LEASE_TTL_MS = 300_000;
const LEASE_RENEW_MS = 30_000;
/** Bound on one Postgres call (pg's query_timeout in main.ts). */
export const QUERY_TIMEOUT_MS = 15_000;
/** Whatever is left of the SIGTERM grace (180 s) goes to saving users' state. */
const SHUTDOWN_SAVE_MS = 150_000;
const READY_TIMEOUT_MS = 90_000;
const FILE_SYNC_MS = 60_000;
const STOP_GRACE_MS = 20_000;
const SAVE_ATTEMPTS = 3;
const SAVE_RETRY_MS = 60_000;
const CHILD_UID_BASE = 20_000;

export type ChildStartReason = "no_key" | "lease_held" | "capacity" | "closing" | "busy" | "failed";

export class ChildStartError extends Error {
  readonly reason: ChildStartReason;
  constructor(reason: ChildStartReason, message: string) {
    super(message);
    this.reason = reason;
  }
}

/** A user's server from the start of its launch until its state is saved and released. */
export interface Child {
  readonly userId: string;
  phase: "starting" | "live" | "stopping";
  readonly home: string;
  /** Where the user's state lives in GCS, fixed at launch; undefined without a bucket. */
  location: UserLocation | undefined;
  /** The uid the server runs as when the router runs as root. */
  uid: number | undefined;
  port: number;
  /** Bearer token the server accepts as its owner; fresh for every start. */
  secret: string;
  process: NodeChildProcess.ChildProcess | undefined;
  litestream: NodeChildProcess.ChildProcess | undefined;
  /** Open proxied WebSockets and in-flight HTTP requests; the server is idle when both are 0. */
  sockets: number;
  requests: number;
  lastActive: number;
  /** Whether this pod took the user's lease for this server (only then is it renewed). */
  leased: boolean;
  /**
   * When the last successful renewal was sent (so the lease runs at least TTL from then); a
   * server that cannot renew stops well before the lease can expire.
   */
  lastRenewOk: number;
  /** Aborted when the server is fenced: cancels uploads and replication in flight. */
  readonly abort: AbortController;
  /** Set when the lease is (or may be) gone: nothing more may be written to the user's state. */
  fenced: boolean;
  filesHash: string | undefined;
  /** File uploads run one after another, so an older archive never overwrites a newer one. */
  fileSync: Promise<void>;
  started: Promise<Child> | undefined;
  stopped: Promise<void> | undefined;
}

export interface ChildrenOptions {
  readonly leaseTtlMs?: number;
  readonly renewMs?: number;
  /** Without a successful renewal for this long, the server is stopped without saving. */
  readonly fenceAfterMs?: number;
  /** Uids for users' servers; undefined runs them as the router's user (only when not root). */
  readonly uidPool?: ReadonlyArray<number> | undefined;
  /** A connection pool of its own for lease renewals, so busy requests cannot starve them. */
  readonly leaseDb?: Db.Queryable;
}

type Log = (message: string, fields?: Record<string, unknown>) => void;

const isValidUserId = (userId: string) => /^[A-Za-z0-9_-]{1,128}$/.test(userId);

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

const isRunning = (child: NodeChildProcess.ChildProcess | undefined) =>
  child !== undefined && child.exitCode === null && child.signalCode === null;

const exited = (child: NodeChildProcess.ChildProcess) =>
  isRunning(child)
    ? new Promise<void>((resolve) => child.once("exit", () => resolve()))
    : Promise.resolve();

/** Signals the process group a detached child leads, so its own children go too. */
function signalGroup(child: NodeChildProcess.ChildProcess, signal: NodeJS.Signals) {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The group is gone.
  }
}

/** SIGTERM, SIGKILL after `graceMs`, and SIGKILL to whatever is left of a detached group. */
async function terminate(
  child: NodeChildProcess.ChildProcess | undefined,
  graceMs: number,
  group: boolean,
): Promise<void> {
  if (!child) return;
  const send = (signal: NodeJS.Signals) =>
    group ? signalGroup(child, signal) : child.kill(signal);
  if (isRunning(child)) {
    send("SIGTERM");
    const timer = setTimeout(() => send("SIGKILL"), graceMs);
    await exited(child);
    clearTimeout(timer);
  }
  if (group) signalGroup(child, "SIGKILL");
}

function pipeOutput(child: NodeChildProcess.ChildProcess, prefix: string) {
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    NodeReadline.createInterface({ input: stream }).on("line", (line) =>
      process.stdout.write(`${prefix} ${line}\n`),
    );
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());

export class Children {
  private readonly config: RouterConfig;
  private readonly db: Db.Queryable;
  private readonly leaseDb: Db.Queryable;
  private readonly log: Log;
  private readonly slots = new Map<string, Child>();
  private readonly freeUids: number[] | undefined;
  private readonly leaseTtlMs: number;
  private readonly renewMs: number;
  private readonly fenceAfterMs: number;
  private timers: NodeJS.Timeout[] = [];
  private closing = false;

  constructor(config: RouterConfig, db: Db.Queryable, log: Log, options: ChildrenOptions = {}) {
    this.config = config;
    this.db = db;
    this.leaseDb = options.leaseDb ?? db;
    this.log = log;
    this.leaseTtlMs = options.leaseTtlMs ?? LEASE_TTL_MS;
    this.renewMs = options.renewMs ?? LEASE_RENEW_MS;
    // Two missed renewals and one slow query still leave the lease ours when we stop.
    this.fenceAfterMs =
      options.fenceAfterMs ?? this.leaseTtlMs - 2 * this.renewMs - QUERY_TIMEOUT_MS;
    // As root (the image), each user's server gets a uid of its own and a home only it can enter,
    // so servers cannot read each other's files or the router's secrets. Never root itself.
    this.freeUids =
      "uidPool" in options
        ? options.uidPool && [...options.uidPool]
        : process.getuid?.() === 0
          ? Array.from({ length: config.maxUsers }, (_, index) => CHILD_UID_BASE + index)
          : undefined;
  }

  /**
   * Picks up after a previous run of this container in the same pod. A user directory whose lease
   * this pod still holds is saved like a stopping server (with the same retries and lease
   * renewal) and kept until that succeeds; every other directory and lease is dropped.
   */
  async recover(): Promise<void> {
    const users = NodePath.join(this.config.dataDir, "users");
    await NodeFS.promises.mkdir(users, { recursive: true });
    const kept: Array<Child> = [];
    for (const userId of (await NodeFS.promises.readdir(users)).filter(isValidUserId)) {
      const home = NodePath.join(users, userId);
      const user = await Db.getUser(this.db, userId).catch(() => undefined);
      const location = user && this.location(user);
      if (!location) continue;
      const owner = this.config.podName;
      const sent = Date.now();
      const held = await Db.renewLease(this.leaseDb, {
        userId,
        owner,
        ttlMs: this.leaseTtlMs,
      }).catch(() => false);
      if (!held) continue;
      const ownerUid = (await NodeFS.promises.stat(home)).uid;
      const uid = process.getuid?.() === 0 && ownerUid !== 0 ? ownerUid : undefined;
      if (uid !== undefined && this.freeUids) {
        const index = this.freeUids.indexOf(uid);
        if (index >= 0) this.freeUids.splice(index, 1);
      }
      const slot = this.newSlot(userId, "stopping");
      slot.uid = uid;
      slot.location = location;
      slot.leased = true;
      slot.lastRenewOk = sent;
      kept.push(slot);
    }
    await Db.releaseAllLeases(
      this.db,
      this.config.podName,
      kept.map((slot) => slot.userId),
    );
    const keep = new Set(kept.map((slot) => slot.userId));
    for (const entry of await NodeFS.promises.readdir(users)) {
      if (!keep.has(entry)) {
        await NodeFS.promises.rm(NodePath.join(users, entry), { recursive: true, force: true });
      }
    }
    // Servers running as their own uid may pass through, but not list.
    await NodeFS.promises.chmod(this.config.dataDir, 0o711).catch(() => undefined);
    await NodeFS.promises.chmod(users, 0o711);
    for (const slot of kept) {
      this.log("saving a user's state left by the previous run", { userId: slot.userId });
      this.slots.set(slot.userId, slot);
      slot.stopped = this.shutdown(slot);
    }
  }

  start(): void {
    this.timers.push(
      setInterval(() => void this.renewLeases(), this.renewMs),
      // Checked on its own clock: a renewal that hangs must not hold the fence back.
      setInterval(() => this.fenceStale(), Math.min(5_000, this.renewMs)),
      setInterval(() => void this.reapIdle(), Math.min(30_000, this.config.idleMs / 2)),
      setInterval(() => void Db.purgeExpired(this.db).catch(() => undefined), 3_600_000),
    );
    for (const timer of this.timers) timer.unref();
  }

  isClosing(): boolean {
    return this.closing;
  }

  liveCount(): number {
    return [...this.slots.values()].filter((slot) => slot.phase === "live").length;
  }

  /** The user's running server, starting it when there is none. */
  async get(userId: string): Promise<Child> {
    if (this.closing) throw new ChildStartError("closing", "this server is shutting down");
    const slot = this.slots.get(userId);
    if (slot?.phase === "starting" && slot.started) return slot.started;
    if (slot?.phase === "live" && !slot.fenced) return slot;
    if (slot) {
      const stopped = slot.stopped ?? Promise.resolve();
      const done = await Promise.race([stopped.then(() => true), sleep(30_000).then(() => false)]);
      if (!done) throw new ChildStartError("busy", "the user's workspace is being saved");
      return this.get(userId);
    }
    if (!isValidUserId(userId)) throw new ChildStartError("failed", "invalid user id");
    // Starting and stopping servers hold memory and a uid too.
    if (this.slots.size >= this.config.maxUsers) {
      throw new ChildStartError("capacity", "this server is full");
    }
    const fresh = this.newSlot(userId, "starting");
    this.slots.set(userId, fresh);
    fresh.started = this.launch(fresh);
    return fresh.started;
  }

  private newSlot(userId: string, phase: Child["phase"]): Child {
    return {
      userId,
      phase,
      home: NodePath.join(this.config.dataDir, "users", userId),
      location: undefined,
      uid: undefined,
      port: 0,
      secret: "",
      process: undefined,
      litestream: undefined,
      sockets: 0,
      requests: 0,
      lastActive: Date.now(),
      leased: false,
      lastRenewOk: Date.now(),
      abort: new AbortController(),
      fenced: false,
      filesHash: undefined,
      fileSync: Promise.resolve(),
      started: undefined,
      stopped: undefined,
    };
  }

  private location(user: Db.UserRow): UserLocation | undefined {
    return this.config.stateBucket
      ? { bucket: this.config.stateBucket, prefix: user.state_prefix }
      : undefined;
  }

  private async launch(slot: Child): Promise<Child> {
    const { userId, home } = slot;
    const owner = this.config.podName;
    let leased = false;
    try {
      const user = await Db.getUser(this.db, userId);
      if (!user?.key_ciphertext || !user.project_id) {
        throw new ChildStartError("no_key", "the user has no Paddock key yet");
      }
      if (this.freeUids) {
        slot.uid = this.freeUids.shift();
        if (slot.uid === undefined) throw new ChildStartError("capacity", "no uid is free");
      }
      // Never a user's server as root.
      if (process.getuid?.() === 0 && (slot.uid === undefined || slot.uid === 0)) {
        throw new ChildStartError("capacity", "no uid for the user's server");
      }
      const sent = Date.now();
      if (!(await Db.acquireLease(this.leaseDb, { userId, owner, ttlMs: this.leaseTtlMs }))) {
        throw new ChildStartError("lease_held", "the user's workspace is open on another server");
      }
      leased = true;
      slot.leased = true;
      slot.lastRenewOk = sent;
      const location = this.location(user);
      slot.location = location;
      await NodeFS.promises.rm(home, { recursive: true, force: true });
      await NodeFS.promises.mkdir(NodePath.dirname(home), { recursive: true });
      for (const dir of [home, stateDirOf(home), NodePath.join(home, "tmp")]) {
        await NodeFS.promises.mkdir(dir, { mode: 0o700 });
        if (slot.uid !== undefined) await NodeFS.promises.chown(dir, slot.uid, slot.uid);
      }
      const startedAt = Date.now();
      // As the user's uid, so nothing restored into the home can make root write elsewhere.
      if (location) {
        await restoreState(location, home, this.config.litestreamBin, slot.uid, slot.abort.signal);
      }
      const restoredAt = Date.now();

      slot.port = await freePort();
      slot.secret = randomToken(32);
      const apiKey = decrypt(this.config.keySecret, user.key_ciphertext, userId);
      if (slot.fenced) throw new Error("lease lost while restoring");
      slot.process = NodeChildProcess.spawn(process.execPath, [this.config.t3Bin, "serve"], {
        cwd: home,
        env: this.childEnv(slot, apiKey, user.project_id),
        stdio: ["ignore", "pipe", "pipe"],
        // Its own process group, so a stop takes whatever it started with it.
        detached: true,
        ...(slot.uid === undefined ? {} : { uid: slot.uid, gid: slot.uid }),
      });
      pipeOutput(slot.process, `[t3 ${userId}]`);
      await this.waitReady(slot);
      if (!(await this.holds(slot))) throw new Error("lease lost while starting");
      slot.phase = "live";
      slot.lastActive = Date.now();
      this.log("user server ready", {
        userId,
        port: slot.port,
        restoreMs: restoredAt - startedAt,
        startMs: Date.now() - restoredAt,
      });
      slot.process.once("exit", (code, signal) => {
        if (slot.phase !== "live") return;
        this.log("user server exited", { userId, code, signal });
        void this.stop(userId);
      });
      if (location) {
        this.replicate(slot, location);
        // At once: secrets/ (the agent id seed, cookie keys) must not wait a minute.
        this.syncFiles(slot, location);
        const timer = setInterval(() => this.syncFiles(slot, location), FILE_SYNC_MS);
        timer.unref();
        slot.process.once("exit", () => clearInterval(timer));
      }
      return slot;
    } catch (cause) {
      slot.fenced = true;
      slot.abort.abort();
      await terminate(slot.process, STOP_GRACE_MS, true);
      if (leased) await Db.releaseLease(this.leaseDb, { userId, owner }).catch(() => undefined);
      await this.releaseSlot(slot);
      if (cause instanceof ChildStartError) throw cause;
      this.log("user server failed to start", { userId, error: String(cause) });
      throw new ChildStartError("failed", "the user's server did not start");
    }
  }

  /**
   * Forgets the slot: deletes the home and hands its uid back, but only once no process of that
   * uid is left (a server's descendants can leave its process group) and the home is gone.
   */
  private async releaseSlot(slot: Child) {
    if (this.slots.get(slot.userId) === slot) this.slots.delete(slot.userId);
    const uid = slot.uid;
    slot.uid = undefined;
    if (uid !== undefined) await killUid(uid);
    await NodeFS.promises
      .rm(slot.home, { recursive: true, force: true })
      .catch((cause) =>
        this.log("could not delete a home", { userId: slot.userId, error: String(cause) }),
      );
    if (uid === undefined) return;
    if (NodeFS.existsSync(slot.home)) {
      this.log("keeping a uid out of the pool: its home is still there", { uid });
      return;
    }
    this.freeUids?.push(uid);
  }

  /** Renews the slot's lease now; true while it is still ours. */
  private async holds(slot: Child): Promise<boolean> {
    const sent = Date.now();
    const held = await Db.renewLease(this.leaseDb, {
      userId: slot.userId,
      owner: this.config.podName,
      ttlMs: this.leaseTtlMs,
    });
    if (held) slot.lastRenewOk = Math.max(slot.lastRenewOk, sent);
    return held;
  }

  /** An abort signal for an upload: the fence, or the time left on the lease. */
  private uploadSignal(slot: Child): AbortSignal {
    const left = slot.lastRenewOk + this.leaseTtlMs - QUERY_TIMEOUT_MS - Date.now();
    return AbortSignal.any([slot.abort.signal, AbortSignal.timeout(Math.max(1_000, left))]);
  }

  private childEnv(slot: Child, apiKey: string, projectId: string): NodeJS.ProcessEnv {
    // Only what the T3 server needs: none of the router's own secrets.
    const inherited: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (name.startsWith("T3CODE_") || ["PATH", "LANG", "TZ"].includes(name)) {
        inherited[name] = value;
      }
    }
    return {
      ...inherited,
      ...this.config.childEnv,
      HOME: slot.home,
      TMPDIR: NodePath.join(slot.home, "tmp"),
      NODE_ENV: "production",
      // A cap on the heap, so one runaway server fails alone instead of taking the pod's memory.
      NODE_OPTIONS: `--max-old-space-size=${this.config.childHeapMb}`,
      T3CODE_HOME: slot.home,
      T3CODE_HOST: "127.0.0.1",
      T3CODE_PORT: String(slot.port),
      T3CODE_MODE: "web",
      T3CODE_ENVIRONMENT_LABEL: this.config.publicUrl.host,
      PADCODE_PUBLIC_URL: this.config.publicUrl.origin,
      T3CODE_NO_BROWSER: "1",
      T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "false",
      T3CODE_TELEMETRY_ENABLED: "false",
      DO_NOT_TRACK: "1",
      PADCODE_ROUTER_SECRET: slot.secret,
      PADDOCK_API_KEY: apiKey,
      PADDOCK_BASE_URL: this.config.paddockBaseUrl,
      PADDOCK_PROJECT_ID: projectId,
      PADDOCK_PROJECT: projectId,
      PADDOCK_AGENT_ID_KEY: agentIdKey(this.config.sessionSecret, slot.userId),
    };
  }

  private async waitReady(slot: Child): Promise<void> {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < deadline && isRunning(slot.process) && !slot.fenced) {
      try {
        const response = await fetch(`http://127.0.0.1:${slot.port}/.well-known/t3/environment`, {
          signal: AbortSignal.timeout(5_000),
        });
        await response.body?.cancel();
        if (response.status === 200) return;
      } catch {
        // Not listening yet.
      }
      await sleep(50);
    }
    throw new Error(isRunning(slot.process) ? "not ready in time" : "exited before it was ready");
  }

  /** Litestream follows the database for as long as the server runs, restarting if it dies. */
  private replicate(slot: Child, location: UserLocation) {
    const database = NodePath.join(stateDirOf(slot.home), DATABASE_FILE);
    const launch = () => {
      if (slot.phase !== "live" || slot.fenced) return;
      const litestream = NodeChildProcess.spawn(
        this.config.litestreamBin,
        ["replicate", database, replicaUrl(location)],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: userToolEnv(slot.home),
          ...(slot.uid === undefined ? {} : { uid: slot.uid, gid: slot.uid }),
        },
      );
      pipeOutput(litestream, `[litestream ${slot.userId}]`);
      slot.litestream = litestream;
      litestream.once("exit", (code, signal) => {
        if (slot.phase !== "live" || slot.fenced) return;
        this.log("litestream exited; restarting", { userId: slot.userId, code, signal });
        setTimeout(launch, 5_000).unref();
      });
    };
    launch();
  }

  /** Queues a file upload after the ones before it; failures are logged, not thrown. */
  private syncFiles(slot: Child, location: UserLocation): Promise<void> {
    slot.fileSync = slot.fileSync.then(async () => {
      if (slot.fenced) return;
      try {
        slot.filesHash = await saveFiles(
          location,
          slot.home,
          slot.filesHash,
          slot.uid,
          this.uploadSignal(slot),
        );
      } catch (cause) {
        this.log("file sync failed", { userId: slot.userId, error: String(cause) });
        throw cause;
      }
    });
    const result = slot.fileSync;
    slot.fileSync = slot.fileSync.catch(() => undefined);
    return result;
  }

  /** Stops the user's server; with `save`, saves their state first and then releases the lease. */
  stop(userId: string, options: { save: boolean } = { save: true }): Promise<void> {
    const slot = this.slots.get(userId);
    if (!slot) return Promise.resolve();
    if (!options.save) this.fence(slot);
    if (slot.stopped) return slot.stopped;
    if (slot.phase === "starting") return Promise.resolve();
    slot.phase = "stopping";
    slot.stopped = this.shutdown(slot);
    return slot.stopped;
  }

  /** Kills the server and Litestream at once; nothing more is written to the user's state. */
  private fence(slot: Child) {
    if (slot.fenced) return;
    slot.fenced = true;
    slot.abort.abort();
    this.log("fencing user server: the lease is lost or cannot be renewed", {
      userId: slot.userId,
    });
    slot.litestream?.kill("SIGKILL");
    if (slot.process) signalGroup(slot.process, "SIGKILL");
    if (slot.phase === "live") void this.stop(slot.userId, { save: false });
  }

  private async shutdown(slot: Child): Promise<void> {
    const { userId } = slot;
    await terminate(slot.process, STOP_GRACE_MS, true);
    const location = slot.location;
    let saved = !slot.fenced && !location;
    if (location) {
      for (let attempt = 1; !saved && !slot.fenced; attempt++) {
        try {
          await this.saveFinal(slot, location);
          saved = true;
        } catch (cause) {
          this.log("saving the user's state failed", { userId, attempt, error: String(cause) });
          if (attempt >= SAVE_ATTEMPTS && this.closing) break;
          await sleep(attempt >= SAVE_ATTEMPTS ? SAVE_RETRY_MS : 2_000 * attempt);
        }
      }
    }
    slot.litestream?.kill("SIGKILL");
    if (!saved && !slot.fenced) {
      // Keep the lease, the files and their uid: if this container restarts in this pod,
      // recover() saves them; otherwise the lease expires and the next pod starts from the last
      // replicated state.
      this.log("user state not saved; keeping the directory", { userId });
      if (this.slots.get(userId) === slot) this.slots.delete(userId);
      return;
    }
    if (saved) {
      await Db.releaseLease(this.leaseDb, { userId, owner: this.config.podName }).catch((cause) =>
        this.log("lease release failed", { userId, error: String(cause) }),
      );
    }
    await this.releaseSlot(slot);
    this.log("user server stopped", { userId, saved });
  }

  /** The last database frames and files, written only while the lease is still ours. */
  private async saveFinal(slot: Child, location: UserLocation) {
    if (!(await this.holds(slot))) throw this.lostLease(slot);
    // Let Litestream take the last WAL frames the server wrote before it closed, then stop it; if
    // it is not running cleanly, replicate once more from the file.
    const litestream = slot.litestream;
    if (isRunning(litestream)) await sleep(2_000);
    const code = await new Promise<number | null>((resolve) => {
      if (!litestream || !isRunning(litestream)) return resolve(-1);
      litestream.once("exit", (exitCode) => resolve(exitCode));
      litestream.kill("SIGTERM");
      setTimeout(() => litestream.kill("SIGKILL"), 30_000).unref();
    });
    slot.litestream = undefined;
    if (slot.fenced) throw this.lostLease(slot);
    if (code !== 0) {
      await pushDatabase(location, slot.home, this.config.litestreamBin, {
        uid: slot.uid,
        signal: this.uploadSignal(slot),
      });
    }
    if (!(await this.holds(slot))) throw this.lostLease(slot);
    await slot.fileSync;
    if (slot.fenced) throw this.lostLease(slot);
    slot.filesHash = await saveFiles(
      location,
      slot.home,
      slot.filesHash,
      slot.uid,
      this.uploadSignal(slot),
    );
  }

  private lostLease(slot: Child) {
    slot.fenced = true;
    return new Error("the lease is no longer ours; not saving");
  }

  /**
   * Refuses new starts, then stops every server in parallel, each saving its state, within
   * `deadlineMs` (below the pod's grace period); servers still saving then are fenced.
   */
  async stopAll(deadlineMs = SHUTDOWN_SAVE_MS): Promise<void> {
    this.closing = true;
    const deadline = sleep(deadlineMs).then(() => "late" as const);
    const all = (async () => {
      await Promise.allSettled([...this.slots.values()].map((slot) => slot.started));
      await Promise.allSettled([...this.slots.keys()].map((userId) => this.stop(userId)));
      await Promise.allSettled([...this.slots.values()].map((slot) => slot.stopped));
    })();
    if ((await Promise.race([all, deadline])) === "late") {
      this.log("shutdown deadline: fencing servers still saving");
      for (const slot of this.slots.values()) this.fence(slot);
      await Promise.race([all, sleep(10_000)]);
    }
    // Leases are renewed until every save above has finished.
    for (const timer of this.timers) clearInterval(timer);
  }

  private reapIdle() {
    const now = Date.now();
    for (const slot of this.slots.values()) {
      if (
        slot.phase === "live" &&
        slot.sockets === 0 &&
        slot.requests === 0 &&
        now - slot.lastActive >= this.config.idleMs
      ) {
        this.log("stopping idle user server", { userId: slot.userId });
        void this.stop(slot.userId);
      }
    }
  }

  /** Renews every lease this pod holds, starting and stopping servers' too. */
  private async renewLeases() {
    await Promise.all(
      [...this.slots.values()].map(async (slot) => {
        if (!slot.leased || slot.fenced) return;
        const held = await this.holds(slot).catch(() => undefined);
        if (held === false) this.fence(slot);
      }),
    );
  }

  /** Fences every server whose lease has not been renewed for too long. */
  private fenceStale() {
    const now = Date.now();
    for (const slot of this.slots.values()) {
      if (slot.leased && !slot.fenced && now - slot.lastRenewOk > this.fenceAfterMs) {
        this.fence(slot);
      }
    }
  }
}

/** Kills every process of `uid` (a server's descendants may have left its process group). */
async function killUid(uid: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const killer = NodeChildProcess.spawn(
      process.execPath,
      ["-e", "try { process.kill(-1, 'SIGKILL') } catch {}"],
      { uid, gid: uid, stdio: "ignore", env: {} },
    );
    killer.once("error", () => resolve());
    killer.once("exit", () => resolve());
  });
}
