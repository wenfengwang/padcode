import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { Children } from "../src/children.ts";
import type { RouterConfig } from "../src/config.ts";
import { decrypt } from "../src/crypto.ts";
import { type Db, acquireLease, migrate } from "../src/db.ts";
import { createRouterServer } from "../src/server.ts";
import { fakeClerk, fakeCloudApi, pgliteDb } from "./fakes.ts";

const CLIENT_ID = "client-test";
const CLIENT_SECRET = "client-secret-test";
const FAKE_T3 = NodePath.join(import.meta.dirname, "fixtures", "fake-t3.mjs");

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = NodeNet.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as NodeNet.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

describe("padcode router", () => {
  let pglite: PGlite;
  let db: Db;
  let clerk: Awaited<ReturnType<typeof fakeClerk>>;
  let cloud: Awaited<ReturnType<typeof fakeCloudApi>>;
  let children: Children;
  let server: NodeHttp.Server;
  let base: string;
  let config: RouterConfig;
  let dataDir: string;
  const logs: string[] = [];

  beforeAll(async () => {
    pglite = new PGlite();
    db = pgliteDb(pglite as never);
    await migrate(db);
    clerk = await fakeClerk({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    cloud = await fakeCloudApi(
      new Set(["user_alice", "user_bob", "user_ios", "user_carol", "user_slow", "user_unbound"]),
    );
    dataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "padcode-router-"));
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    config = {
      publicUrl: new URL(base),
      host: "127.0.0.1",
      port,
      clerk: { issuer: clerk.url, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
      cloudApiUrl: cloud.url,
      paddockBaseUrl: "https://paddock.invalid/v1",
      consoleUrl: new URL("https://console.paddock.invalid"),
      databaseUrl: "postgres://unused",
      keySecret: NodeCrypto.randomBytes(32),
      sessionSecret: NodeCrypto.randomBytes(32),
      stateBucket: undefined,
      statePrefix: "",
      idleMs: 1_000,
      maxUsers: 10,
      childHeapMb: 768,
      podName: "pod-a",
      dataDir,
      t3Bin: FAKE_T3,
      litestreamBin: "litestream",
    };
    const log = (message: string, fields?: Record<string, unknown>) =>
      logs.push(`${message} ${JSON.stringify(fields ?? {})}`);
    children = new Children(config, db, log, { uidPool: undefined });
    await children.recover();
    children.start();
    server = createRouterServer({ config, db, children, log });
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  });

  afterAll(async () => {
    await children?.stopAll();
    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve));
    await clerk?.close();
    await cloud?.close();
    await pglite?.close();
    NodeFS.rmSync(dataDir, { recursive: true, force: true });
  });

  const get = (path: string, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { headers, redirect: "manual" });

  /** Runs the web sign-in for `userId` and returns the session cookie header to send. */
  async function signIn(userId: string): Promise<{ cookie: string; response: Response }> {
    const started = await get("/auth/paddock/start");
    expect(started.status).toBe(302);
    const loginCookie = started.headers.getSetCookie()[0]!.split(";")[0]!;
    const callback = new URL(clerk.approve(started.headers.get("location")!, userId));
    const response = await get(`${callback.pathname}${callback.search}`, { cookie: loginCookie });
    const session = response.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0]!)
      .find((cookie) => cookie.startsWith("padcode_session="));
    return { cookie: session ?? "", response };
  }

  it("answers health checks", async () => {
    const response = await get("/healthz");
    expect(response.status).toBe(200);
  });

  it("shows the sign-in page to signed-out browsers and 401 to API calls", async () => {
    const page = await get("/", { accept: "text/html" });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('href="/auth/paddock/start"');
    expect((await get("/api/auth/session")).status).toBe(401);
  });

  it("refuses a callback without the login state it started", async () => {
    const started = await get("/auth/paddock/start");
    const callback = new URL(clerk.approve(started.headers.get("location")!, "user_alice"));
    const response = await get(`${callback.pathname}${callback.search}`);
    expect(response.status).toBe(400);
  });

  it("shows the not-open page to accounts cloud-api does not allow", async () => {
    const { response, cookie } = await signIn("user_mallory");
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("not open to you yet");
    expect(response.headers.get("location")).toBeNull();
    expect(cookie).toBe("");
  });

  it("gives each user their own T3 server, key and directory", async () => {
    const alice = await signIn("user_alice");
    expect(alice.response.status).toBe(302);
    expect(alice.response.headers.get("location")).toBe("/");
    const bob = await signIn("user_bob");

    const aliceView = (await (
      await get("/whoami", {
        cookie: alice.cookie,
        "x-forwarded-host": "evil.example",
        "x-padcode-anything": "1",
      })
    ).json()) as Record<string, string>;
    // Host and X-Forwarded-Host are the public origin's, whatever the client sent.
    expect(aliceView.host).toBe(new URL(base).host);
    expect(aliceView.forwardedHost).toBe(new URL(base).host);
    const bobView = (await (await get("/whoami", { cookie: bob.cookie })).json()) as Record<
      string,
      string
    >;
    expect(aliceView.apiKey).toBe("pdk_sk_user_alice_1");
    expect(aliceView.projectId).toBe("prj_user_alice");
    expect(aliceView.project).toBe("prj_user_alice");
    expect(aliceView.home).toBe(NodePath.join(dataDir, "users", "user_alice"));
    expect(aliceView.environmentLabel).toBe(new URL(base).host);
    // The router's own secrets and the browser's cookies never reach a T3 server.
    expect(aliceView.databaseUrl).toBeNull();
    expect(aliceView.cookie).toBeNull();
    expect(aliceView.padcodeHeader).toBeNull();
    expect(bobView.apiKey).toBe("pdk_sk_user_bob_2");
    expect(bobView.pid).not.toBe(aliceView.pid);
    expect(bobView.home).not.toBe(aliceView.home);

    // Stored encrypted, bound to the user.
    const { rows } = await db.query<{ key_ciphertext: Uint8Array }>(
      "SELECT key_ciphertext FROM padcode_users WHERE user_id = 'user_alice'",
    );
    expect(Buffer.from(rows[0]!.key_ciphertext).toString()).not.toContain("pdk_sk");
    expect(decrypt(config.keySecret, rows[0]!.key_ciphertext, "user_alice")).toBe(
      "pdk_sk_user_alice_1",
    );
    expect(() => decrypt(config.keySecret, rows[0]!.key_ciphertext, "user_bob")).toThrow();

    // A second sign-in keeps the key: cloud-api is asked for the project only.
    await signIn("user_alice");
    expect(cloud.issued.filter((entry) => entry.userId === "user_alice")).toHaveLength(1);

    // Child responses cannot set cookies on the router's origin.
    expect((await get("/whoami", { cookie: alice.cookie })).headers.getSetCookie()).toEqual([]);
  });

  it("keeps pairing out of the flow", async () => {
    const { cookie } = await signIn("user_alice");
    const pair = await get("/pair", { cookie, accept: "text/html" });
    expect(pair.status).toBe(302);
    for (const path of ["/api/auth/pairing-token", "/api/auth/browser-session", "/oauth/token"]) {
      const response = await fetch(`${base}${path}`, { method: "POST", headers: { cookie } });
      expect(response.status).toBe(403);
    }
  });

  it("proxies WebSockets by cookie and by a ticket minted through the router", async () => {
    const { cookie } = await signIn("user_alice");

    // Cookie: a raw upgrade, as a browser sends it.
    const upgraded = await new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
      const request = NodeHttp.request(`${base}/ws`, {
        headers: {
          cookie,
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": NodeCrypto.randomBytes(16).toString("base64"),
        },
      });
      request.on("upgrade", (response, socket) => {
        socket.destroy();
        resolve(response);
      });
      request.on("response", (response) => reject(new Error(`no upgrade: ${response.statusCode}`)));
      request.on("error", reject);
      request.end();
    });
    expect(upgraded.statusCode).toBe(101);

    // Ticket only, as the mobile app connects.
    const ticketResponse = await fetch(`${base}/api/auth/websocket-ticket/rpc`, {
      method: "POST",
      headers: { cookie },
    });
    const { ticket } = (await ticketResponse.json()) as { ticket: string };
    const socket = new WebSocket(`${base.replace("http", "ws")}/ws?wsTicket=${ticket}`);
    const reply = await new Promise<string>((resolve, reject) => {
      socket.addEventListener("open", () => socket.send("hello"));
      socket.addEventListener("message", (event) => resolve(String(event.data)));
      socket.addEventListener("error", () => reject(new Error("socket error")));
    });
    expect(reply).toMatch(/^echo:hello:\d+$/);
    socket.close();

    const anonymous = new WebSocket(`${base.replace("http", "ws")}/ws?wsTicket=unknown`);
    await new Promise<void>((resolve) => anonymous.addEventListener("error", () => resolve()));

    // Another site's page cannot open a socket or post with the user's cookie.
    const crossSite = await new Promise<number>((resolve, reject) => {
      const request = NodeHttp.request(`${base}/ws`, {
        headers: {
          cookie,
          origin: "https://evil.example",
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": NodeCrypto.randomBytes(16).toString("base64"),
        },
      });
      request.on("upgrade", () => reject(new Error("upgraded")));
      request.on("response", (response) => resolve(response.statusCode ?? 0));
      request.on("error", reject);
      request.end();
    });
    expect(crossSite).toBe(403);

    // Only the T3 server's socket routes upgrade.
    const elsewhere = await new Promise<number>((resolve, reject) => {
      const request = NodeHttp.request(`${base}/whoami`, {
        headers: {
          cookie,
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": NodeCrypto.randomBytes(16).toString("base64"),
        },
      });
      request.on("upgrade", () => reject(new Error("upgraded")));
      request.on("response", (response) => resolve(response.statusCode ?? 0));
      request.on("error", reject);
      request.end();
    });
    expect(elsewhere).toBe(404);
    const crossSitePost = await fetch(`${base}/api/auth/websocket-ticket`, {
      method: "POST",
      headers: { cookie, origin: "https://evil.example" },
    });
    expect(crossSitePost.status).toBe(403);
  });

  it("serves the Apple app site association to anyone, as JSON and without a redirect", async () => {
    const notReady = createRouterServer({
      config,
      db,
      children,
      log: () => {},
      ready: () => false,
    });
    const port = await freePort();
    await new Promise<void>((resolve) => notReady.listen(port, "127.0.0.1", resolve));
    try {
      for (const origin of [base, `http://127.0.0.1:${port}`]) {
        const response = await fetch(`${origin}/.well-known/apple-app-site-association`, {
          redirect: "manual",
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("application/json");
        expect(response.headers.get("location")).toBeNull();
        expect(await response.json()).toEqual({
          webcredentials: {
            apps: [
              "2YGR4M5Z3N.dev.paddockai.padcode",
              "2YGR4M5Z3N.dev.paddockai.padcode.preview",
              "2YGR4M5Z3N.dev.paddockai.padcode.dev",
            ],
          },
        });
      }
      const head = await fetch(`${base}/.well-known/apple-app-site-association`, {
        method: "HEAD",
      });
      expect(head.status).toBe(200);
    } finally {
      notReady.closeAllConnections();
      await new Promise((resolve) => notReady.close(resolve));
    }
  });

  it("returns an app sign-in only to this host's https app callback", async () => {
    const challenge = NodeCrypto.randomBytes(32).toString("base64url");
    expect((await get("/auth/paddock/start?client=ios")).status).toBe(400);
    expect((await get("/auth/paddock/start?client=ios&app_challenge=short")).status).toBe(400);

    const started = await get(
      `/auth/paddock/start?client=ios&app_challenge=${challenge}&app_scheme=evil`,
    );
    expect(started.status).toBe(302);
    const callback = new URL(clerk.approve(started.headers.get("location")!, "user_ios"));
    const response = await get(`${callback.pathname}${callback.search}`, {
      cookie: started.headers.getSetCookie()[0]!.split(";")[0]!,
    });
    const location = new URL(response.headers.get("location")!);
    expect(location.origin).toBe(base);
    expect(location.pathname).toBe("/auth/app/callback");
    expect([...location.searchParams.keys()]).toEqual(["code"]);

    const landing = await get(`${location.pathname}${location.search}`, { accept: "text/html" });
    expect(landing.status).toBe(200);
    expect(await landing.text()).toContain("Return to Padcode");
    expect(landing.headers.getSetCookie()).toEqual([]);
  });

  it("signs the iOS app in with a one-time code bound to its challenge", async () => {
    const verifier = NodeCrypto.randomBytes(32).toString("base64url");
    const challenge = NodeCrypto.createHash("sha256").update(verifier).digest("base64url");
    const started = await get(`/auth/paddock/start?client=ios&app_challenge=${challenge}`);
    const loginCookie = started.headers.getSetCookie()[0]!.split(";")[0]!;
    const callback = new URL(clerk.approve(started.headers.get("location")!, "user_ios"));
    const response = await get(`${callback.pathname}${callback.search}`, { cookie: loginCookie });
    const location = new URL(response.headers.get("location")!);
    expect(location.pathname).toBe("/auth/app/callback");
    const code = location.searchParams.get("code")!;

    const exchange = (body: unknown) =>
      fetch(`${base}/api/auth/app-token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const wrong = await exchange({ code, code_verifier: "not-the-verifier" });
    expect(wrong.status).toBe(400);
    // The failed attempt spent the code; sign in again for a fresh one.
    const again = await get(`/auth/paddock/start?client=ios&app_challenge=${challenge}`);
    const againCallback = new URL(clerk.approve(again.headers.get("location")!, "user_ios"));
    const againResponse = await get(`${againCallback.pathname}${againCallback.search}`, {
      cookie: again.headers.getSetCookie()[0]!.split(";")[0]!,
    });
    const freshCode = new URL(againResponse.headers.get("location")!).searchParams.get("code")!;
    const issued = await exchange({ code: freshCode, code_verifier: verifier });
    expect(issued.status).toBe(200);
    const { access_token } = (await issued.json()) as { access_token: string };
    expect((await exchange({ code: freshCode, code_verifier: verifier })).status).toBe(400);

    const whoami = await get("/whoami", { authorization: `Bearer ${access_token}` });
    expect(((await whoami.json()) as { apiKey: string }).apiKey).toBe("pdk_sk_user_ios_3");

    const loggedOut = await fetch(`${base}/auth/logout`, {
      method: "POST",
      headers: { authorization: `Bearer ${access_token}` },
    });
    expect(loggedOut.status).toBe(204);
    expect((await get("/whoami", { authorization: `Bearer ${access_token}` })).status).toBe(401);
  });

  it("ends a web session on sign-out, refusing cross-origin posts", async () => {
    const { cookie } = await signIn("user_bob");
    const crossSite = await fetch(`${base}/auth/logout`, {
      method: "POST",
      headers: { cookie, origin: "https://evil.example" },
      redirect: "manual",
    });
    expect(crossSite.status).toBe(403);
    const signedOut = await fetch(`${base}/auth/logout`, {
      method: "POST",
      headers: { cookie, origin: base },
      redirect: "manual",
    });
    expect(signedOut.status).toBe(303);
    expect((await get("/whoami", { cookie })).status).toBe(401);
  });

  it("answers 503 while another pod holds the user's lease", async () => {
    const { cookie } = await signIn("user_bob");
    // Bob's server (if any) has to be reaped first, so the next request has to start one.
    await expect
      .poll(
        async () =>
          (
            await db.query<{ lease_owner: string | null }>(
              "SELECT lease_owner FROM padcode_users WHERE user_id = 'user_bob'",
            )
          ).rows[0]?.lease_owner,
        { timeout: 10_000 },
      )
      .toBeNull();
    expect(await acquireLease(db, { userId: "user_bob", owner: "pod-b", ttlMs: 60_000 })).toBe(
      true,
    );
    const response = await get("/whoami", { cookie });
    expect(response.status).toBe(503);
    await db.query("UPDATE padcode_users SET lease_owner = NULL WHERE user_id = 'user_bob'");
    expect((await get("/whoami", { cookie })).status).toBe(200);
  });

  it("stops an idle user's server, releases the lease and deletes the directory", async () => {
    const { cookie } = await signIn("user_alice");
    const view = (await (await get("/whoami", { cookie })).json()) as { home: string; pid: number };
    expect(NodeFS.existsSync(view.home)).toBe(true);
    await expect.poll(() => NodeFS.existsSync(view.home), { timeout: 10_000 }).toBe(false);
    const { rows } = await db.query<{ lease_owner: string | null }>(
      "SELECT lease_owner FROM padcode_users WHERE user_id = 'user_alice'",
    );
    expect(rows[0]?.lease_owner).toBeNull();
    expect(() => process.kill(view.pid, 0)).toThrow();
    // The next request starts a new one.
    const next = (await (await get("/whoami", { cookie })).json()) as { pid: number };
    expect(next.pid).not.toBe(view.pid);
  });

  it("refuses id tokens with a bad signature, audience or expiry", async () => {
    for (const tamper of ["signature", "audience", "expired"] as const) {
      clerk.faults.tamper = tamper;
      const { response, cookie } = await signIn("user_carol");
      expect(response.status).toBe(502);
      expect(cookie).toBe("");
    }
    clerk.faults.tamper = undefined;
    const { rows } = await db.query("SELECT 1 FROM padcode_users WHERE user_id = 'user_carol'");
    expect(rows).toHaveLength(0);
  });

  it("issues one key when a new user's first sign-ins race", async () => {
    const before = cloud.issued.length;
    const results = await Promise.all([signIn("user_carol"), signIn("user_carol")]);
    expect(results.map((result) => result.response.status)).toEqual([302, 302]);
    expect(cloud.issued.length - before).toBe(1);
    const view = (await (await get("/whoami", { cookie: results[1].cookie })).json()) as {
      apiKey: string;
    };
    expect(view.apiKey).toBe(cloud.issued.at(-1)?.key);
  });

  it("starts one server for concurrent first requests, and none leaks a disconnected client", async () => {
    const { cookie } = await signIn("user_slow");
    // A client that gives up while the server is starting.
    const aborted = new AbortController();
    const gaveUp = fetch(`${base}/whoami`, { headers: { cookie }, signal: aborted.signal }).catch(
      () => "aborted",
    );
    setTimeout(() => aborted.abort(), 200);
    const views = await Promise.all(
      [1, 2].map(async () => (await (await get("/whoami", { cookie })).json()) as { pid: number }),
    );
    expect(await gaveUp).toBe("aborted");
    expect(views[0]?.pid).toBe(views[1]?.pid);
    // Every request is accounted for, so the server can still be reaped.
    await expect
      .poll(() => NodeFS.existsSync(NodePath.join(dataDir, "users", "user_slow")), {
        timeout: 15_000,
      })
      .toBe(false);
  });

  it("refuses paths that are not normalized", async () => {
    const { cookie } = await signIn("user_alice");
    const blocked = await fetch(`${base}/api/auth/pairing%2Dtoken`, {
      method: "POST",
      headers: { cookie },
    });
    expect(blocked.status).toBe(403);
    for (const path of [
      "//whoami",
      "/api/../whoami",
      "/./whoami",
      "/api/%2e%2e/whoami",
      "/a%2F%2Fb",
    ]) {
      const status = await new Promise<number>((resolve) => {
        NodeHttp.get(`${base}${path}`, { headers: { cookie }, path }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
      });
      expect(status).toBe(400);
    }
  });

  it("uses a WebSocket ticket once, and signing out closes the session's sockets", async () => {
    const { cookie } = await signIn("user_alice");
    const mint = async () =>
      (
        (await (
          await fetch(`${base}/api/auth/websocket-ticket/rpc`, {
            method: "POST",
            headers: { cookie },
          })
        ).json()) as { ticket: string }
      ).ticket;
    const open = (ticket: string) =>
      new Promise<WebSocket | null>((resolve) => {
        const socket = new WebSocket(`${base.replace("http", "ws")}/ws?wsTicket=${ticket}`);
        socket.addEventListener("open", () => resolve(socket));
        socket.addEventListener("error", () => resolve(null));
      });
    const ticket = await mint();
    const first = await open(ticket);
    expect(first).not.toBeNull();
    expect(await open(ticket)).toBeNull();
    const closed = new Promise<void>((resolve) =>
      first?.addEventListener("close", () => resolve()),
    );
    const second = await open(await mint());
    expect(second).not.toBeNull();
    await fetch(`${base}/auth/logout`, { method: "POST", headers: { cookie, origin: base } });
    await closed;
    second?.close();
  });

  const bindingRequired = (bindUrl: unknown) => ({
    status: 409,
    error: {
      code: "conflict",
      message: "bind padcode to a project first",
      details: { reason: "binding_required", bindUrl },
    },
  });

  it("sends a user without a binding to the console's bind page, and signs them in once bound", async () => {
    const bindUrl = "https://console.paddock.invalid/apps/padcode/bind";
    cloud.refusals.set("user_unbound", bindingRequired(bindUrl));
    const refused = await signIn("user_unbound");
    expect(refused.response.status).toBe(302);
    expect(refused.response.headers.get("location")).toBe(bindUrl);
    expect(refused.cookie).toBe("");

    const challenge = NodeCrypto.randomBytes(32).toString("base64url");
    const started = await get(`/auth/paddock/start?client=ios&app_challenge=${challenge}`);
    const callback = new URL(clerk.approve(started.headers.get("location")!, "user_unbound"));
    const ios = await get(`${callback.pathname}${callback.search}`, {
      cookie: started.headers.getSetCookie()[0]!.split(";")[0]!,
    });
    expect(ios.status).toBe(302);
    expect(ios.headers.get("location")).toBe(bindUrl);

    cloud.refusals.delete("user_unbound");
    const bound = await signIn("user_unbound");
    expect(bound.response.status).toBe(302);
    expect(bound.response.headers.get("location")).toBe("/");
    expect(bound.cookie).not.toBe("");
  });

  it("explains binding instead of redirecting when the bind URL is not on the console", async () => {
    for (const bindUrl of [
      "https://evil.example/apps/padcode/bind",
      "https://console.paddock.invalid.evil.example/apps/padcode/bind",
      "http://console.paddock.invalid/apps/padcode/bind",
      "https://user:pass@console.paddock.invalid/apps/padcode/bind",
      "//evil.example/apps/padcode/bind",
      "/apps/padcode/bind",
      "javascript:alert(1)",
      undefined,
      42,
    ]) {
      cloud.refusals.set("user_foreign", bindingRequired(bindUrl));
      const { response, cookie } = await signIn("user_foreign");
      expect(response.status).toBe(409);
      expect(response.headers.get("location")).toBeNull();
      expect(await response.text()).toContain("Pick a project for Padcode");
      expect(cookie).toBe("");
    }
    expect(logs.some((line) => line.startsWith("bind URL is not on the console"))).toBe(true);
    cloud.refusals.delete("user_foreign");
  });

  it("answers other refusals with a 502", async () => {
    for (const refusal of [
      {
        status: 409,
        error: {
          code: "conflict",
          message: "lapsed",
          details: {
            reason: "binding_lapsed",
            bindUrl: "https://console.paddock.invalid/apps/padcode/bind",
          },
        },
      },
      { status: 503, error: { code: "unavailable", message: "down" } },
      { status: 403, error: { code: "forbidden", message: "no" } },
    ]) {
      cloud.refusals.set("user_other", refusal);
      const { response, cookie } = await signIn("user_other");
      expect(response.status).toBe(502);
      expect(response.headers.get("location")).toBeNull();
      expect(await response.text()).toContain("Paddock could not set up your workspace.");
      expect(cookie).toBe("");
    }
    cloud.refusals.delete("user_other");
  });
});
