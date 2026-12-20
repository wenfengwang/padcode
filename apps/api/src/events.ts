import * as PgClient from "@effect/sql-pg/PgClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as Auth from "./auth.ts";
import { ApiConfig } from "./config.ts";
import { type EventMessage, UserEvent } from "./contract/events.ts";
import { PaddockCredentials } from "./credentials.ts";
import { ApiError } from "./http.ts";
import { notFound } from "./paddock.ts";
import { serverAccess, sessionAccess } from "./servers.ts";
import * as Store from "./store.ts";

const CHANNEL = "padcode_user_events";
const RETENTION_DAYS = 7;
const HEARTBEAT = Duration.seconds(25);
const RECONNECT_MS = 3_000;
const PAGE = 100;
const MAX_DELIVERY_CHECKS = 8;
const DELIVERY_TIMEOUT = Duration.seconds(2);
const MAX_STREAMS_PER_USER = 16;
const LISTEN_TIMEOUT = Duration.seconds(10);

const encodeEvent = Schema.encodeEffect(Schema.fromJsonString(UserEvent));

/**
 * Appends `event` to the user's event log and wakes their `GET /events` streams on every replica,
 * returning the event's cursor. Call it inside the transaction that makes the change: the event
 * commits with it or not at all, and subscribers see it only after the commit. Cursors are per
 * user, start at 1 and have no gaps; events stay at least `RETENTION_DAYS` days.
 */
export const publish = Effect.fn("Events.publish")(function* (userId: string, event: UserEvent) {
  const sql = yield* SqlClient.SqlClient;
  const encoded = yield* encodeEvent(event).pipe(Effect.orDie);
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [row] = yield* sql<{ readonly seq: string }>`
        INSERT INTO user_event_cursors (user_id, seq) VALUES (${userId}, 1)
        ON CONFLICT (user_id) DO UPDATE SET seq = user_event_cursors.seq + 1
        RETURNING seq
      `;
      yield* sql`
        INSERT INTO user_events (user_id, seq, event)
        VALUES (${userId}, ${row?.seq}, ${encoded}::jsonb)
      `;
      yield* sql`
        DELETE FROM user_events
        WHERE user_id = ${userId} AND created_at < now() - ${RETENTION_DAYS} * interval '1 day'
      `;
      yield* sql`SELECT pg_notify(${CHANNEL}, ${userId})`;
      return Number(row?.seq);
    }),
  );
});

export class EventHub extends Context.Service<
  EventHub,
  {
    readonly streams: (userId: string) => number;
    readonly subscribe: (userId: string) => Effect.Effect<Queue.Queue<void>, never, Scope.Scope>;
  }
>()("@t3tools/padcode-api/events/EventHub") {}

export const layerHub = Layer.effect(EventHub)(
  Effect.gen(function* () {
    const pg = yield* PgClient.PgClient;
    const subscribers = new Map<string, Set<Queue.Queue<void>>>();
    const wake = (queues: Iterable<Queue.Queue<void>>) => {
      for (const queue of queues) Queue.offerUnsafe(queue, undefined);
    };
    const listening = yield* Deferred.make<void>();
    const listen = Effect.gen(function* () {
      const notifications = yield* pg.listen(CHANNEL);
      yield* Deferred.succeed(listening, undefined);
      for (const queues of subscribers.values()) wake(queues);
      return yield* Effect.forever(
        Queue.take(notifications).pipe(
          Effect.map(({ payload }) => {
            const queues = subscribers.get(payload);
            if (queues !== undefined) wake(queues);
          }),
        ),
      );
    }).pipe(Effect.scoped);
    yield* listen.pipe(
      Effect.tapCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("event listener stopped", cause),
      ),
      Effect.retry(Schedule.spaced(Duration.seconds(1))),
      Effect.forkScoped,
    );
    yield* Deferred.await(listening).pipe(
      Effect.timeoutOrElse({
        duration: LISTEN_TIMEOUT,
        orElse: () => Effect.die(new Error(`Could not LISTEN on ${CHANNEL}`)),
      }),
    );

    return {
      streams: (userId: string) => subscribers.get(userId)?.size ?? 0,
      subscribe: Effect.fn("EventHub.subscribe")(function* (userId: string) {
        return yield* Effect.acquireRelease(
          Effect.gen(function* () {
            const queue = yield* Queue.sliding<void>(1);
            const queues = subscribers.get(userId) ?? new Set();
            queues.add(queue);
            subscribers.set(userId, queues);
            return queue;
          }),
          (queue) =>
            Effect.sync(() => {
              const queues = subscribers.get(userId);
              queues?.delete(queue);
              if (queues?.size === 0) subscribers.delete(userId);
            }),
        );
      }),
    };
  }),
);

const CURSOR = /^\d{1,15}$/;

const message = (cursor: number, data: unknown) =>
  `id: ${cursor}\ndata: ${JSON.stringify(data)}\n\n`;

interface Page {
  readonly head: string;
  readonly seq: string | null;
  readonly event: UserEvent;
}

// A reconnect must not put access changes behind a long chain of upstream reads. If the
// whole page cannot be verified within one budget, clients reload the current projections.
const canDeliver = Effect.fn("Events.canDeliver")(
  function* (userId: string, events: ReadonlyArray<Page>) {
    const sql = yield* SqlClient.SqlClient;
    const checks: Array<
      Effect.Effect<unknown, ApiError | SqlError.SqlError, SqlClient.SqlClient | PaddockCredentials>
    > = [];
    for (const { event } of events) {
      switch (event.type) {
        case "readState.changed":
          checks.push(sessionAccess(userId, event.readState.sessionId));
          break;
        case "queue.changed":
          checks.push(sessionAccess(userId, event.queue.sessionId));
          break;
        case "github.pr.status": {
          const { agentId, sessionId, key, url } = event.pullRequest;
          checks.push(
            Effect.gen(function* () {
              const { role } = yield* sessionAccess(userId, sessionId, agentId);
              if (role !== "owner") return yield* notFound;
              const rows = yield* sql`
              SELECT 1 FROM github_pull_requests p JOIN github_accounts a USING (user_id)
              WHERE p.user_id = ${userId} AND p.agent_id = ${agentId} AND p.session_id = ${sessionId}
                AND p.pr_key = ${key} AND p.url = ${url} AND NOT p.missing
            `;
              if (!rows.length) return yield* notFound;
            }),
          );
          break;
        }
        case "github.pr.removed":
          checks.push(
            Effect.gen(function* () {
              if ((yield* sessionAccess(userId, event.sessionId)).role !== "owner")
                return yield* notFound;
            }),
          );
          break;
        case "scheduledTasks.changed":
          if (checks.length + event.list.tasks.length > MAX_DELIVERY_CHECKS) return false;
          for (const { agentId, sessionId } of event.list.tasks) {
            checks.push(
              sessionId === null
                ? serverAccess(userId, agentId)
                : sessionAccess(userId, sessionId, agentId),
            );
          }
          break;
        case "scheduledTasks.run":
          checks.push(
            Effect.gen(function* () {
              const [task] = yield* sql<{ agent_id: string; session_id: string | null }>`
              SELECT agent_id, session_id FROM scheduled_tasks WHERE user_id = ${userId} AND task_id = ${event.run.id}
            `;
              if (!task) return yield* notFound;
              if (task.session_id === null) yield* serverAccess(userId, task.agent_id);
              else yield* sessionAccess(userId, task.session_id, task.agent_id);
            }),
          );
          break;
      }
      if (checks.length > MAX_DELIVERY_CHECKS) return false;
    }
    if (!checks.length) return true;
    if (events.some(({ event }) => event.type === "servers.changed")) return false;
    yield* Effect.all(checks, { concurrency: 4, discard: true });
    return true;
  },
  Effect.timeout(DELIVERY_TIMEOUT),
  Effect.orElseSucceed(() => false),
);

const layerStream = (hub: EventHub["Service"]) =>
  HttpRouter.add(
    "GET",
    "/events",
    Effect.gen(function* () {
      const user = yield* Auth.CurrentUser;
      const config = yield* ApiConfig;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const access = yield* Effect.context<SqlClient.SqlClient | PaddockCredentials>();
      const search = yield* HttpServerRequest.ParsedSearchParams;
      const sql = yield* SqlClient.SqlClient;

      const since = request.headers["last-event-id"] ?? search.since;
      if (since !== undefined && (typeof since !== "string" || !CURSOR.test(since))) {
        return yield* new ApiError({
          status: 400,
          code: "invalid_cursor",
          message: "Last-Event-ID and since must be a non-negative integer",
        });
      }
      if (hub.streams(user.userId) >= MAX_STREAMS_PER_USER) {
        return yield* new ApiError({
          status: 429,
          code: "too_many_streams",
          message: "Too many open event streams",
        });
      }
      const token = Auth.requestCredential(config, request)?.token ?? "";
      const signedIn = Store.sessionUser(token).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.map((session) => session?.userId === user.userId),
      );

      const body = Stream.unwrap(
        Effect.gen(function* () {
          const wakeups = yield* hub.subscribe(user.userId);
          let last = 0;
          let resynced = false;

          const resync = (head: number) => {
            last = head;
            resynced = true;
            return message(head, { type: "resync", cursor: head } satisfies EventMessage);
          };

          const drain = Effect.gen(function* () {
            const rows = yield* sql<Page>`
              SELECT c.seq AS head, e.seq, e.event
              FROM user_event_cursors c
              LEFT JOIN LATERAL (
                SELECT seq, event FROM user_events
                WHERE user_id = c.user_id AND seq > ${last} AND c.seq <= ${last + PAGE}
                ORDER BY seq LIMIT ${PAGE}
              ) e ON true
              WHERE c.user_id = ${user.userId}
            `;
            const head = Number(rows[0]?.head ?? 0);
            const events = rows.filter((row) => row.seq !== null);
            if (events.length !== head - last) return resync(head);
            if (!(yield* canDeliver(user.userId, events).pipe(Effect.provide(access))))
              return resync(head);
            let out = "";
            for (const row of events) {
              const seq = Number(row.seq);
              if (seq !== last + 1) return resync(head);
              last = seq;
              out += message(seq, row.event);
            }
            return out;
          });

          const opening = Effect.gen(function* () {
            if (since !== undefined) {
              last = Number(since);
              const backlog = yield* drain;
              if (resynced) return backlog;
              return (
                backlog + message(last, { type: "ready", cursor: last } satisfies EventMessage)
              );
            }
            const [row] = yield* sql<{ readonly seq: string }>`
              SELECT seq FROM user_event_cursors WHERE user_id = ${user.userId}
            `;
            last = Number(row?.seq ?? 0);
            return message(last, { type: "ready", cursor: last } satisfies EventMessage);
          });

          const ticks = Stream.tick(HEARTBEAT).pipe(Stream.drop(1), Stream.as("tick" as const));
          const live = Stream.merge(
            Stream.fromQueue(wakeups).pipe(Stream.as("wake" as const)),
            ticks,
          ).pipe(
            Stream.mapEffect((signal) =>
              Effect.gen(function* () {
                if (signal === "tick" && !(yield* signedIn)) return undefined;
                const chunk = yield* drain;
                return chunk === "" && signal === "tick" ? ": keepalive\n\n" : chunk;
              }),
            ),
            Stream.takeWhile((chunk) => chunk !== undefined),
            Stream.filter((chunk) => chunk !== ""),
          );
          return Stream.fromEffect(opening).pipe(
            Stream.map((chunk) => `retry: ${RECONNECT_MS}\n\n${chunk}`),
            Stream.concat(live),
          );
        }),
      );

      return HttpServerResponse.stream(Stream.encodeText(body), {
        contentType: "text/event-stream",
        headers: { "cache-control": "no-store", "x-accel-buffering": "no" },
      });
    }),
  ).pipe(Layer.provide(Auth.layerMiddleware));

/**
 * `GET /events`: Server-Sent Events carrying the user's `UserEvent`s, see `contract/events.ts`.
 * Every 25 s the stream checks that the session is still valid (ending the stream otherwise),
 * re-reads the log as a backstop for lost notifications, and sends a comment line if idle.
 */
export const layerRoutes = Layer.unwrap(
  Effect.gen(function* () {
    return layerStream(yield* EventHub);
  }),
).pipe(Layer.provide(layerHub));
