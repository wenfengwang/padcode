import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { ChildStartError, Children, type ChildrenOptions } from "../src/children.ts";
import type { RouterConfig } from "../src/config.ts";
import { encrypt } from "../src/crypto.ts";
import { type Db, migrate, storeProject, upsertUser } from "../src/db.ts";
import { pgliteDb } from "./fakes.ts";

const FAKE_T3 = NodePath.join(import.meta.dirname, "fixtures", "fake-t3.mjs");

describe("Children", () => {
  let pglite: PGlite;
  let db: Db;
  let config: RouterConfig;
  let dataDir: string;
  /** Makes lease renewals throw, as when Postgres is unreachable. */
  let failRenewals = false;
  const running: Children[] = [];

  beforeAll(async () => {
    pglite = new PGlite();
    const real = pgliteDb(pglite as never);
    db = {
      ...real,
      query: (text, params) =>
        failRenewals && text.includes("SET lease_expires_at")
          ? Promise.reject(new Error("postgres is down"))
          : real.query(text, params),
    };
    await migrate(db);
    dataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "padcode-children-"));
    config = {
      publicUrl: new URL("http://127.0.0.1:1"),
      host: "127.0.0.1",
      port: 1,
      clerk: { issuer: "http://unused", clientId: "c", clientSecret: "s" },
      cloudApiUrl: "http://unused",
      paddockBaseUrl: "https://paddock.invalid/v1",
      consoleUrl: new URL("https://console.paddock.invalid"),
      databaseUrl: "postgres://unused",
      keySecret: NodeCrypto.randomBytes(32),
      sessionSecret: NodeCrypto.randomBytes(32),
      stateBucket: undefined,
      statePrefix: "",
      idleMs: 3_600_000,
      maxUsers: 4,
      childHeapMb: 768,
      podName: "pod-a",
      dataDir,
      t3Bin: FAKE_T3,
      litestreamBin: "litestream",
    };
    for (const userId of ["user_a", "user_b", "user_c", "user_slow", "user_d"]) {
      await upsertUser(db, { userId, email: null, statePrefix: `users/${userId}` });
      await storeProject(db, {
        userId,
        projectId: `prj_${userId}`,
        keyCiphertext: encrypt(config.keySecret, `pdk_sk_${userId}`, userId),
      });
    }
  });

  afterAll(async () => {
    failRenewals = false;
    await Promise.all(running.map((children) => children.stopAll()));
    await pglite.close();
    NodeFS.rmSync(dataDir, { recursive: true, force: true });
  });

  const make = async (options: ChildrenOptions) => {
    const children = new Children(config, db, () => undefined, { uidPool: undefined, ...options });
    running.push(children);
    children.start();
    return children;
  };
  const leaseOwner = async (userId: string) =>
    (
      await db.query<{ lease_owner: string | null }>(
        "SELECT lease_owner FROM padcode_users WHERE user_id = $1",
        [userId],
      )
    ).rows[0]?.lease_owner;
  const alive = (pid: number | undefined) => {
    try {
      process.kill(pid ?? -1, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("never runs a server as the router's user when the uid pool is empty", async () => {
    const children = await make({ uidPool: [] });
    const error = await children.get("user_a").catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ChildStartError);
    expect((error as ChildStartError).reason).toBe("capacity");
    expect(await leaseOwner("user_a")).toBeNull();
  });

  it("starts one server for concurrent first requests", async () => {
    const children = await make({});
    const started = await Promise.all([1, 2, 3].map(() => children.get("user_b")));
    expect(new Set(started.map((child) => child.process?.pid)).size).toBe(1);
    await children.stop("user_b");
    expect(await leaseOwner("user_b")).toBeNull();
  });

  it("stops without saving when another pod takes the lease", async () => {
    const children = await make({ leaseTtlMs: 3_000, renewMs: 100, fenceAfterMs: 2_500 });
    const child = await children.get("user_c");
    await db.query("UPDATE padcode_users SET lease_owner = 'pod-b' WHERE user_id = 'user_c'");
    await expect.poll(() => alive(child.process?.pid), { timeout: 10_000 }).toBe(false);
    await expect.poll(() => NodeFS.existsSync(child.home), { timeout: 10_000 }).toBe(false);
    expect(child.fenced).toBe(true);
    // Not ours to release.
    expect(await leaseOwner("user_c")).toBe("pod-b");
    await db.query("UPDATE padcode_users SET lease_owner = NULL WHERE user_id = 'user_c'");
  });

  it("stops without saving when the lease cannot be renewed in time", async () => {
    const children = await make({ leaseTtlMs: 2_000, renewMs: 100, fenceAfterMs: 600 });
    const child = await children.get("user_d");
    failRenewals = true;
    await expect.poll(() => alive(child.process?.pid), { timeout: 10_000 }).toBe(false);
    failRenewals = false;
    expect(child.fenced).toBe(true);
  });

  it("keeps the lease through a start slower than the lease's lifetime", async () => {
    process.env.T3CODE_FAKE_DELAY_MS = "2500";
    try {
      const children = await make({ leaseTtlMs: 1_000, renewMs: 150, fenceAfterMs: 800 });
      const child = await children.get("user_slow");
      expect(child.phase).toBe("live");
      expect(await leaseOwner("user_slow")).toBe("pod-a");
      await children.stop("user_slow");
    } finally {
      delete process.env.T3CODE_FAKE_DELAY_MS;
    }
  });
});
