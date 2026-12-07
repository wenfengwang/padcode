/**
 * The router's HTTP surface. It serves Login with Paddock itself (/auth/*, /api/auth/app-token,
 * /.well-known/apple-app-site-association, /healthz) and proxies every other request and WebSocket
 * of a signed-in user to that user's T3 server. Proxied requests lose the client's cookies and Authorization and carry the child's owner
 * secret instead, so the T3 server sees the router as its only, fully trusted client.
 */
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";

import { ChildStartError, type Child, type Children } from "./children.ts";
import type { RouterConfig } from "./config.ts";
import {
  deriveKey,
  encrypt,
  openJson,
  pkceChallenge,
  randomToken,
  sealJson,
  sha256,
  timingSafeEqualStrings,
} from "./crypto.ts";
import * as Db from "./db.ts";
import { OAuthError, authorizeUrl, connectApp, exchangeCode } from "./oauth.ts";
import {
  appCallbackPage,
  bindingRequiredPage,
  errorPage,
  loginPage,
  notAllowedPage,
  unavailablePage,
} from "./pages.ts";

// Sessions are not re-checked against Paddock: a user taken off the allowlist keeps access until
// the session ends (at most a week) or their next sign-in, which cloud-api refuses.
const SESSION_TTL_MS = 7 * 24 * 3_600_000;
const LOGIN_TTL_MS = 10 * 60_000;
const APP_CODE_TTL_MS = 60_000;
const SESSION_CACHE_MS = 10_000;
const TICKET_TTL_MS = 5 * 60_000;

/**
 * The iOS builds (apps/mobile/app.config.ts) whose `webcredentials` associated domain is this host:
 * only they receive the app sign-in's https callback.
 */
const APPLE_APP_SITE_ASSOCIATION = JSON.stringify({
  webcredentials: {
    apps: [
      "2YGR4M5Z3N.dev.paddockai.padcode",
      "2YGR4M5Z3N.dev.paddockai.padcode.preview",
      "2YGR4M5Z3N.dev.paddockai.padcode.dev",
    ],
  },
});
const APP_CALLBACK_PATH = "/auth/app/callback";

/** T3 routes that pair or mint credentials; sign-in goes through Paddock instead. */
const BLOCKED_PATHS = new Set([
  "/api/auth/browser-session",
  "/api/auth/pairing-token",
  "/oauth/token",
]);
/** The T3 server's WebSocket routes: the RPC socket and voice input. Nothing else upgrades. */
const SOCKET_PATHS = new Set(["/ws", "/ws/voice"]);
const TICKET_PATH = /^\/api\/auth\/websocket-ticket(?:\/[A-Za-z0-9_-]+)?$/;

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const STRIPPED = new Set(["cookie", "authorization", "dpop", "host", "forwarded"]);

type Log = (message: string, fields?: Record<string, unknown>) => void;

type LoginState = { readonly state: string; readonly verifier: string } & (
  | { readonly client: "web" }
  | { readonly client: "ios"; readonly appChallenge: string }
);

function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of header?.split(";") ?? []) {
    const index = part.indexOf("=");
    if (index > 0) cookies.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  return cookies;
}

function bearerToken(req: NodeHttp.IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  return header && /^Bearer /i.test(header) ? header.slice(7).trim() || undefined : undefined;
}

const wantsHtml = (req: NodeHttp.IncomingMessage) =>
  req.method === "GET" && (req.headers.accept ?? "").includes("text/html");

function send(
  res: NodeHttp.ServerResponse,
  status: number,
  body: string,
  headers: NodeHttp.OutgoingHttpHeaders = {},
) {
  res.writeHead(status, {
    "cache-control": "no-store",
    "content-type": body.startsWith("<!doctype") ? "text/html; charset=utf-8" : "application/json",
    ...headers,
  });
  res.end(body);
}

const jsonError = (code: string, message: string) => JSON.stringify({ error: { code, message } });

function readBody(req: NodeHttp.IncomingMessage, limit = 16_384): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function createRouterServer(deps: {
  config: RouterConfig;
  db: Db.Db;
  children: Children;
  log: Log;
  /** False until Postgres is reachable and the tables exist; everything answers 503 till then. */
  ready?: () => boolean;
}): NodeHttp.Server {
  const { config, db, children, log } = deps;
  const ready = deps.ready ?? (() => true);
  const secure = config.publicUrl.protocol === "https:";
  const sessionCookie = secure ? "__Host-padcode_session" : "padcode_session";
  const loginCookie = secure ? "__Secure-padcode_login" : "padcode_login";
  // Readable by the web app, which shows "Sign out" when it is set. Carries no credential.
  const signedInCookie = "padcode_signed_in";
  const cookieFlags = `HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
  const loginKey = deriveKey(config.sessionSecret, "padcode-login-state");
  const redirectUri = new URL("/auth/paddock/callback", config.publicUrl).toString();
  const appCallbackUrl = new URL(APP_CALLBACK_PATH, config.publicUrl);

  const sessionCache = new Map<string, { userId: string; until: number }>();
  const signIns = new Map<string, Promise<unknown>>();
  /** Runs `work` after any other sign-in of the same user has finished. */
  async function withUserLock<T>(userId: string, work: () => Promise<T>): Promise<T> {
    const before = signIns.get(userId) ?? Promise.resolve();
    const mine = before.catch(() => undefined).then(work);
    signIns.set(userId, mine);
    try {
      return await mine;
    } finally {
      if (signIns.get(userId) === mine) signIns.delete(userId);
    }
  }
  /** WebSocket tickets minted through the router: single use, and gone with their session. */
  const tickets = new Map<string, { userId: string; session: string; until: number }>();
  /** Open sockets by session, closed when that session signs out. */
  const socketsBySession = new Map<string, Set<NodeStream.Duplex>>();

  const pruneTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, value] of sessionCache) if (value.until < now) sessionCache.delete(key);
    for (const [key, value] of tickets) if (value.until < now) tickets.delete(key);
  }, 60_000);
  pruneTimer.unref();

  function sessionToken(req: NodeHttp.IncomingMessage) {
    const cookie = parseCookies(req.headers.cookie).get(sessionCookie);
    if (cookie) return { token: cookie, source: "cookie" as const };
    const bearer = bearerToken(req);
    return bearer ? { token: bearer, source: "bearer" as const } : undefined;
  }

  /** A browser's request from this app's own pages; clients that send no Origin pass. */
  const sameOrigin = (req: NodeHttp.IncomingMessage) =>
    req.headers.origin === undefined || req.headers.origin === config.publicUrl.origin;

  async function authenticate(
    req: NodeHttp.IncomingMessage,
  ): Promise<{ userId: string; session: string } | undefined> {
    const credential = sessionToken(req);
    if (!credential) return undefined;
    const hash = sha256(credential.token);
    const session = hash.toString("hex");
    const cached = sessionCache.get(session);
    if (cached && cached.until > Date.now()) return { userId: cached.userId, session };
    const userId = await Db.sessionUser(db, hash);
    if (!userId) return undefined;
    sessionCache.set(session, { userId, until: Date.now() + SESSION_CACHE_MS });
    return { userId, session };
  }

  function consoleLocation(raw: string | undefined): string | undefined {
    if (raw === undefined || !URL.canParse(raw)) return undefined;
    const url = new URL(raw);
    return (url.protocol === "https:" || url.protocol === "http:") &&
      url.origin === config.consoleUrl.origin &&
      url.username === "" &&
      url.password === ""
      ? url.toString()
      : undefined;
  }

  function start(res: NodeHttp.ServerResponse, url: URL) {
    const secrets = { state: randomToken(), verifier: randomToken(48) };
    let login: LoginState;
    if (url.searchParams.get("client") === "ios") {
      const appChallenge = url.searchParams.get("app_challenge");
      if (appChallenge === null || !/^[A-Za-z0-9_-]{43}$/.test(appChallenge)) {
        return send(res, 400, errorPage("The app sent an invalid sign-in request."));
      }
      login = { ...secrets, client: "ios", appChallenge };
    } else {
      login = { ...secrets, client: "web" };
    }
    const sealed = sealJson(loginKey, login, LOGIN_TTL_MS, "login");
    send(res, 302, "", {
      location: authorizeUrl(config, {
        state: login.state,
        codeChallenge: pkceChallenge(login.verifier),
        redirectUri,
      }),
      "set-cookie": `${loginCookie}=${sealed}; Path=/auth/paddock; Max-Age=${LOGIN_TTL_MS / 1000}; ${cookieFlags}`,
    });
  }

  async function callback(req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse, url: URL) {
    const clearLogin = `${loginCookie}=; Path=/auth/paddock; Max-Age=0; ${cookieFlags}`;
    const fail = (status: number, message: string) =>
      send(res, status, errorPage(message), { "set-cookie": clearLogin });
    const sealed = parseCookies(req.headers.cookie).get(loginCookie);
    const login = sealed ? openJson<LoginState>(loginKey, sealed, "login") : undefined;
    const state = url.searchParams.get("state");
    if (!login || !state || !timingSafeEqualStrings(state, login.state)) {
      return fail(400, "The sign-in expired or was started elsewhere. Please try again.");
    }
    if (url.searchParams.get("error")) {
      return fail(400, "Sign-in was cancelled.");
    }
    const code = url.searchParams.get("code");
    if (!code) return fail(400, "The sign-in response had no code.");

    let user;
    try {
      user = await exchangeCode(config, { code, codeVerifier: login.verifier, redirectUri });
    } catch (cause) {
      log("oauth exchange failed", {
        error: cause instanceof OAuthError ? cause.message : String(cause),
      });
      return fail(502, "Paddock did not confirm the sign-in.");
    }
    // One sign-in of a user at a time: two first sign-ins must not each issue a key (the second
    // revokes the first) and store the revoked one. In-process: the router runs as one replica.
    const outcome = await withUserLock(user.userId, async () => {
      const tx = db;
      const row = await Db.getUser(tx, user.userId);
      const hasKey = row?.key_ciphertext != null && row.project_id != null;
      let connected = await connectApp(config, {
        accessToken: user.accessToken,
        issueKey: !hasKey,
      });
      // A different project than the stored key's: that key is not for it, issue a new one.
      if (connected.ok && hasKey && connected.projectId !== row?.project_id) {
        connected = await connectApp(config, { accessToken: user.accessToken, issueKey: true });
      }
      if (!connected.ok) return connected;
      if (connected.userId !== user.userId)
        return { ok: false as const, status: 502, code: "user_mismatch" };
      if (!hasKey && !connected.key) return { ok: false as const, status: 502, code: "no_key" };
      // Only users cloud-api lets in get a row.
      await Db.upsertUser(tx, {
        userId: user.userId,
        email: user.email,
        statePrefix: `${config.statePrefix}users/${user.userId}`,
      });
      await Db.storeProject(tx, {
        userId: user.userId,
        projectId: connected.projectId,
        ...(connected.key
          ? {
              keyCiphertext: encrypt(config.keySecret, connected.key, user.userId),
              ...(connected.keyId ? { keyId: connected.keyId } : {}),
            }
          : {}),
      });
      return connected;
    });
    if (!outcome.ok) {
      log("sign-in refused", { userId: user.userId, status: outcome.status, code: outcome.code });
      if (outcome.status === 403 && outcome.code === "not_allowed") {
        return send(res, 403, notAllowedPage(), { "set-cookie": clearLogin });
      }
      if (outcome.status === 409 && outcome.code === "binding_required") {
        const location = consoleLocation(outcome.bindUrl);
        if (location) return send(res, 302, "", { location, "set-cookie": clearLogin });
        log("bind URL is not on the console", { userId: user.userId, bindUrl: outcome.bindUrl });
        return send(res, 409, bindingRequiredPage(), { "set-cookie": clearLogin });
      }
      return fail(502, "Paddock could not set up your workspace.");
    }

    if (login.client === "ios") {
      const appCode = randomToken();
      await Db.createAppCode(db, {
        codeHash: sha256(appCode),
        userId: user.userId,
        appChallenge: login.appChallenge,
        ttlMs: APP_CODE_TTL_MS,
      });
      void childFor(user.userId);
      const location = new URL(appCallbackUrl);
      location.searchParams.set("code", appCode);
      return send(res, 302, "", {
        location: location.toString(),
        "set-cookie": clearLogin,
      });
    }
    const token = randomToken();
    await Db.createSession(db, {
      tokenHash: sha256(token),
      userId: user.userId,
      kind: "web",
      ttlMs: SESSION_TTL_MS,
    });
    log("signed in", { userId: user.userId, client: login.client });
    send(res, 302, "", {
      location: "/",
      "set-cookie": [
        clearLogin,
        `${sessionCookie}=${token}; Path=/; Max-Age=${SESSION_TTL_MS / 1000}; ${cookieFlags}`,
        `${signedInCookie}=1; Path=/; Max-Age=${SESSION_TTL_MS / 1000}; SameSite=Lax${secure ? "; Secure" : ""}`,
      ],
    });
  }

  async function appToken(req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) {
    let input: { code?: unknown; code_verifier?: unknown };
    try {
      input = JSON.parse(await readBody(req)) as typeof input;
    } catch {
      return send(res, 400, jsonError("invalid_request", "Expected a JSON body."));
    }
    if (typeof input.code !== "string" || typeof input.code_verifier !== "string") {
      return send(res, 400, jsonError("invalid_request", "code and code_verifier are required."));
    }
    const taken = await Db.takeAppCode(db, sha256(input.code));
    if (!taken || !timingSafeEqualStrings(pkceChallenge(input.code_verifier), taken.appChallenge)) {
      return send(res, 400, jsonError("invalid_grant", "The code is invalid or expired."));
    }
    const token = randomToken();
    await Db.createSession(db, {
      tokenHash: sha256(token),
      userId: taken.userId,
      kind: "app",
      ttlMs: SESSION_TTL_MS,
    });
    send(
      res,
      200,
      JSON.stringify({
        access_token: token,
        token_type: "Bearer",
        expires_in: SESSION_TTL_MS / 1000,
      }),
    );
  }

  async function logout(req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) {
    const credential = sessionToken(req);
    // A cookie rides along on cross-site form posts; only this origin may end a session.
    if (!sameOrigin(req)) {
      return send(res, 403, jsonError("forbidden", "Cross-origin sign-out is not allowed."));
    }
    if (credential) {
      const hash = sha256(credential.token);
      const session = hash.toString("hex");
      await Db.revokeSession(db, hash);
      sessionCache.delete(session);
      for (const [ticket, owner] of tickets) if (owner.session === session) tickets.delete(ticket);
      for (const socket of socketsBySession.get(session) ?? []) socket.destroy();
      socketsBySession.delete(session);
    }
    const clear = [
      `${sessionCookie}=; Path=/; Max-Age=0; ${cookieFlags}`,
      `${signedInCookie}=; Path=/; Max-Age=0; SameSite=Lax${secure ? "; Secure" : ""}`,
    ];
    if (credential?.source === "bearer") return send(res, 204, "", { "set-cookie": clear });
    send(res, 303, "", { location: "/", "set-cookie": clear });
  }

  function forwardHeaders(
    req: NodeHttp.IncomingMessage,
    child: Child,
    upgrade: boolean,
  ): NodeHttp.OutgoingHttpHeaders {
    const headers: NodeHttp.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (STRIPPED.has(name) || name.startsWith("x-forwarded-") || name.startsWith("x-padcode-")) {
        continue;
      }
      if (HOP_BY_HOP.has(name) && !(upgrade && (name === "connection" || name === "upgrade"))) {
        continue;
      }
      if (value !== undefined) headers[name] = value;
    }
    // The T3 server checks a browser's Origin against Host, so Host is always the public one.
    headers.host = config.publicUrl.host;
    headers.authorization = `Bearer ${child.secret}`;
    headers["x-forwarded-host"] = config.publicUrl.host;
    headers["x-forwarded-proto"] = config.publicUrl.protocol.replace(":", "");
    headers["x-forwarded-for"] = req.socket.remoteAddress ?? "";
    return headers;
  }

  async function childFor(userId: string): Promise<Child | { status: number; message: string }> {
    try {
      return await children.get(userId);
    } catch (cause) {
      if (cause instanceof ChildStartError) {
        if (cause.reason === "no_key") return { status: 401, message: "Please sign in again." };
        if (cause.reason === "lease_held") {
          return {
            status: 503,
            message: "Your workspace is still open on another server. Try again in a minute.",
          };
        }
        if (cause.reason === "busy") {
          return { status: 503, message: "Your workspace is being saved. Try again in a minute." };
        }
        if (cause.reason === "closing") {
          return { status: 503, message: "This server is restarting. Try again in a moment." };
        }
        if (cause.reason === "capacity") {
          return {
            status: 503,
            message: "This server is full right now. Try again in a few minutes.",
          };
        }
      }
      log("could not start user server", { userId, error: String(cause) });
      return { status: 503, message: "Your workspace did not start. Try again in a minute." };
    }
  }

  async function proxy(
    req: NodeHttp.IncomingMessage,
    res: NodeHttp.ServerResponse,
    who: { userId: string; session: string },
    target: string,
  ) {
    const { userId } = who;
    const path = target.split("?")[0] ?? target;
    const child = await childFor(userId);
    // The client may have gone while the server started; then there is nothing to forward.
    if (res.destroyed || req.destroyed) return;
    if (!("port" in child)) {
      return wantsHtml(req)
        ? send(res, child.status, unavailablePage(child.message))
        : send(res, child.status, jsonError("unavailable", child.message));
    }
    child.requests += 1;
    child.lastActive = Date.now();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      child.requests -= 1;
      child.lastActive = Date.now();
    };
    const upstream = NodeHttp.request({
      host: "127.0.0.1",
      port: child.port,
      method: req.method,
      path: target,
      headers: forwardHeaders(req, child, false),
    });
    res.once("close", () => {
      finish();
      upstream.destroy();
    });
    upstream.on("response", (answer) => {
      const headers: NodeHttp.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(answer.headers)) {
        if (name === "set-cookie" || (HOP_BY_HOP.has(name) && name !== "transfer-encoding"))
          continue;
        if (value !== undefined) headers[name] = value;
      }
      if (TICKET_PATH.test(path) && answer.statusCode === 200) {
        // Remember whose ticket this is, so a socket that brings only the ticket (the mobile app
        // cannot set headers on a WebSocket) still reaches the right server.
        const chunks: Buffer[] = [];
        answer.on("data", (chunk: Buffer) => chunks.push(chunk));
        answer.on("end", () => {
          const body = Buffer.concat(chunks);
          try {
            const { ticket } = JSON.parse(body.toString("utf8")) as { ticket?: unknown };
            if (typeof ticket === "string") {
              tickets.set(ticket, {
                userId,
                session: who.session,
                until: Date.now() + TICKET_TTL_MS,
              });
            }
          } catch {
            // Not JSON: nothing to remember.
          }
          delete headers["transfer-encoding"];
          headers["content-length"] = String(body.length);
          res.writeHead(answer.statusCode ?? 502, headers);
          res.end(body);
        });
        return;
      }
      res.writeHead(answer.statusCode ?? 502, headers);
      answer.pipe(res);
    });
    upstream.on("error", (cause) => {
      log("proxy error", { userId, error: String(cause) });
      if (!res.headersSent)
        send(res, 502, jsonError("bad_gateway", "The workspace did not answer."));
      else res.destroy();
    });
    req.pipe(upstream);
  }

  /**
   * The request target as forwarded, and its percent-decoded path for routing decisions; undefined
   * when the target is not already normalized, also after decoding (`%2e%2e`, `%2f`).
   */
  function normalizedTarget(
    req: NodeHttp.IncomingMessage,
  ): { url: URL; target: string; path: string } | undefined {
    const raw = req.url ?? "/";
    if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return undefined;
    const url = new URL(raw, config.publicUrl);
    const rawPath = raw.split("?")[0] ?? raw;
    if (url.pathname !== rawPath) return undefined;
    let path: string;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      return undefined;
    }
    const segments = path.split("/").slice(1);
    if (
      path.includes("\\") ||
      path.includes("\0") ||
      segments.some(
        (segment, index) =>
          segment === "." || segment === ".." || (segment === "" && index < segments.length - 1),
      )
    ) {
      return undefined;
    }
    return { url, target: `${url.pathname}${url.search}`, path };
  }

  async function handle(req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) {
    const normalized = normalizedTarget(req);
    if (!normalized) return send(res, 400, jsonError("bad_request", "Malformed path."));
    // Routing uses the decoded path, so `/api/auth/pairing%2Dtoken` is the blocked route too.
    const { url, target, path } = normalized;
    if (
      path === "/.well-known/apple-app-site-association" &&
      (req.method === "GET" || req.method === "HEAD")
    ) {
      return send(res, 200, APPLE_APP_SITE_ASSOCIATION);
    }
    if (!ready()) {
      return send(res, 503, JSON.stringify({ ok: false, starting: true }));
    }
    if (path === "/healthz") {
      // Readiness: it fails once the pod starts shutting down, never on a later dependency blip.
      return children.isClosing()
        ? send(res, 503, JSON.stringify({ ok: false, closing: true }))
        : send(res, 200, JSON.stringify({ ok: true, users: children.liveCount() }));
    }
    if (children.isClosing() && path.startsWith("/auth/paddock/")) {
      return send(res, 503, unavailablePage("This server is restarting. Try again in a moment."));
    }
    if (path === "/auth/paddock/start" && req.method === "GET") return start(res, url);
    if (path === "/auth/paddock/callback" && req.method === "GET") return callback(req, res, url);
    if (path === APP_CALLBACK_PATH && req.method === "GET")
      return send(res, 200, appCallbackPage());
    if (path === "/auth/logout" && req.method === "POST") return logout(req, res);
    if (path === "/api/auth/app-token" && req.method === "POST") return appToken(req, res);

    const credential = sessionToken(req);
    const who = await authenticate(req);
    if (!who) {
      if (wantsHtml(req)) return send(res, 200, loginPage());
      return send(res, 401, jsonError("unauthenticated", "Sign in with Paddock."));
    }
    if (
      credential?.source === "cookie" &&
      req.method !== "GET" &&
      req.method !== "HEAD" &&
      !sameOrigin(req)
    ) {
      return send(res, 403, jsonError("forbidden", "Cross-origin requests are not allowed."));
    }
    if (path === "/pair" || path.startsWith("/pair/")) return send(res, 302, "", { location: "/" });
    if (BLOCKED_PATHS.has(path.replace(/\/+$/, ""))) {
      return send(res, 403, jsonError("forbidden", "Padcode signs in through Paddock."));
    }
    return proxy(req, res, who, target);
  }

  async function upgrade(req: NodeHttp.IncomingMessage, socket: NodeStream.Duplex, head: Buffer) {
    const refuse = (status: string) => {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    socket.on("error", () => socket.destroy());
    if (!ready()) return refuse("503 Service Unavailable");
    const normalized = normalizedTarget(req);
    if (!normalized) return refuse("400 Bad Request");
    const { url, target, path } = normalized;
    if (req.method !== "GET" || !SOCKET_PATHS.has(path)) return refuse("404 Not Found");
    // Browsers send cookies on cross-site socket handshakes; only this app's pages may open one.
    if (!sameOrigin(req)) return refuse("403 Forbidden");
    let who = await authenticate(req);
    if (!who) {
      const ticket = url.searchParams.get("wsTicket");
      const known = ticket ? tickets.get(ticket) : undefined;
      // Single use: the server verifies the ticket once; a second socket needs a new one.
      if (ticket) tickets.delete(ticket);
      if (known && known.until > Date.now()) who = { userId: known.userId, session: known.session };
    }
    if (!who) return refuse("401 Unauthorized");
    const child = await childFor(who.userId);
    // The client may have gone while the server started.
    if (socket.destroyed) return;
    if (!("port" in child))
      return refuse(child.status === 401 ? "401 Unauthorized" : "503 Service Unavailable");
    const session = who.session;
    const open = socketsBySession.get(session) ?? new Set<NodeStream.Duplex>();
    socketsBySession.set(session, open);
    open.add(socket);

    const upstream = NodeNet.connect(child.port, "127.0.0.1");
    child.sockets += 1;
    child.lastActive = Date.now();
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      child.sockets -= 1;
      child.lastActive = Date.now();
      open.delete(socket);
      if (open.size === 0 && socketsBySession.get(session) === open)
        socketsBySession.delete(session);
      socket.destroy();
      upstream.destroy();
    };
    // Either side ending ends the socket: a WebSocket has no use for a half-open connection, and
    // waiting for the other side's FIN can leave it open (and the user's server busy) for good.
    const finish = (other: NodeStream.Duplex) => () => {
      other.end();
      setTimeout(close, 1_000).unref();
    };
    upstream.on("end", finish(socket));
    socket.on("end", finish(upstream));
    upstream.on("error", close);
    upstream.on("close", finish(socket));
    socket.on("close", close);
    upstream.on("connect", () => {
      const lines = [`${req.method ?? "GET"} ${target} HTTP/1.1`];
      for (const [name, value] of Object.entries(forwardHeaders(req, child, true))) {
        for (const item of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${item}`);
      }
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      // Splice only once the server has switched protocols; its answer goes to the client either
      // way, without Set-Cookie.
      let buffered = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk]);
        const end = buffered.indexOf("\r\n\r\n");
        if (end < 0) {
          if (buffered.length > 65_536) close();
          return;
        }
        upstream.off("data", onData);
        upstream.pause();
        const answer = buffered.subarray(0, end).toString("latin1").split("\r\n");
        const rest = buffered.subarray(end + 4);
        const switched = /^HTTP\/1\.1 101 /.test(answer[0] ?? "");
        const kept = answer.filter((line) => !/^set-cookie:/i.test(line));
        socket.write(`${kept.join("\r\n")}\r\n\r\n`);
        if (rest.length > 0) socket.write(rest);
        if (!switched) {
          upstream.pipe(socket);
          return;
        }
        socket.pipe(upstream);
        upstream.pipe(socket);
        upstream.resume();
      };
      upstream.on("data", onData);
    });
  }

  const server = NodeHttp.createServer((req, res) => {
    handle(req, res).catch((cause: unknown) => {
      log("request failed", { path: req.url?.split("?")[0], error: String(cause) });
      if (!res.headersSent) send(res, 500, jsonError("internal", "Internal error."));
      else res.destroy();
    });
  });
  server.on("upgrade", (req: NodeHttp.IncomingMessage, socket: NodeStream.Duplex, head: Buffer) => {
    upgrade(req, socket, head).catch((cause: unknown) => {
      log("upgrade failed", { error: String(cause) });
      socket.destroy();
    });
  });
  server.on("close", () => clearInterval(pruneTimer));
  return server;
}
