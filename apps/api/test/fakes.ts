// @effect-diagnostics globalDate:off
// @effect-diagnostics globalTimers:off
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import type { Event } from "@paddockai/server";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";

export const seedServer = Effect.fn("seedServer")(function* (userId: string, agentId: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO servers (agent_id, owner_id, project_id)
    SELECT ${agentId}, user_id, project_id FROM users WHERE user_id = ${userId}
  `;
  return agentId;
});

const listen = (handler: (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => void) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve) => {
          const server = NodeHttp.createServer(handler);
          server.listen(0, "127.0.0.1", () => resolve(server));
        }),
    ),
    (server) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
  ).pipe(
    Effect.map((server) => `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`),
  );

const readBody = (req: NodeHttp.IncomingMessage) =>
  new Promise<string>((resolve) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });

const json = (res: NodeHttp.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

export const fakeClerk = (input: { readonly clientId: string; readonly clientSecret: string }) =>
  Effect.gen(function* () {
    const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const jwk = {
      ...publicKey.export({ format: "jwk" }),
      kid: "test-key",
      alg: "RS256",
      use: "sig",
    };
    const codes = new Map<
      string,
      { userId: string; email: string; challenge: string; redirectUri: string; scope: string }
    >();
    const refreshTokens = new Map<string, string>();
    const refreshed: Array<string> = [];
    const faults: {
      tamper: "signature" | "audience" | "expired" | undefined;
      expiresIn: number;
      noRefreshToken: boolean;
      refreshDelayMs: number;
    } = { tamper: undefined, expiresIn: 3600, noRefreshToken: false, refreshDelayMs: 0 };
    let issuer = "";
    let issuedCount = 0;
    const idToken = (userId: string, email: string) => {
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const now = Math.floor(Date.now() / 1000);
      const body = `${encode({ alg: "RS256", kid: "test-key", typ: "JWT" })}.${encode({
        iss: issuer,
        aud: faults.tamper === "audience" ? "someone-else" : input.clientId,
        sub: userId,
        email,
        iat: now,
        exp: faults.tamper === "expired" ? now - 3600 : now + 600,
      })}`;
      const signature = NodeCrypto.sign("RSA-SHA256", Buffer.from(body), privateKey);
      if (faults.tamper === "signature") signature[0] = (signature[0] ?? 0) ^ 0xff;
      return `${body}.${signature.toString("base64url")}`;
    };
    const tokensFor = (userId: string) => {
      issuedCount += 1;
      const refreshToken = `clerk-refresh:${userId}:${issuedCount}`;
      refreshTokens.set(refreshToken, userId);
      return {
        access_token: `clerk-access:${userId}:${issuedCount}`,
        token_type: "Bearer",
        expires_in: faults.expiresIn,
        ...(faults.noRefreshToken ? {} : { refresh_token: refreshToken }),
      };
    };
    issuer = yield* listen(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/.well-known/jwks.json") return json(res, 200, { keys: [jwk] });
      if (url.pathname === "/oauth/token" && req.method === "POST") {
        const expected = `Basic ${Buffer.from(`${input.clientId}:${input.clientSecret}`).toString("base64")}`;
        if (req.headers.authorization !== expected) {
          return json(res, 401, { error: "invalid_client" });
        }
        const form = new URLSearchParams(await readBody(req));
        if (form.get("grant_type") === "refresh_token") {
          const token = form.get("refresh_token") ?? "";
          const userId = refreshTokens.get(token);
          if (faults.refreshDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, faults.refreshDelayMs));
          }
          if (userId === undefined) return json(res, 400, { error: "invalid_grant" });
          refreshTokens.delete(token);
          refreshed.push(userId);
          return json(res, 200, tokensFor(userId));
        }
        const grant = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        const challenge = NodeCrypto.createHash("sha256")
          .update(form.get("code_verifier") ?? "")
          .digest("base64url");
        if (
          !grant ||
          grant.challenge !== challenge ||
          grant.redirectUri !== form.get("redirect_uri")
        ) {
          return json(res, 400, { error: "invalid_grant" });
        }
        return json(res, 200, {
          ...tokensFor(grant.userId),
          ...(grant.scope.split(" ").includes("offline_access")
            ? {}
            : { refresh_token: undefined }),
          id_token: idToken(grant.userId, grant.email),
        });
      }
      json(res, 404, {});
    });
    return {
      url: issuer,
      faults,
      refreshed,
      revoke(userId: string) {
        for (const [token, owner] of refreshTokens) {
          if (owner === userId) refreshTokens.delete(token);
        }
      },
      approve(authorizeUrl: string, userId: string): URL {
        const url = new URL(authorizeUrl);
        if (url.searchParams.get("client_id") !== input.clientId) throw new Error("wrong client");
        if (url.searchParams.get("code_challenge_method") !== "S256") throw new Error("no PKCE");
        const code = NodeCrypto.randomBytes(16).toString("hex");
        const redirectUri = url.searchParams.get("redirect_uri") ?? "";
        codes.set(code, {
          userId,
          email: `${userId}@example.com`,
          challenge: url.searchParams.get("code_challenge") ?? "",
          redirectUri,
          scope: url.searchParams.get("scope") ?? "",
        });
        const callback = new URL(redirectUri);
        callback.searchParams.set("code", code);
        callback.searchParams.set("state", url.searchParams.get("state") ?? "");
        return callback;
      },
    };
  });

export const fakeCloudApi = Effect.gen(function* () {
  const grants = new Map<string, string | null>();
  const refusals = new Map<string, { status: number; error: unknown }>();
  const refusedTokens = new Set<string>();
  const state = {
    grantUrl: "https://console.paddock.invalid/apps/padcode/authorize" as unknown,
    returnTo: null as string | null,
    registeredReturnTo: null as string | null,
  };
  const url = yield* listen((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/apps/grant" || req.method !== "GET") return json(res, 404, {});
    const token = /^Bearer (clerk-access:.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const userId = token === undefined ? undefined : /^clerk-access:(.+):\d+$/.exec(token)?.[1];
    if (token === undefined || userId === undefined || refusedTokens.has(token)) {
      return json(res, 401, { error: { code: "unauthenticated", details: {} } });
    }
    const refusal = refusals.get(userId);
    if (refusal) return json(res, refusal.status, { error: refusal.error });
    state.returnTo = url.searchParams.get("return_to");
    if (state.returnTo !== null && state.returnTo !== state.registeredReturnTo) {
      return json(res, 400, {
        error: {
          code: "invalid_request",
          details: { field: "returnTo", reason: "return_to_unregistered" },
        },
      });
    }
    const projectId = grants.has(userId) ? grants.get(userId) : `prj_${userId}`;
    if (projectId === null || projectId === undefined) {
      const grantUrl =
        typeof state.grantUrl === "string" && state.returnTo !== null
          ? `${state.grantUrl}?${new URLSearchParams({ return_to: state.returnTo })}`
          : state.grantUrl;
      return json(res, 404, {
        error: {
          code: "not_found",
          reason: "grant_required",
          details: { reason: "grant_required", grantUrl },
        },
      });
    }
    json(res, 200, { id: `grt_${userId}`, app: "padcode", projectId, createdAt: "" });
  });
  return { url, grants, refusals, refusedTokens, state };
});

export const fakeRejectingServer = Effect.gen(function* () {
  const state = { status: 401 };
  const url = yield* listen((_req, res) =>
    json(res, state.status, { error: { code: "refused", message: "refused" } }),
  );
  return { url, state };
});

export interface VoiceRequest {
  readonly path: string;
  readonly authorization: string | undefined;
  readonly contentType: string | undefined;
  readonly body: Buffer;
}

export const fakeVoiceProviders = Effect.gen(function* () {
  const requests: Array<VoiceRequest> = [];
  const reply = { status: 200, text: "", delayMs: 0 };
  const url = yield* listen(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path === "/openrouter/models" && req.method === "GET") {
      return json(res, 200, {
        data: [
          { id: "acme/whisper-x", name: " Acme Whisper X " },
          { id: "openrouter/auto" },
          { id: "beta/ear" },
        ],
      });
    }
    const chunks: Array<Buffer> = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    requests.push({
      path,
      authorization: req.headers.authorization,
      contentType: req.headers["content-type"],
      body: Buffer.concat(chunks),
    });
    if (reply.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
    if (reply.status !== 200) return json(res, reply.status, { error: "nope" });
    json(res, 200, { text: reply.text });
  });
  return {
    endpoints: {
      openai: `${url}/openai`,
      xai: `${url}/xai`,
      openrouter: `${url}/openrouter`,
      openrouterCatalog: `${url}/openrouter/models`,
    },
    requests,
    reply,
  };
});

interface FakeSession {
  readonly id: string;
  readonly agentId: string;
  readonly createdAt: string;
  metadata: Record<string, unknown>;
  deleted: boolean;
  lastActivityAt: string;
}

interface FakeChange {
  readonly agentId: string;
  readonly kind: "session" | "sessionDeleted";
  readonly data: Record<string, unknown>;
}

const sse = (kind: string, cursor: number, data: Record<string, unknown>) =>
  `event: ${kind}\nid: ${cursor}\ndata: ${JSON.stringify({ ...data, cursor: String(cursor) })}\n\n`;

export const makeSignals = Effect.gen(function* () {
  const seen = new Set<string>();
  const queue = yield* Queue.unbounded<string>();
  const signal = (key: string) => {
    seen.add(key);
    Queue.offerUnsafe(queue, key);
  };
  const waitFor = (key: string): Effect.Effect<void> =>
    Effect.suspend(() =>
      seen.has(key) ? Effect.void : Queue.take(queue).pipe(Effect.andThen(waitFor(key))),
    );
  return { signal, waitFor };
});

export const fakeSessionsPaddock = (options: { readonly pageLimit?: number } = {}) =>
  Effect.gen(function* () {
    const signals = yield* makeSignals;
    const agents = new Map<string, Array<string>>();
    const projectOf = new Map<string, string>();
    const appOf = new Map<string, string>();
    const sessions = new Map<string, FakeSession>();
    const logs = new Map<string, Array<Event>>();
    const seqs = new Map<string, number>();
    const changes: Array<FakeChange> = [];
    const unreadable = new Set<string>();
    const unavailableAgents = new Set<string>();
    const full = new Set<string>();
    const paging = { limit: options.pageLimit };
    const watchers = new Set<{
      readonly agentId: string;
      readonly res: NodeHttp.ServerResponse;
    }>();
    const watches: Array<{ readonly agentId: string; readonly since: number | null }> = [];
    const projectSessionCalls: Array<string> = [];
    const agentListQueries: Array<string> = [];
    const agentSessionQueries: Array<string> = [];
    const rejectedCursors = new Map<string, number>();
    const reads: Array<{
      readonly sessionId: string;
      readonly after: number;
      readonly auth: string | undefined;
    }> = [];
    const patches: Array<{
      readonly sessionId: string;
      readonly metadata: Record<string, unknown>;
    }> = [];
    const closes = new Map<string, number>();
    let clock = yield* Clock.currentTimeMillis;
    let pastEvents = 0;
    const tick = () => {
      clock = Math.max(clock + 1000, Date.now());
      return new Date(clock).toISOString();
    };

    const view = (session: FakeSession) => ({
      id: session.id,
      agentId: session.agentId,
      externalId: null,
      harness: "claude-code",
      cwd: null,
      metadata: session.metadata,
      config: {},
      createdAt: session.createdAt,
      deleted: session.deleted,
      summary: {
        running: false,
        lastTurn: null,
        queued: 0,
        pendingQuestions: [],
        background: [],
        turns: 0,
        turnsDurationMs: 0,
        lastActivityAt: session.lastActivityAt,
      },
    });

    const liveSessions = (agentId: string) =>
      [...sessions.values()].filter((session) => !session.deleted && session.agentId === agentId);

    const emit = (change: FakeChange) => {
      changes.push(change);
      for (const watcher of watchers) {
        if (watcher.agentId === change.agentId) {
          watcher.res.write(sse(change.kind, changes.length, change.data));
        }
      }
    };

    const changed = (session: FakeSession) =>
      emit({
        agentId: session.agentId,
        kind: "session",
        data: { session: view(session) },
      });

    const notFound = (res: NodeHttp.ServerResponse, message: string) =>
      json(res, 404, { error: { code: "not_found", message, reason: null, details: {} } });

    const url = yield* listen(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const parts = url.pathname.split("/").filter(Boolean).slice(1);
      const method = req.method ?? "GET";
      if (parts[0] === "projects" && parts[2] === "agents" && method === "GET") {
        agentListQueries.push(url.search);
        const ids = agents.get(parts[1] ?? "") ?? [];
        return json(res, 200, {
          data: ids.map((id) => ({
            id,
            projectId: parts[1],
            metadata: { app: appOf.get(id) ?? "padcode" },
          })),
          nextCursor: null,
        });
      }
      if (parts[0] === "projects" && parts[2] === "sessions") {
        projectSessionCalls.push(url.pathname + url.search);
        return notFound(res, "no project session list or watch");
      }
      if (parts[0] === "agents" && parts.length === 2 && method === "GET") {
        const agentId = parts[1] ?? "";
        const projectId = projectOf.get(agentId);
        if (unavailableAgents.has(agentId)) {
          return json(res, 401, { error: { code: "unauthorized", message: "grant rejected" } });
        }
        if (projectId === undefined) return notFound(res, "no such agent");
        return json(res, 200, {
          id: agentId,
          projectId,
          metadata: { app: appOf.get(agentId) ?? "padcode" },
        });
      }
      if (parts[0] === "agents" && parts[2] === "sessions") agentSessionQueries.push(url.search);
      if (parts[0] === "agents" && parts[2] === "sessions" && parts[3] === "watch") {
        const agentId = parts[1] ?? "";
        if (!projectOf.has(agentId)) return notFound(res, "no such agent");
        const since = url.searchParams.get("since");
        if (since !== null && Number(since) <= (rejectedCursors.get(agentId) ?? -1)) {
          return json(res, 400, {
            error: {
              code: "invalid",
              message: "not a cursor of this session watch",
              reason: null,
              details: {},
            },
          });
        }
        watches.push({ agentId, since: since === null ? null : Number(since) });
        signals.signal(`watching:${agentId}:${watches.length}`);
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (since === null) {
          for (const session of liveSessions(agentId)) {
            res.write(sse("session", 0, { session: view(session) }));
          }
          res.write(sse("synced", changes.length, { hasMore: false }));
        } else {
          changes.forEach((change, index) => {
            if (index + 1 > Number(since) && change.agentId === agentId) {
              res.write(sse(change.kind, index + 1, change.data));
            }
          });
          res.write(sse("synced", changes.length, {}));
        }
        const watcher = { agentId, res };
        watchers.add(watcher);
        req.on("close", () => {
          watchers.delete(watcher);
          const count = (closes.get(agentId) ?? 0) + 1;
          closes.set(agentId, count);
          signals.signal(`closed:${agentId}:${count}`);
        });
        return;
      }
      if (parts[0] === "agents" && parts[2] === "sessions" && method === "GET") {
        const agentId = parts[1] ?? "";
        if (!projectOf.has(agentId)) return notFound(res, "no such agent");
        return json(res, 200, { data: liveSessions(agentId).map(view), nextCursor: null });
      }
      if (parts[0] !== "sessions") return notFound(res, url.pathname);
      const session = sessions.get(parts[1] ?? "");
      if (session === undefined || session.deleted) return notFound(res, "no such session");
      if (parts.length === 2 && method === "GET") return json(res, 200, view(session));
      if (parts.length === 2 && method === "PATCH") {
        if (full.has(session.id)) {
          return json(res, 413, {
            error: {
              code: "payload_too_large",
              message: "metadata too large",
              reason: null,
              details: {},
              retryable: false,
              retryAfterMs: null,
            },
          });
        }
        const body = JSON.parse(await readBody(req)) as { metadata: Record<string, unknown> };
        patches.push({ sessionId: session.id, metadata: body.metadata });
        session.metadata = { ...session.metadata, ...body.metadata };
        changed(session);
        signals.signal(`titled:${session.id}`);
        return json(res, 200, view(session));
      }
      if (parts[2] === "events" && method === "GET") {
        if (unreadable.has(session.id)) {
          return json(res, 503, {
            error: {
              code: "unavailable",
              message: "not connected",
              reason: "disconnected",
              details: {},
              retryable: false,
              retryAfterMs: null,
            },
          });
        }
        const log = logs.get(session.id) ?? [];
        const types = url.searchParams.get("types")?.split(",");
        const before = url.searchParams.get("before");
        if (before !== null) {
          const limit = Number(url.searchParams.get("limit") ?? 1);
          const below = before === "head" ? Number.POSITIVE_INFINITY : Number(before);
          const typed = log.filter(
            (event) =>
              (event.seq ?? 0) < below && (types === undefined || types.includes(event.type)),
          );
          return json(res, 200, { data: typed.slice(-limit), nextCursor: null });
        }
        const after = Number(url.searchParams.get("after") ?? 0);
        const limit = Math.min(
          Number(url.searchParams.get("limit") ?? 50),
          paging.limit ?? Number.POSITIVE_INFINITY,
        );
        reads.push({ sessionId: session.id, after, auth: req.headers.authorization });
        const matching = log.filter(
          (event) =>
            (event.seq ?? 0) > after && (types === undefined || types.includes(event.type)),
        );
        return json(res, 200, {
          data: matching.slice(0, limit),
          nextCursor: matching.length > limit ? "more" : null,
        });
      }
      notFound(res, url.pathname);
    });

    const addAgent = (projectId: string, agentId: string, app = "padcode") => {
      agents.set(projectId, [...(agents.get(projectId) ?? []), agentId]);
      projectOf.set(agentId, projectId);
      appOf.set(agentId, app);
    };

    const append = (
      sessionId: string,
      type: string,
      data: unknown,
      threadId: string | null = null,
      recordedAt?: string,
      actor: { readonly kind: string; readonly id: string | null } = {
        kind: "user",
        id: "usr_test",
      },
    ) => {
      const session = sessions.get(sessionId);
      if (session === undefined) throw new Error(`no session ${sessionId}`);
      const seq = (seqs.get(session.agentId) ?? 0) + 1;
      seqs.set(session.agentId, seq);
      const at = recordedAt ?? tick();
      const event = {
        id: `evt_${session.agentId}_${seq}`,
        seq,
        type,
        agentId: session.agentId,
        sessionId,
        threadId,
        turnId: null,
        actor,
        cause: null,
        occurredAt: at,
        recordedAt: at,
        data,
      } as unknown as Event;
      const log = logs.get(sessionId) ?? [];
      log.push(event);
      logs.set(sessionId, log);
      session.lastActivityAt = at;
      changed(session);
      return event;
    };

    const message = (
      sessionId: string,
      kind: "user.text" | "assistant.text",
      text: string,
      threadId: string | null = kind === "user.text" ? null : "main",
      recordedAt?: string,
      metadata: Record<string, unknown> = {},
      actor?: { readonly kind: string; readonly id: string | null },
    ) => {
      const id = `msg_${NodeCrypto.randomBytes(6).toString("hex")}`;
      return append(
        sessionId,
        kind === "user.text" ? "message.queued" : "message.created",
        {
          message: {
            id,
            kind,
            text,
            ...(kind === "user.text" ? {} : { phase: null, stopReason: null }),
            replyTo: null,
            metadata,
          },
          ...(kind === "user.text" ? {} : { state: "complete" }),
        },
        threadId,
        recordedAt,
        actor,
      );
    };

    const shellRun = (
      sessionId: string,
      command: string,
      output: unknown,
      threadId: string = "main",
    ) => {
      const callId = `msg_${NodeCrypto.randomBytes(6).toString("hex")}`;
      const agent = { kind: "agent", id: null };
      append(
        sessionId,
        "message.created",
        {
          message: {
            id: callId,
            kind: "assistant.tool_call",
            tool: "shell",
            rawName: "Bash",
            input: { command },
            replyTo: null,
            metadata: {},
          },
          state: "complete",
        },
        threadId,
        undefined,
        agent,
      );
      return append(
        sessionId,
        "message.created",
        {
          message: {
            id: `msg_${NodeCrypto.randomBytes(6).toString("hex")}`,
            kind: "assistant.tool_result",
            tool: "shell",
            output,
            isError: false,
            replyTo: { turnId: "trn_shell", messageId: callId },
            metadata: {},
          },
          state: "complete",
        },
        threadId,
        undefined,
        agent,
      );
    };

    const startSession = (
      agentId: string,
      text: string,
      metadata: Record<string, unknown> = {},
      createdAt?: string,
      messageMetadata: Record<string, unknown> = {},
    ) => {
      const id = `ses_${NodeCrypto.randomBytes(6).toString("hex")}`;
      const at = createdAt ?? tick();
      const past = () =>
        createdAt === undefined
          ? undefined
          : new Date(Date.parse(createdAt) + ++pastEvents).toISOString();
      sessions.set(id, {
        id,
        agentId,
        createdAt: at,
        metadata,
        deleted: false,
        lastActivityAt: at,
      });
      append(
        id,
        "session.lifecycle.created",
        {
          harness: "claude-code",
          config: {},
          metadata,
          externalId: null,
          cwd: null,
        },
        null,
        past(),
      );
      message(id, "user.text", text, null, past(), messageMetadata);
      return id;
    };

    const retitle = (sessionId: string, title: string | null) => {
      const session = sessions.get(sessionId);
      if (session !== undefined) session.metadata = { ...session.metadata, title };
      return append(sessionId, "session.metadata.updated", {
        changes: { title: { from: null, to: title } },
      });
    };

    const updateMetadata = (sessionId: string, patch: Record<string, unknown>) => {
      const session = sessions.get(sessionId);
      if (session !== undefined) {
        session.metadata = Object.fromEntries(
          Object.entries({ ...session.metadata, ...patch }).filter(([, value]) => value !== null),
        );
      }
      return append(sessionId, "session.metadata.updated", {
        changes: Object.fromEntries(
          Object.entries(patch).map(([key, to]) => [key, { from: null, to }]),
        ),
      });
    };

    const cancel = (sessionId: string, messageId: string) =>
      append(sessionId, "message.cancelled", { messageId, reason: "stopped" });

    const remove = (sessionId: string) => {
      const session = sessions.get(sessionId);
      if (session === undefined) return;
      session.deleted = true;
      emit({
        agentId: session.agentId,
        kind: "sessionDeleted",
        data: { sessionId, agentId: session.agentId },
      });
    };

    const deleteAgent = (agentId: string) => {
      const projectId = projectOf.get(agentId) ?? "";
      agents.set(
        projectId,
        (agents.get(projectId) ?? []).filter((id) => id !== agentId),
      );
      projectOf.delete(agentId);
      for (const session of sessions.values()) {
        if (session.agentId === agentId) session.deleted = true;
      }
      for (const watcher of watchers) {
        if (watcher.agentId === agentId) {
          watcher.res.end(sse("end", changes.length, { reason: "deleted" }));
        }
      }
    };

    return {
      url,
      signals,
      sessions,
      patches,
      watches,
      reads,
      addAgent,
      startSession,
      message,
      shellRun,
      retitle,
      updateMetadata,
      cancel,
      remove,
      deleteAgent,
      lastEvent: (sessionId: string) => logs.get(sessionId)?.at(-1),
      closes: (agentId: string) => closes.get(agentId) ?? 0,
      openWatches: (agentId: string) =>
        [...watchers].filter((watcher) => watcher.agentId === agentId).length,
      projectSessionCalls,
      agentListQueries,
      refuseCursors: (agentId: string) => rejectedCursors.set(agentId, changes.length),
      agentSessionQueries,
      setApp: (agentId: string, app: string) => appOf.set(agentId, app),
      titled: (sessionId: string) => signals.waitFor(`titled:${sessionId}`),
      unreadable,
      unavailableAgents,
      full,
      paging,
    };
  });
