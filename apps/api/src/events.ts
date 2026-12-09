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

import * as Auth from "./auth.ts";
import { type EventMessage, UserEvent } from "./contract/events.ts";
import { ApiError } from "./http.ts";

const CHANNEL = "padcode_user_events";
const RETENTION_DAYS = 7;
const HEARTBEAT = Duration.seconds(25);
const RECONNECT_MS = 3_000;
const PAGE = 500;

const encodeEvent = Schema.encodeEffect(Schema.fromJsonString(UserEvent));

/**
 * Appends `event` to the user's event log and wakes their `GET /events` streams on every replica.
 * Call it inside the transaction that makes the change: the event commits with it or not at all,
 * and subscribers see it only after the commit. Cursors are per user, start at 1 and have no gaps;
 * events stay at least `RETENTION_DAYS` days.
 */
export const publish = Effect.fn("Events.publish")(function* (userId: string, event: UserEvent) {
  const sql = yield* SqlClient.SqlClient;
  const encoded = yield* encodeEvent(event).pipe(Effect.orDie);
  yield* sql.withTransaction(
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
    }),
  );
});

/** Wakes this replica's event streams when a user's log grows, fed by Postgres `LISTEN`. */
export class EventHub extends Context.Service<
  EventHub,
  {
    readonly subscribe: (userId: string) => Effect.Effect<Queue.Dequeue<void>, never, Scope.Scope>;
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
    yield* Deferred.await(listening);

    return {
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

const badCursor = new ApiError({
  status: 400,
  code: "invalid_cursor",
  message: "Last-Event-ID and since must be a non-negative integer",
});

const message = (cursor: number, data: unknown) =>
  `id: ${cursor}\ndata: ${JSON.stringify(data)}\n\n`;

/**
 * `GET /events`: Server-Sent Events with the user's `UserEvent`s. Without a cursor the stream
 * starts at the current end of the log; with `Last-Event-ID` (or `?since=`) it first replays the
 * events after that cursor, or sends `resync` when they are no longer all kept. A comment line
 * every 25 s keeps proxies from closing an idle stream.
 */
const layerStream = (hub: EventHub["Service"]) =>
  HttpRouter.add(
    "GET",
    "/events",
    Effect.gen(function* () {
      const user = yield* Auth.CurrentUser;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const search = yield* HttpServerRequest.ParsedSearchParams;
      const sql = yield* SqlClient.SqlClient;

      const since = request.headers["last-event-id"] ?? search.since;
      if (since !== undefined && (typeof since !== "string" || !CURSOR.test(since))) {
        return yield* badCursor;
      }

      const body = Stream.unwrap(
        Effect.gen(function* () {
          const wakeups = yield* hub.subscribe(user.userId);
          const [bounds] = yield* sql<{
            readonly head: string | null;
            readonly oldest: string | null;
          }>`
          SELECT
            (SELECT seq FROM user_event_cursors WHERE user_id = ${user.userId}) AS head,
            (SELECT min(seq) FROM user_events WHERE user_id = ${user.userId}) AS oldest
        `;
          const head = Number(bounds?.head ?? 0);
          const oldest =
            bounds?.oldest === null || bounds === undefined ? head + 1 : Number(bounds.oldest);
          let last = since === undefined ? head : Number(since);

          const drain = Effect.gen(function* () {
            let out = "";
            while (true) {
              const rows = yield* sql<{ readonly seq: string; readonly event: unknown }>`
              SELECT seq, event FROM user_events
              WHERE user_id = ${user.userId} AND seq > ${last}
              ORDER BY seq LIMIT ${PAGE}
            `;
              for (const row of rows) {
                last = Number(row.seq);
                out += message(last, row.event);
              }
              if (rows.length < PAGE) return out;
            }
          });

          const covered = last <= head && last + 1 >= oldest;
          if (!covered) last = head;
          const opening = covered
            ? drain.pipe(
                Effect.map(
                  (backlog) =>
                    backlog + message(last, { type: "ready", cursor: last } satisfies EventMessage),
                ),
              )
            : Effect.succeed(
                message(head, { type: "resync", cursor: head } satisfies EventMessage),
              );

          const live = Stream.fromQueue(wakeups).pipe(
            Stream.mapEffect(() => drain),
            Stream.filter((chunk) => chunk.length > 0),
          );
          const heartbeat = Stream.tick(HEARTBEAT).pipe(Stream.map(() => ": keepalive\n\n"));
          return Stream.fromEffect(opening).pipe(
            Stream.map((chunk) => `retry: ${RECONNECT_MS}\n\n${chunk}`),
            Stream.concat(Stream.merge(live, heartbeat)),
          );
        }),
      );

      return HttpServerResponse.stream(Stream.encodeText(body), {
        contentType: "text/event-stream",
        headers: { "cache-control": "no-store", "x-accel-buffering": "no" },
      });
    }),
  ).pipe(Layer.provide(Auth.layerMiddleware));

export const layerRoutes = Layer.unwrap(
  Effect.gen(function* () {
    return layerStream(yield* EventHub);
  }),
).pipe(Layer.provide(layerHub));
