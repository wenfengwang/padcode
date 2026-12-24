// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalFetch:off
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type ClientTokenRequest,
  type Event,
  newMessageId,
  Paddock,
  type Session,
} from "@paddockai/server";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as SqlClient from "effect/sql/SqlClient";

import * as ApiConfig from "../src/config.ts";
import * as Credentials from "../src/credentials.ts";
import * as Db from "../src/db.ts";
import * as FollowUps from "../src/queue/handler.ts";
import * as Queue from "../src/queue/queue.ts";
import * as Server from "../src/server.ts";
import * as Store from "../src/store.ts";
import { seedServer } from "./fakes.ts";

const databaseUrl = process.env.PADCODE_TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error("PADCODE_TEST_DATABASE_URL must point at a Postgres database the tests may use");
}

const run = NodeCrypto.randomBytes(4).toString("hex");
const agentFor = (userId: string) => `agt_${userId}`;
const projectFor = (agentId: string) => `prj_${agentId}`;
const credentialFor = (agentId: string) => `pdk_sk_${agentId}`;

type TurnState = "running" | "completed" | "stopped" | "failed" | "interrupted" | "killed";

interface FakeSession {
  readonly id: string;
  readonly agentId: string;
  deleted: boolean;
  running: boolean;
  queued: number;
  lastTurn: { id: string; state: TurnState } | null;
  readonly ended: Array<{ id: string; state: Exclude<TurnState, "running"> }>;
  historyError?: number;
  historyStart?: number;
  onHistory?: () => void | Promise<void>;
}

interface Received {
  readonly sessionId: string;
  readonly messageId: string;
  readonly text: string;
  readonly author: string | undefined;
  readonly authorization: string | undefined;
  readonly attachments: ReadonlyArray<{ name: string; type: string; text: string }>;
}

const readBody = (req: NodeHttp.IncomingMessage) =>
  new Promise<Buffer>((resolve) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });

const reply = (
  res: NodeHttp.ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

const paddockError = (
  status: number,
  code: string,
  reason: string | null = null,
  details: Record<string, unknown> = {},
  retryAfterMs: number | null = null,
) => ({
  error: {
    code,
    message: `${code} ${reason ?? ""}`,
    reason,
    details,
    retryable: false,
    retryAfterMs,
  },
  status,
});

const makeFakePaddock = Effect.gen(function* () {
  const sessions = new Map<string, FakeSession>();
  const received: Array<Received> = [];
  const patched = new Map<string, Record<string, unknown>>();
  const known = new Map<string, string>();
  const issued: Array<{ token: string; body: ClientTokenRequest }> = [];
  const state = {
    emptyToken: false,
    refuseNext: null as null | {
      status: number;
      code: string;
      reason: string;
      details?: Record<string, unknown>;
      retryAfterMs?: number;
    },
    attempts: 0,
  };
  let turns = 0;

  const view = (session: FakeSession) => ({
    id: session.id,
    agentId: session.agentId,
    externalId: null,
    harness: "claude-code",
    cwd: null,
    metadata: {},
    createdAt: "2026-12-10T00:00:00.000Z",
    deleted: session.deleted,
    summary: {
      running: session.running,
      lastTurn:
        session.lastTurn === null
          ? null
          : {
              ...session.lastTurn,
              reason:
                session.lastTurn.state === "failed"
                  ? "error"
                  : session.lastTurn.state === "interrupted" || session.lastTurn.state === "killed"
                    ? "daemon_restart"
                    : null,
              startedAt: { at: "2026-12-10T00:00:00.000Z" },
              endedAt: null,
            },
      queued: session.queued,
      pendingQuestions: [],
      background: { threads: [], tasks: [] },
      turns: session.ended.filter((turn) => turn.state !== "killed").length,
      turnsDurationMs: 0,
      lastActivityAt: "2026-12-10T00:00:00.000Z",
    },
  });

  const handler = async (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const [root, id, sub] = url.pathname.split("/").filter(Boolean).slice(1);
    const method = req.method ?? "GET";
    const owns = (agentId: string) =>
      req.headers.authorization === `Bearer ${credentialFor(agentId)}`;
    if (root === "projects" && sub === "tokens" && method === "POST") {
      const body = JSON.parse((await readBody(req)).toString()) as ClientTokenRequest;
      const session = sessions.get(body.session ?? "");
      if (!session || !owns(session.agentId) || id !== projectFor(session.agentId)) {
        return reply(res, 403, paddockError(403, "forbidden"));
      }
      const token = state.emptyToken ? "" : `pdk_at_${issued.length}`;
      issued.push({ token, body });
      return reply(res, 200, { ...body, agents: [session.agentId], projectId: id, token });
    }
    if (root === "agents" && method === "GET") {
      if (!id || !owns(id) || ![...sessions.values()].some((session) => session.agentId === id))
        return reply(res, 404, paddockError(404, "not_found"));
      return reply(res, 200, { id, projectId: projectFor(id), metadata: { app: "padcode" } });
    }
    const session = root === "sessions" ? sessions.get(id ?? "") : undefined;
    if (session === undefined || session.deleted || (method === "GET" && !owns(session.agentId))) {
      return reply(res, 404, paddockError(404, "not_found"));
    }
    if (sub === undefined && method === "GET") return reply(res, 200, view(session));
    if (sub === "history" && method === "GET") {
      const onHistory = session.onHistory;
      delete session.onHistory;
      await onHistory?.();
      if (session.historyError !== undefined) {
        return reply(res, session.historyError, paddockError(session.historyError, "unavailable"));
      }
      const all = [
        ...session.ended,
        ...(session.running && session.lastTurn ? [session.lastTurn] : []),
      ];
      const before = Number(url.searchParams.get("cursor") ?? all.length);
      const start = Math.max(
        session.historyStart ?? 0,
        before - Number(url.searchParams.get("limit") ?? 20),
      );
      const turns = all.slice(start, before).map((turn, offset) => ({
        ...turn,
        threadId: "main",
        index: start + offset + 1,
        generation: 1 + Math.floor((start + offset) / 2),
        items: [],
      }));
      return reply(res, 200, {
        turns,
        nextCursor: start > (session.historyStart ?? 0) ? String(start) : null,
        items: [],
        markers: [],
        threads: [],
        tasks: [],
      });
    }
    if (sub === undefined && method === "PATCH") {
      const body = JSON.parse((await readBody(req)).toString()) as {
        metadata: Record<string, unknown>;
      };
      patched.set(session.id, { ...patched.get(session.id), ...body.metadata });
      return reply(res, 200, view(session));
    }
    if (sub === "messages" && method === "POST") {
      state.attempts++;
      const body = await readBody(req);
      const type = req.headers["content-type"] ?? "";
      let message: { messageId: string; text: string };
      const attachments: Array<{ name: string; type: string; text: string }> = [];
      if (type.startsWith("multipart/")) {
        const form = await new Response(new Uint8Array(body), {
          headers: { "content-type": type },
        }).formData();
        message = JSON.parse(String(form.get("message"))).message;
        for (const entry of form.getAll("attachment")) {
          const file = entry as File;
          attachments.push({ name: file.name, type: file.type, text: await file.text() });
        }
      } else {
        message = JSON.parse(body.toString("utf8")).message;
      }
      if (state.refuseNext !== null) {
        const refusal = state.refuseNext;
        state.refuseNext = null;
        return reply(
          res,
          refusal.status,
          paddockError(
            refusal.status,
            refusal.code,
            refusal.reason,
            refusal.details,
            refusal.retryAfterMs,
          ),
          refusal.retryAfterMs === undefined
            ? {}
            : { "retry-after": String(refusal.retryAfterMs / 1000) },
        );
      }
      const previous = known.get(message.messageId);
      if (previous !== undefined && previous !== message.text) {
        return reply(res, 409, paddockError(409, "conflict", "message_id_exists"));
      }
      if (previous === undefined) {
        known.set(message.messageId, message.text);
        received.push({
          sessionId: session.id,
          messageId: message.messageId,
          text: message.text,
          author: req.headers["paddock-author"] as string | undefined,
          authorization: req.headers.authorization,
          attachments,
        });
        if (!session.running) {
          session.running = true;
          session.lastTurn = { id: `trn_${++turns}`, state: "running" };
        }
      }
      return reply(res, 200, { messageId: message.messageId, sessionId: session.id });
    }
    return reply(res, 404, paddockError(404, "not_found"));
  };

  const server = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve) => {
          const created = NodeHttp.createServer((req, res) => void handler(req, res));
          created.listen(0, "127.0.0.1", () => resolve(created));
        }),
    ),
    (created) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            created.closeAllConnections();
            created.close(() => resolve());
          }),
      ),
  );
  const port = (server.address() as NodeNet.AddressInfo).port;

  const addSession = (userId: string, running = true) => {
    const sessionId = `ses_q1_${NodeCrypto.randomBytes(6).toString("hex")}`;
    sessions.set(sessionId, {
      id: sessionId,
      agentId: agentFor(userId),
      deleted: false,
      running,
      queued: 0,
      lastTurn: running ? { id: `trn_${++turns}`, state: "running" } : null,
      ended: [],
    });
    return sessionId;
  };

  const startTurn = (sessionId: string) => {
    const session = sessions.get(sessionId)!;
    session.running = true;
    session.lastTurn = { id: `trn_${++turns}`, state: "running" };
  };

  const endTurn = (sessionId: string, end: Exclude<TurnState, "running"> = "completed") => {
    const session = sessions.get(sessionId)!;
    session.running = false;
    if (session.lastTurn !== null) {
      session.ended.push({ id: session.lastTurn.id, state: end });
      session.lastTurn = { ...session.lastTurn, state: end };
    }
    return view(session) as unknown as Session;
  };

  const sent = (sessionId: string) =>
    received.filter((message) => message.sessionId === sessionId).map((message) => message.text);

  return {
    url: `http://127.0.0.1:${port}`,
    sessions,
    received,
    issued,
    patched,
    state,
    addSession,
    startTurn,
    endTurn,
    sent,
    view: (sessionId: string) => view(sessions.get(sessionId)!) as unknown as Session,
  };
});

class FakePaddock extends Context.Service<FakePaddock, Effect.Success<typeof makeFakePaddock>>()(
  "@t3tools/padcode-api/test/queue.test/FakePaddock",
) {}

const layerFakePaddock = Layer.effect(FakePaddock)(makeFakePaddock);

const layerApp = HttpRouter.serve(Server.layerRoutes).pipe(
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(
    Layer.effect(Credentials.PaddockCredentials)(
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        return Credentials.PaddockCredentials.of({
          forUser: (userId) =>
            Effect.succeed({
              baseUrl: fake.url,
              projectId: projectFor(agentFor(userId)),
              credential: () => Promise.resolve(credentialFor(agentFor(userId))),
            }),
        });
      }),
    ),
  ),
  Layer.provideMerge(Db.layer),
  Layer.provide(ApiConfig.layer),
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        DATABASE_URL: databaseUrl,
        PADCODE_SECRETS_DIR: "/nonexistent",
        PADCODE_PUBLIC_URL: "http://api.test",
        PADCODE_WEB_URL: "http://web.test",
        PADCODE_DEV_LOGIN: "1",
        PADCODE_DEV_PADDOCK_URL: "http://127.0.0.1:4100",
        PADCODE_DEV_PADDOCK_PROJECT: "prj_dev_test",
        PADCODE_DEV_PADDOCK_KEY: "pdk_sk_dev_static",
        PADCODE_VOICE_KEY_SECRET: "00".repeat(32),
      }),
    ),
  ),
  Layer.provideMerge(layerFakePaddock),
  Layer.provide(NodeServices.layer),
);

let users = 0;
const signIn = Effect.gen(function* () {
  const userId = `q1_user_${run}_${++users}`;
  yield* Store.bindUser({ userId, email: null, projectId: projectFor(agentFor(userId)) });
  yield* seedServer(userId, agentFor(userId));
  const token = yield* Store.createSession({ userId, kind: "app" });
  return { userId, token };
});

const sharedSession = Effect.gen(function* () {
  const fake = yield* FakePaddock;
  const sql = yield* SqlClient.SqlClient;
  const owner = yield* signIn;
  const member = yield* signIn;
  const sessionId = fake.addSession(owner.userId);
  const agentId = agentFor(owner.userId);
  yield* sql`INSERT INTO server_members (agent_id, user_id) VALUES (${agentId}, ${member.userId})`;
  yield* sql`INSERT INTO stream_cursors (user_id, session_id, agent_id, seq)
    VALUES (${owner.userId}, ${sessionId}, ${agentId}, 1)`;
  return { owner, member, sessionId, agentId, path: `/queue/${sessionId}` };
});

const request = (
  token: string,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
) =>
  Effect.gen(function* () {
    const base = HttpClientRequest.make(method)(path).pipe(
      HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
    );
    const response = yield* HttpClient.execute(
      body === undefined ? base : HttpClientRequest.bodyJsonUnsafe(base, body),
    );
    const text = yield* response.text;
    const json = (() => {
      try {
        return text ? (JSON.parse(text) as any) : undefined;
      } catch {
        return text;
      }
    })();
    return { status: response.status, body: json, contentType: response.headers["content-type"] };
  });

const notifyTurnEnd = (userId: string, session: Session, threadId = "main") =>
  Effect.gen(function* () {
    const fake = yield* FakePaddock;
    const queueHandler = yield* FollowUps.make;
    const paddock = new Paddock({ credential: credentialFor(session.agentId), baseUrl: fake.url });
    const event = {
      id: `evt_${session.id}_${session.summary.turns}`,
      seq: session.summary.turns,
      type: "session.turn.ended",
      agentId: session.agentId,
      sessionId: session.id,
      threadId,
      turnId: threadId === "main" ? session.summary.lastTurn?.id : "trn_child",
      data: { outcome: threadId === "main" ? session.summary.lastTurn?.state : "stopped" },
    } as unknown as Event;
    yield* queueHandler.handle!(event, {
      userId,
      projectId: projectFor(session.agentId),
      paddock,
      agentId: session.agentId,
    });
  });

const dispatchDueFor = (userId: string) => Queue.dispatchDue({ users: [userId] });

const turnEnded = (userId: string, session: Session) =>
  notifyTurnEnd(userId, session).pipe(Effect.andThen(dispatchDueFor(userId)));

const empty = (queue: any) => queue.messages.length === 0 && queue.held === false;

const queueEvents = (userId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly event: any }>`
      SELECT event FROM user_events WHERE user_id = ${userId} ORDER BY seq
    `;
    return rows.map((row) => row.event).filter((event) => event.type === "queue.changed");
  });

const texts = (queue: any) => queue.messages.map((message: any) => message.text);

describe("follow-up queue", () => {
  it.layer(layerApp, { excludeTestServices: true })((it) => {
    it.effect("a queued message moves its thread up only for its author", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { userId, token } = yield* signIn;
        const sessionId = fake.addSession(userId);
        const before = yield* Clock.currentTimeMillis;
        const queued = yield* request(token, "POST", `/queue/${sessionId}/messages`, {
          text: "later",
        });
        assert.strictEqual(queued.status, 201);
        assert.isUndefined(fake.patched.get(sessionId));
        const sql = yield* SqlClient.SqlClient;
        const [row] = yield* sql<{ at: Date }>`
          SELECT latest_user_authored_message_at AS at FROM read_state
          WHERE user_id = ${userId} AND session_id = ${sessionId}
        `;
        assert.isAtLeast(row!.at.getTime(), before);
      }),
    );

    it.effect("queues while a turn runs; edit, reorder, delete and attachments", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { userId, token } = yield* signIn;
        const sessionId = fake.addSession(userId);

        const first = yield* request(token, "POST", `/queue/${sessionId}/messages`, {
          text: "first",
          attachments: [
            {
              name: "notes.txt",
              mediaType: "text/plain",
              data: Buffer.from("hello").toString("base64"),
            },
          ],
        });
        assert.strictEqual(first.status, 201);
        assert.match(first.body.messageId, /^msg_[0-9a-z]{26}$/);
        const second = yield* request(token, "POST", `/queue/${sessionId}/messages`, {
          text: "second",
        });
        const third = yield* request(token, "POST", `/queue/${sessionId}/messages`, {
          text: "third",
        });
        assert.deepStrictEqual(texts(third.body.queue), ["first", "second", "third"]);
        assert.deepStrictEqual(fake.sent(sessionId), []);
        assert.deepStrictEqual(third.body.queue.messages[0].attachments, [
          { name: "notes.txt", mediaType: "text/plain", size: 5 },
        ]);

        const attachment = yield* request(
          token,
          "GET",
          `/queue/${sessionId}/messages/${first.body.messageId}/attachments/0`,
        );
        assert.strictEqual(attachment.status, 200);
        assert.strictEqual(attachment.body, "hello");

        const original = third.body.queue.messages[1];
        const edited = yield* request(
          token,
          "PUT",
          `/queue/${sessionId}/messages/${second.body.messageId}`,
          { text: "second, edited", ifUpdatedAt: original.updatedAt },
        );
        const conflicting = yield* request(
          token,
          "PUT",
          `/queue/${sessionId}/messages/${second.body.messageId}`,
          { text: "second, from another device", ifUpdatedAt: original.updatedAt },
        );
        assert.strictEqual(conflicting.status, 409);
        assert.deepStrictEqual(texts(edited.body), ["first", "second, edited", "third"]);

        const reordered = yield* request(token, "PUT", `/queue/${sessionId}/order`, {
          messageIds: [third.body.messageId, first.body.messageId, second.body.messageId],
        });
        assert.deepStrictEqual(texts(reordered.body), ["third", "first", "second, edited"]);
        const stale = yield* request(token, "PUT", `/queue/${sessionId}/order`, {
          messageIds: [third.body.messageId, first.body.messageId],
        });
        assert.strictEqual(stale.status, 409);

        const removed = yield* request(
          token,
          "DELETE",
          `/queue/${sessionId}/messages/${third.body.messageId}`,
        );
        assert.deepStrictEqual(texts(removed.body), ["first", "second, edited"]);
        const gone = yield* request(
          token,
          "DELETE",
          `/queue/${sessionId}/messages/${third.body.messageId}`,
        );
        assert.strictEqual(gone.status, 404);

        const listed = yield* request(token, "GET", "/queue");
        assert.deepStrictEqual(
          listed.body.queues.map((queue: any) => queue.sessionId),
          [sessionId],
        );
        const events = yield* queueEvents(userId);
        assert.strictEqual(events.length, 6);
        assert.deepStrictEqual(texts(events.at(-1).queue), ["first", "second, edited"]);

        const other = yield* signIn;
        const foreign = yield* request(other.token, "GET", `/queue/${sessionId}`);
        assert.strictEqual(foreign.status, 404);
        const foreignEdit = yield* request(
          other.token,
          "PUT",
          `/queue/${sessionId}/messages/${first.body.messageId}`,
          { text: "mine" },
        );
        assert.strictEqual(foreignEdit.status, 404);
      }),
    );

    it.effect("refuses sessions outside the user's Padcode agents and empty messages", () =>
      Effect.gen(function* () {
        const { userId, token } = yield* signIn;
        const unknown = yield* request(token, "POST", "/queue/ses_missing/messages", {
          text: "x",
        });
        assert.strictEqual(unknown.status, 404);
        const fake = yield* FakePaddock;
        const sessionId = fake.addSession(userId);
        const empty = yield* request(token, "POST", `/queue/${sessionId}/messages`, {
          text: "  ",
        });
        assert.strictEqual(empty.status, 400);
        const badData = yield* request(token, "POST", `/queue/${sessionId}/messages`, {
          text: "x",
          attachments: [{ name: "a.txt", mediaType: "text/plain", data: "not base64!" }],
        });
        assert.strictEqual(badData.status, 400);
        const image = { name: "image.png", mediaType: "image/png", data: "iVBORw==" };
        const sameName = yield* request(token, "POST", `/queue/${sessionId}/messages`, {
          text: "x",
          attachments: [image, image],
        });
        assert.strictEqual(sameName.status, 400);
        assert.include(JSON.stringify(sameName.body), "Two attachments are named image.png");
      }),
    );

    it.effect("keeps a member's queue private and sends now and on wake as that member", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { owner, member, agentId, sessionId, path } = yield* sharedSession;
        const sql = yield* SqlClient.SqlClient;
        const before = yield* Clock.currentTimeMillis;
        const queued = yield* request(member.token, "POST", `${path}/messages`, {
          text: "private until sent",
          attachments: [{ name: "a.txt", mediaType: "text/plain", data: "QQ==" }],
        });
        assert.strictEqual(queued.status, 201);
        assert.isUndefined(fake.patched.get(sessionId));
        const activity = yield* sql<{ user_id: string; agent_id: string; at: Date }>`
          SELECT user_id, agent_id, latest_user_authored_message_at AS at FROM read_state
          WHERE session_id = ${sessionId}
        `;
        assert.deepStrictEqual(
          activity.map((row) => [row.user_id, row.agent_id]),
          [[member.userId, agentId]],
        );
        assert.isAtLeast(activity[0]!.at.getTime(), before);
        const message = `${path}/messages/${queued.body.messageId}`;
        assert.strictEqual(
          (yield* request(member.token, "GET", `${message}/attachments/0`)).body,
          "A",
        );
        assert.isTrue(empty((yield* request(owner.token, "GET", path)).body));
        assert.deepStrictEqual(yield* queueEvents(owner.userId), []);
        for (const [method, url, body] of [
          ["GET", `${message}/attachments/0`],
          ["PUT", message, { text: "overwrite" }],
          ["POST", `${message}/send`],
          ["DELETE", message],
        ] as const) {
          assert.strictEqual((yield* request(owner.token, method, url, body)).status, 404);
        }
        const sent = yield* request(member.token, "POST", `${message}/send`);
        assert.strictEqual(sent.status, 200);
        const later = yield* request(member.token, "POST", `${path}/messages`, { text: "later" });
        fake.state.emptyToken = true;
        yield* turnEnded(member.userId, fake.endTurn(sessionId));
        fake.state.emptyToken = false;
        assert.deepStrictEqual(fake.sent(sessionId), ["private until sent"]);
        const waiting = yield* request(member.token, "GET", path);
        assert.strictEqual(waiting.body.messages[0].messageId, later.body.messageId);
        assert.isFalse(waiting.body.held);
        yield* turnEnded(member.userId, fake.view(sessionId));
        yield* turnEnded(owner.userId, fake.view(sessionId));
        const writes = fake.received.filter((item) => item.sessionId === sessionId);
        assert.deepStrictEqual(
          writes.map((item) => item.messageId),
          [queued.body.messageId, later.body.messageId],
        );
        assert.strictEqual(writes[0]!.attachments[0]!.text, "A");
        const tokens = fake.issued.filter(
          ({ body }) => body.session === sessionId && body.author.id === member.userId,
        );
        assert.lengthOf(tokens, 3);
        assert.strictEqual(tokens[1]!.token, "");
        assert.deepStrictEqual(
          writes.map((item) => [item.authorization, item.author]),
          [
            [`Bearer ${tokens[0]!.token}`, undefined],
            [`Bearer ${tokens[2]!.token}`, undefined],
          ],
        );
      }),
    );

    it.effect("revocation blocks the old queue, including attachments, steering and retry", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const sql = yield* SqlClient.SqlClient;
        const { member, agentId, sessionId, path } = yield* sharedSession;
        const queued = yield* request(member.token, "POST", `${path}/messages`, {
          text: "unsent",
          attachments: [{ name: "a.txt", mediaType: "text/plain", data: "QQ==" }],
        });
        assert.strictEqual(queued.status, 201);
        const message = `${path}/messages/${queued.body.messageId}`;
        fake.state.refuseNext = { status: 503, code: "unavailable", reason: "wake_failed" };
        yield* turnEnded(member.userId, fake.endTurn(sessionId));
        const attempts = fake.state.attempts;
        const issued = fake.issued.length;
        yield* sql`DELETE FROM server_members WHERE agent_id = ${agentId} AND user_id = ${member.userId}`;
        assert.deepStrictEqual((yield* request(member.token, "GET", "/queue")).body.queues, []);
        for (const [method, url, body] of [
          ["GET", path],
          ["GET", `${message}/attachments/0`],
          ["POST", `${message}/send`],
          ["PUT", message, { text: "change" }],
          ["PUT", `${path}/order`, { messageIds: [queued.body.messageId] }],
          ["POST", `${path}/resume`],
          ["DELETE", message],
          ["POST", `${path}/messages`, { text: "try again" }],
        ] as const) {
          assert.strictEqual((yield* request(member.token, method, url, body)).status, 404, url);
        }
        yield* sql`UPDATE queue_sessions SET retry_at = now() WHERE session_id = ${sessionId}`;
        yield* dispatchDueFor(member.userId);
        assert.strictEqual(fake.issued.length, issued);
        assert.strictEqual(fake.state.attempts, attempts);
        assert.deepStrictEqual(fake.sent(sessionId), []);
      }),
    );

    it.effect(
      "sends the queue in order as each turn ends, with the queued id and attachments",
      () =>
        Effect.gen(function* () {
          const fake = yield* FakePaddock;
          const { userId, token } = yield* signIn;
          const sessionId = fake.addSession(userId);
          const first = yield* request(token, "POST", `/queue/${sessionId}/messages`, {
            text: "one",
            attachments: [
              { name: "a.txt", mediaType: "text/plain", data: Buffer.from("A").toString("base64") },
            ],
          });
          yield* request(token, "POST", `/queue/${sessionId}/messages`, { text: "two" });

          yield* turnEnded(userId, fake.view(sessionId));
          assert.deepStrictEqual(fake.sent(sessionId), []);

          yield* turnEnded(userId, fake.endTurn(sessionId));
          assert.deepStrictEqual(fake.sent(sessionId), ["one"]);
          const delivered = fake.received.find((message) => message.text === "one")!;
          assert.strictEqual(delivered.messageId, first.body.messageId);
          assert.deepStrictEqual(delivered.attachments, [
            { name: "a.txt", type: "text/plain", text: "A" },
          ]);
          const afterFirst = yield* request(token, "GET", `/queue/${sessionId}`);
          assert.deepStrictEqual(texts(afterFirst.body), ["two"]);

          yield* turnEnded(userId, fake.view(sessionId));
          assert.deepStrictEqual(fake.sent(sessionId), ["one"]);

          yield* turnEnded(userId, fake.endTurn(sessionId));
          assert.deepStrictEqual(fake.sent(sessionId), ["one", "two"]);
          const drained = yield* request(token, "GET", `/queue/${sessionId}`);
          assert.isTrue(empty(drained.body));
          const listed = yield* request(token, "GET", "/queue");
          assert.deepStrictEqual(listed.body.queues, []);
        }),
    );

    it.effect("a stopped turn holds the queue until resume", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { userId, token } = yield* signIn;
        const sessionId = fake.addSession(userId);
        yield* request(token, "POST", `/queue/${sessionId}/messages`, { text: "after stop" });

        yield* turnEnded(userId, fake.endTurn(sessionId, "stopped"));
        assert.deepStrictEqual(fake.sent(sessionId), []);
        const held = yield* request(token, "GET", `/queue/${sessionId}`);
        assert.strictEqual(held.body.held, true);
        assert.deepStrictEqual(texts(held.body), ["after stop"]);

        yield* turnEnded(userId, fake.view(sessionId));
        assert.deepStrictEqual(fake.sent(sessionId), []);

        const resumed = yield* request(token, "POST", `/queue/${sessionId}/resume`);
        assert.strictEqual(resumed.status, 200);
        assert.isTrue(empty(resumed.body));
        assert.deepStrictEqual(fake.sent(sessionId), ["after stop"]);
      }),
    );

    it.effect.each(["stopped", "failed", "interrupted", "killed"] as const)(
      "a completed notification turn cannot hide an earlier %s turn between scans",
      (outcome) =>
        Effect.gen(function* () {
          const fake = yield* FakePaddock;
          const { userId, token } = yield* signIn;
          const sessionId = fake.addSession(userId);
          const path = `/queue/${sessionId}`;
          yield* request(token, "POST", `${path}/messages`, { text: "needs review" });

          const ended = fake.endTurn(sessionId, outcome);
          if (outcome !== "killed") yield* notifyTurnEnd(userId, ended);
          fake.startTurn(sessionId);
          const completed = fake.endTurn(sessionId);
          yield* turnEnded(userId, completed);
          assert.deepStrictEqual(fake.sent(sessionId), []);
          const paused = yield* Queue.read(userId, sessionId);
          assert.isTrue(paused.held);
          assert.deepStrictEqual(texts(paused), ["needs review"]);

          yield* turnEnded(userId, completed);
          assert.deepStrictEqual(fake.sent(sessionId), []);
          const resumed = yield* request(token, "POST", `${path}/resume`);
          assert.isTrue(empty(resumed.body));
          assert.deepStrictEqual(fake.sent(sessionId), ["needs review"]);
        }),
    );

    it.effect("keeps input queued if the open turn stops during append and another finishes", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { userId, token } = yield* signIn;
        const sessionId = fake.addSession(userId);
        fake.endTurn(sessionId);
        fake.startTurn(sessionId);
        fake.sessions.get(sessionId)!.onHistory = () => {
          fake.endTurn(sessionId, "stopped");
          fake.startTurn(sessionId);
          fake.endTurn(sessionId);
        };
        const appended = yield* request(token, "POST", `/queue/${sessionId}/messages`, {
          text: "later",
        });
        assert.strictEqual(appended.status, 201);
        assert.deepStrictEqual(texts(appended.body.queue), ["later"]);
        assert.isTrue(appended.body.queue.held);
        assert.deepStrictEqual(fake.sent(sessionId), []);
      }),
    );

    it.effect.each(["resume", "append"] as const)(
      "an older scan cannot undo a user's %s",
      (action) =>
        Effect.gen(function* () {
          const fake = yield* FakePaddock;
          const { userId, token } = yield* signIn;
          const sessionId = fake.addSession(userId);
          const path = `/queue/${sessionId}`;
          yield* request(token, "POST", `${path}/messages`, { text: "first" });
          const stopped = fake.endTurn(sessionId, "stopped");
          fake.startTurn(sessionId);
          fake.endTurn(sessionId);
          const entered = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          fake.sessions.get(sessionId)!.onHistory = () => {
            entered.resolve();
            return release.promise;
          };
          const scan = yield* Queue.dispatch(userId, sessionId).pipe(Effect.forkChild);
          yield* Effect.promise(() => entered.promise);
          if (action === "resume") yield* request(token, "POST", `${path}/resume`);
          else yield* request(token, "POST", `${path}/messages`, { text: "second" });
          release.resolve();
          yield* Fiber.join(scan);
          yield* turnEnded(userId, stopped);
          yield* turnEnded(userId, stopped);
          assert.deepStrictEqual(fake.sent(sessionId), ["first"]);
          yield* turnEnded(userId, fake.endTurn(sessionId));
          assert.deepStrictEqual(
            fake.sent(sessionId),
            action === "resume" ? ["first"] : ["first", "second"],
          );
        }),
    );

    it.effect("a scheduled append cannot acknowledge a stop for an earlier queued message", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { userId, token } = yield* signIn;
        const sessionId = fake.addSession(userId);
        yield* request(token, "POST", `/queue/${sessionId}/messages`, { text: "user" });
        const stopped = fake.endTurn(sessionId, "stopped");
        yield* Queue.appendMessage(
          userId,
          sessionId,
          { messageId: newMessageId(), text: "scheduled", metadata: {} },
          stopped.summary.lastTurn!.id,
        );
        yield* dispatchDueFor(userId);
        assert.deepStrictEqual(fake.sent(sessionId), []);
        const paused = yield* Queue.read(userId, sessionId);
        assert.isTrue(paused.held);
        assert.deepStrictEqual(texts(paused), ["user", "scheduled"]);
      }),
    );

    it.effect("checks past missed wakes and a reconnect without replaying removed input", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const sql = yield* SqlClient.SqlClient;
        const { userId, token } = yield* signIn;
        const sessionId = fake.addSession(userId);
        const session = fake.sessions.get(sessionId)!;
        const path = `/queue/${sessionId}/messages`;
        const removed = yield* request(token, "POST", path, { text: "cancel" });
        yield* request(token, "POST", path, { text: "keep" });
        fake.endTurn(sessionId, "stopped");
        for (let i = 0; i < 4; i++) {
          fake.startTurn(sessionId);
          fake.endTurn(sessionId);
        }
        yield* request(token, "DELETE", `${path}/${removed.body.messageId}`);
        session.historyError = 503;
        yield* sql`UPDATE queue_sessions SET checked_at = now() - interval '2 minutes' WHERE session_id = ${sessionId}`;
        yield* dispatchDueFor(userId);
        assert.deepStrictEqual(fake.sent(sessionId), []);
        assert.isFalse((yield* Queue.read(userId, sessionId)).held);
        delete session.historyError;
        yield* turnEnded(userId, fake.view(sessionId));
        assert.isTrue((yield* Queue.read(userId, sessionId)).held);
        assert.deepStrictEqual(fake.sent(sessionId), []);
        yield* request(token, "POST", path, { text: "new" });
        assert.deepStrictEqual(fake.sent(sessionId), ["keep"]);
        yield* turnEnded(userId, fake.endTurn(sessionId));
        assert.deepStrictEqual(fake.sent(sessionId), ["keep", "new"]);
      }),
    );

    it.effect(
      "ignores old and duplicate stops before the queue, but waits for earlier accepted input",
      () =>
        Effect.gen(function* () {
          const fake = yield* FakePaddock;
          const { userId, token } = yield* signIn;
          const sessionId = fake.addSession(userId);
          const session = fake.sessions.get(sessionId)!;
          const stopped = fake.endTurn(sessionId, "stopped");
          fake.startTurn(sessionId);
          yield* request(token, "POST", `/queue/${sessionId}/messages`, { text: "follow up" });
          session.queued = 1;
          yield* turnEnded(userId, fake.endTurn(sessionId));
          yield* turnEnded(userId, stopped);
          assert.deepStrictEqual(fake.sent(sessionId), []);
          session.queued = 0;
          for (let i = 0; i < 34; i++) {
            fake.startTurn(sessionId);
            fake.endTurn(sessionId);
          }
          yield* notifyTurnEnd(userId, fake.view(sessionId), "child");
          yield* turnEnded(userId, stopped);
          yield* turnEnded(userId, stopped);
          assert.deepStrictEqual(fake.sent(sessionId), ["follow up"]);
          assert.isTrue(empty(yield* Queue.read(userId, sessionId)));
        }),
    );

    it.effect("a lost history boundary cannot authorize a send; the user can still resume", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { userId, token } = yield* signIn;
        const sessionId = fake.addSession(userId);
        fake.endTurn(sessionId);
        fake.startTurn(sessionId);
        yield* request(token, "POST", `/queue/${sessionId}/messages`, { text: "review" });
        const stopped = fake.endTurn(sessionId, "stopped");
        fake.startTurn(sessionId);
        fake.sessions.get(sessionId)!.historyStart = 2;
        yield* turnEnded(userId, fake.endTurn(sessionId));
        assert.deepStrictEqual(fake.sent(sessionId), []);
        assert.isTrue((yield* Queue.read(userId, sessionId)).held);
        yield* request(token, "POST", `/queue/${sessionId}/resume`);
        yield* turnEnded(userId, stopped);
        assert.deepStrictEqual(fake.sent(sessionId), ["review"]);
      }),
    );

    it.effect("a failed turn holds too; a new message resumes and the queue goes first", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { userId, token } = yield* signIn;
        const sessionId = fake.addSession(userId);
        yield* request(token, "POST", `/queue/${sessionId}/messages`, { text: "queued" });
        yield* turnEnded(userId, fake.endTurn(sessionId, "failed"));
        assert.strictEqual((yield* request(token, "GET", `/queue/${sessionId}`)).body.held, true);

        const appended = yield* request(token, "POST", `/queue/${sessionId}/messages`, {
          text: "new",
        });
        assert.strictEqual(appended.body.queue.held, false);
        assert.deepStrictEqual(texts(appended.body.queue), ["new"]);
        assert.deepStrictEqual(fake.sent(sessionId), ["queued"]);

        yield* turnEnded(userId, fake.endTurn(sessionId));
        assert.deepStrictEqual(fake.sent(sessionId), ["queued", "new"]);
      }),
    );

    it.effect("dispatch is idempotent: one send per message across racing dispatchers", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const sql = yield* SqlClient.SqlClient;
        const { userId, token } = yield* signIn;
        const sessionId = fake.addSession(userId);
        const first = yield* request(token, "POST", `/queue/${sessionId}/messages`, {
          text: "only once",
        });
        yield* request(token, "POST", `/queue/${sessionId}/messages`, { text: "later" });
        fake.endTurn(sessionId);
        yield* Effect.all(
          Array.from({ length: 5 }, () => Queue.dispatch(userId, sessionId)),
          { concurrency: "unbounded" },
        );
        assert.deepStrictEqual(fake.sent(sessionId), ["only once"]);

        fake.endTurn(sessionId);
        yield* sql`
          INSERT INTO queued_messages (message_id, user_id, session_id, position, text, metadata,
            claimed_until)
          VALUES (${first.body.messageId}, ${userId}, ${sessionId}, 0, 'only once', '{}'::jsonb,
            now() - interval '1 second')
        `;
        yield* Queue.dispatch(userId, sessionId);
        assert.deepStrictEqual(fake.sent(sessionId), ["only once", "later"]);
        assert.isTrue(empty((yield* request(token, "GET", `/queue/${sessionId}`)).body));

        fake.endTurn(sessionId);
        yield* sql`
          INSERT INTO queued_messages (message_id, user_id, session_id, position, text, metadata)
          VALUES (${first.body.messageId}, ${userId}, ${sessionId}, 0, 'edited after send',
            '{}'::jsonb)
        `;
        yield* Queue.dispatch(userId, sessionId);
        assert.deepStrictEqual(fake.sent(sessionId), ["only once", "later"]);
        assert.isTrue(empty((yield* request(token, "GET", `/queue/${sessionId}`)).body));
      }),
    );

    it.effect("a wake during a dispatch is not lost; idle queues are re-checked", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const sql = yield* SqlClient.SqlClient;
        const { userId, token } = yield* signIn;
        const sessionId = fake.addSession(userId);
        yield* request(token, "POST", `/queue/${sessionId}/messages`, { text: "missed" });
        yield* sql`
          UPDATE queue_sessions SET wake_seq = wake_seq + 1
          WHERE user_id = ${userId} AND session_id = ${sessionId}
        `;
        fake.endTurn(sessionId);
        yield* dispatchDueFor(userId);
        assert.deepStrictEqual(fake.sent(sessionId), ["missed"]);

        const quiet = fake.addSession(userId);
        yield* request(token, "POST", `/queue/${quiet}/messages`, { text: "late" });
        fake.endTurn(quiet);
        yield* dispatchDueFor(userId);
        assert.deepStrictEqual(fake.sent(quiet), []);
        yield* sql`
          UPDATE queue_sessions SET checked_at = now() - interval '2 minutes'
          WHERE user_id = ${userId} AND session_id = ${quiet}
        `;
        yield* dispatchDueFor(userId);
        assert.deepStrictEqual(fake.sent(quiet), ["late"]);
      }),
    );

    it.effect(
      "a transient refusal waits for Paddock's retry time; a turn end retries at once",
      () =>
        Effect.gen(function* () {
          const fake = yield* FakePaddock;
          const sql = yield* SqlClient.SqlClient;
          const { userId, token } = yield* signIn;
          const sessionId = fake.addSession(userId);
          yield* request(token, "POST", `/queue/${sessionId}/messages`, { text: "later" });
          const [row] = yield* sql<{ readonly retry_at: string }>`
            SELECT to_char((now() + interval '10 minutes') AT TIME ZONE 'UTC',
              'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS retry_at
          `;
          const retryAt = row?.retry_at ?? "";
          fake.state.refuseNext = {
            status: 503,
            code: "unavailable",
            reason: "wake_failed",
            details: { retryAt },
          };
          yield* turnEnded(userId, fake.endTurn(sessionId));
          assert.deepStrictEqual(fake.sent(sessionId), []);
          const backedOff = () =>
            sql<{ readonly failures: number; readonly waits: boolean }>`
            SELECT failures, COALESCE(retry_at >= ${retryAt}::timestamptz, false) AS waits
            FROM queue_sessions
            WHERE user_id = ${userId} AND session_id = ${sessionId}
          `;
          assert.deepStrictEqual(yield* backedOff(), [{ failures: 1, waits: true }]);
          yield* sql`
          UPDATE queue_sessions SET checked_at = now() - interval '2 minutes'
          WHERE user_id = ${userId} AND session_id = ${sessionId}
        `;
          yield* dispatchDueFor(userId);
          assert.deepStrictEqual(fake.sent(sessionId), []);

          yield* Queue.wake(userId, sessionId);
          yield* dispatchDueFor(userId);
          assert.deepStrictEqual(fake.sent(sessionId), ["later"]);
          assert.deepStrictEqual(yield* backedOff(), [{ failures: 0, waits: false }]);
          fake.state.refuseNext = {
            status: 429,
            code: "rate_limited",
            reason: "too_many_requests",
            retryAfterMs: 10 * 60_000,
          };
          yield* request(token, "POST", `/queue/${sessionId}/messages`, { text: "busy" });
          if (fake.state.refuseNext !== null) yield* turnEnded(userId, fake.endTurn(sessionId));
          assert.deepStrictEqual(fake.sent(sessionId), ["later"]);
          assert.deepStrictEqual(yield* backedOff(), [{ failures: 1, waits: true }]);
        }),
    );

    it.effect("revisions grow; resume after a send waits for that send's turn", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { userId, token } = yield* signIn;
        const sessionId = fake.addSession(userId);
        const appended = yield* request(token, "POST", `/queue/${sessionId}/messages`, {
          text: "after mine",
        });
        yield* turnEnded(userId, fake.endTurn(sessionId, "stopped"));
        const held = (yield* request(token, "GET", `/queue/${sessionId}`)).body;
        assert.isTrue(held.held);
        assert.isAbove(held.revision, appended.body.queue.revision);

        const resumed = yield* request(token, "POST", `/queue/${sessionId}/resume`, {
          afterSend: true,
        });
        assert.strictEqual(resumed.body.held, false);
        yield* dispatchDueFor(userId);
        assert.deepStrictEqual(fake.sent(sessionId), []);

        fake.startTurn(sessionId);
        yield* turnEnded(userId, fake.endTurn(sessionId));
        assert.deepStrictEqual(fake.sent(sessionId), ["after mine"]);

        const stale = yield* request(
          token,
          "PUT",
          `/queue/${sessionId}/messages/${appended.body.messageId}`,
          { text: "too late" },
        );
        assert.strictEqual(stale.status, 404);
      }),
    );

    it.effect("send now steers into the running turn; refusals hold, a gone session drops", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { userId, token } = yield* signIn;
        const sessionId = fake.addSession(userId);
        const steer = yield* request(token, "POST", `/queue/${sessionId}/messages`, {
          text: "steer me",
        });
        yield* request(token, "POST", `/queue/${sessionId}/messages`, { text: "wait" });
        const sentNow = yield* request(
          token,
          "POST",
          `/queue/${sessionId}/messages/${steer.body.messageId}/send`,
        );
        assert.strictEqual(sentNow.status, 200);
        assert.deepStrictEqual(texts(sentNow.body), ["wait"]);
        assert.deepStrictEqual(fake.sent(sessionId), ["steer me"]);

        fake.state.refuseNext = { status: 422, code: "invalid", reason: "bad_message" };
        yield* turnEnded(userId, fake.endTurn(sessionId));
        const refused = yield* request(token, "GET", `/queue/${sessionId}`);
        assert.strictEqual(refused.body.held, true);
        assert.deepStrictEqual(texts(refused.body), ["wait"]);
        assert.strictEqual(refused.body.messages[0].sending, false);

        const retried = yield* request(token, "POST", `/queue/${sessionId}/resume`);
        assert.isTrue(empty(retried.body));
        assert.deepStrictEqual(fake.sent(sessionId), ["steer me", "wait"]);

        const doomed = fake.addSession(userId);
        yield* request(token, "POST", `/queue/${doomed}/messages`, { text: "never" });
        fake.endTurn(doomed);
        fake.sessions.get(doomed)!.deleted = true;
        yield* turnEnded(userId, fake.view(doomed));
        assert.strictEqual((yield* request(token, "GET", `/queue/${doomed}`)).status, 404);
        const dropEvent = (yield* queueEvents(userId)).findLast(
          (event: any) => event.queue.sessionId === doomed,
        );
        assert.isTrue(empty(dropEvent.queue));
        assert.isAbove(dropEvent.queue.revision, 0);
        assert.deepStrictEqual(fake.sent(doomed), []);
      }),
    );
    it.effect("sends as the user; a signed-out user's queue waits without retries", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const sql = yield* SqlClient.SqlClient;
        const { userId, token } = yield* signIn;
        const sessionId = fake.addSession(userId);
        yield* request(token, "POST", `/queue/${sessionId}/messages`, { text: "as me" });
        yield* turnEnded(userId, fake.endTurn(sessionId));
        const mine = fake.received.find((message) => message.sessionId === sessionId);
        assert.strictEqual(JSON.parse(mine!.author!).id, userId);

        yield* request(token, "POST", `/queue/${sessionId}/messages`, { text: "later" });
        fake.state.refuseNext = { status: 401, code: "unauthorized", reason: "token_expired" };
        const before = fake.state.attempts;
        yield* turnEnded(userId, fake.endTurn(sessionId));
        assert.strictEqual(fake.state.attempts, before + 1);
        const waiting = yield* request(token, "GET", `/queue/${sessionId}`);
        assert.strictEqual(waiting.body.held, false);
        assert.deepStrictEqual(texts(waiting.body), ["later"]);
        assert.strictEqual(waiting.body.messages[0].sending, false);
        yield* dispatchDueFor(userId);
        assert.strictEqual(fake.state.attempts, before + 1);

        yield* sql`UPDATE users SET signed_out_at = now() WHERE user_id = ${userId}`;
        yield* turnEnded(userId, fake.view(sessionId));
        assert.strictEqual(fake.state.attempts, before + 1);

        yield* sql`UPDATE users SET signed_out_at = NULL WHERE user_id = ${userId}`;
        yield* turnEnded(userId, fake.view(sessionId));
        assert.deepStrictEqual(fake.sent(sessionId), ["as me", "later"]);
      }),
    );
  });
});
