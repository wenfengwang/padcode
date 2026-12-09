// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import { type Event, type EventFrame, Paddock, PaddockError } from "@paddockai/server";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { PaddockCredentials } from "../credentials.ts";
import { ApiError } from "../http.ts";
import { call, collect } from "../paddock.ts";
import * as Push from "../push/handler.ts";
import * as PushSenders from "../push/senders.ts";
import * as Search from "../search/indexer.ts";
import { type StreamContext, type StreamHandler, StreamHandlers } from "./handlers.ts";
import * as Titles from "./titles.ts";

export interface ConsumerOptions {
  readonly owner: string;
  readonly maxUsers: number;
  readonly maxStreams: number;
  readonly maxBackfills: number;
  readonly leaseTtl: Duration.Duration;
  readonly scanEvery: Duration.Duration;
  readonly agentsEvery: Duration.Duration;
  readonly retryCap: Duration.Duration;
  readonly handlerTimeout: Duration.Duration;
}

export const defaultOptions = (): ConsumerOptions => ({
  owner: `${NodeOS.hostname()}-${process.pid}-${NodeCrypto.randomBytes(4).toString("hex")}`,
  maxUsers: 200,
  maxStreams: 2000,
  maxBackfills: 8,
  leaseTtl: Duration.seconds(30),
  scanEvery: Duration.seconds(10),
  agentsEvery: Duration.seconds(15),
  retryCap: Duration.minutes(5),
  handlerTimeout: Duration.seconds(30),
});

const PADCODE_AGENTS = { app: "padcode" };
const HANDLER_ATTEMPTS = 3;

class LeaseLost extends Schema.TaggedError<LeaseLost>()("LeaseLost", {}) {}

class CredentialRejected extends Schema.TaggedError<CredentialRejected>()("CredentialRejected", {
  status: Schema.Number,
}) {}

class StreamFailed extends Schema.TaggedError<StreamFailed>()("StreamFailed", {
  error: Schema.Unknown,
}) {}

interface Lease {
  readonly userId: string;
  readonly owner: string;
  readonly fence: string;
}

const millis = (duration: Duration.Duration) => Duration.toMillis(duration);

const backoff = (cap: Duration.Duration) =>
  Schedule.min([Schedule.exponential(Duration.seconds(1)), Schedule.spaced(cap)]).pipe(
    Schedule.jittered,
  );

const describe = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

const isApiError = Schema.is(ApiError);
const isLeaseLost = Schema.is(LeaseLost);
const isCredentialRejected = Schema.is(CredentialRejected);

const isTransient = (error: unknown) =>
  (error instanceof Error && error.name === "SqlError") ||
  Cause.isTimeoutError(error) ||
  (isApiError(error) && (error.status >= 500 || error.status === 429));

const isCredentialError = (error: unknown) =>
  isCredentialRejected(error) ||
  (isApiError(error) && error.code === "no_paddock_credential") ||
  (PaddockError.is(error) && (error.status === 401 || error.status === 403));

const isGone = (error: unknown) =>
  (PaddockError.is(error) || isApiError(error)) && error.status === 404;

/**
 * Runs the stream handlers for every bound user. A user is consumed by one replica at a time: it
 * holds the user's `stream_leases` row, and every cursor write checks that row's owner and fence.
 * Failures push the row's expiry out (backoff shared by all replicas); a stop expires it at once.
 */
export const run = Effect.fn("Streams.run")(function* (options: ConsumerOptions) {
  const sql = yield* SqlClient.SqlClient;
  const credentials = yield* PaddockCredentials;
  const handlers = yield* StreamHandlers;
  const types = [...new Set(handlers.flatMap((handler) => handler.types))];
  const ttl = millis(options.leaseTtl);
  const cap = millis(options.retryCap);
  let streams = 0;

  const acquire = (userId: string) =>
    sql<{ readonly fence: string }>`
      INSERT INTO stream_leases (user_id, owner, fence, expires_at)
      VALUES (${userId}, ${options.owner}, 1, now() + ${ttl} * interval '1 millisecond')
      ON CONFLICT (user_id) DO UPDATE
        SET owner = EXCLUDED.owner, fence = stream_leases.fence + 1, expires_at = EXCLUDED.expires_at
        WHERE stream_leases.expires_at < now()
      RETURNING fence
    `.pipe(
      Effect.map(([row]) =>
        row === undefined
          ? undefined
          : ({ userId, owner: options.owner, fence: row.fence } satisfies Lease),
      ),
    );

  const held = (lease: Lease) =>
    sql`user_id = ${lease.userId} AND owner = ${lease.owner} AND fence = ${lease.fence}`;

  const renew = (lease: Lease) =>
    sql`
      UPDATE stream_leases SET expires_at = now() + ${ttl} * interval '1 millisecond'
      WHERE ${held(lease)} AND expires_at > now()
      RETURNING 1
    `.pipe(
      Effect.orDie,
      Effect.flatMap((rows) => (rows.length === 0 ? Effect.fail(new LeaseLost()) : Effect.void)),
    );

  const healthy = (lease: Lease) =>
    sql`UPDATE stream_leases SET failures = 0 WHERE ${held(lease)}`.pipe(Effect.orDie);

  const release = (lease: Lease) =>
    sql`UPDATE stream_leases SET expires_at = now() WHERE ${held(lease)}`.pipe(Effect.ignore);

  const postpone = (lease: Lease) =>
    sql`
      UPDATE stream_leases
      SET expires_at = now() + least(1000 * power(2, failures), ${cap}) * interval '1 millisecond',
          failures = failures + 1
      WHERE ${held(lease)}
    `.pipe(Effect.ignore);

  const loadCursor = (lease: Lease, agentId: string) =>
    sql<{ readonly seq: string }>`
      SELECT seq FROM stream_cursors WHERE user_id = ${lease.userId} AND agent_id = ${agentId}
    `.pipe(
      Effect.orDie,
      Effect.map(([row]) => (row === undefined ? undefined : Number(row.seq))),
    );

  const saveCursor = (lease: Lease, agentId: string, seq: number) =>
    sql`
      INSERT INTO stream_cursors (user_id, agent_id, seq)
      SELECT ${lease.userId}, ${agentId}, ${seq}
      WHERE EXISTS (
        SELECT 1 FROM stream_leases WHERE ${held(lease)} AND expires_at > now() FOR SHARE
      )
      ON CONFLICT (user_id, agent_id) DO UPDATE SET seq = EXCLUDED.seq
      RETURNING 1
    `.pipe(
      Effect.orDie,
      Effect.flatMap((rows) => (rows.length === 0 ? Effect.fail(new LeaseLost()) : Effect.void)),
    );

  const dropCursor = (lease: Lease, agentId: string) =>
    sql`
      DELETE FROM stream_cursors WHERE user_id = ${lease.userId} AND agent_id = ${agentId}
    `.pipe(Effect.orDie);

  const runHandler = (handler: StreamHandler, event: Event, context: StreamContext) =>
    handler.handle(event, context).pipe(
      Effect.timeout(options.handlerTimeout),
      Effect.retry({
        schedule: Schedule.exponential(Duration.millis(100)),
        times: HANDLER_ATTEMPTS - 1,
      }),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        const error = Cause.squash(cause);
        if (isTransient(error)) return Effect.fail(new StreamFailed({ error }));
        return Effect.logWarning("stream handler failed; event skipped", {
          handler: handler.name,
          userId: context.userId,
          agentId: context.agentId,
          seq: event.seq,
          type: event.type,
          cause: Cause.pretty(cause),
        });
      }),
    );

  const runHook = (
    handler: StreamHandler,
    userId: string,
    agentId: string | null,
    hook: Effect.Effect<void, Error>,
    retry: { readonly schedule: Schedule.Schedule<unknown, unknown>; readonly times?: number },
  ) =>
    hook.pipe(
      Effect.retry({ while: isTransient, ...retry }),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("stream handler hook failed", {
              handler: handler.name,
              userId,
              agentId,
              cause: Cause.pretty(cause),
            }),
      ),
    );

  const startAfter = Effect.fn("Streams.startAfter")(function* (
    lease: Lease,
    paddock: Paddock,
    agentId: string,
  ) {
    const stored = yield* loadCursor(lease, agentId);
    if (stored !== undefined) return stored;
    const agent = yield* call((signal) => paddock.agent(agentId).get({ signal }));
    const [row] = yield* sql<{ readonly fresh: boolean }>`
      SELECT ${agent.createdAt}::timestamptz >= bound_at AS fresh
      FROM users WHERE user_id = ${lease.userId}
    `.pipe(Effect.orDie);
    if (row?.fresh !== false) return 0;
    return yield* call(async (signal) => {
      const newest = paddock.agent(agentId).events.list({ before: "head", limit: 1 }, { signal });
      for await (const event of newest) return event.seq ?? 0;
      return 0;
    });
  });

  const backfills = Semaphore.makeUnsafe(options.maxBackfills);

  const startBackfills = (lease: Lease, context: StreamContext, until: number) =>
    Effect.forEach(
      handlers,
      (handler) =>
        handler.backfill === undefined
          ? Effect.void
          : runHook(
              handler,
              lease.userId,
              context.agentId,
              backfills.withPermits(1)(handler.backfill(context, until)),
              { schedule: backoff(options.retryCap) },
            ).pipe(Effect.forkChild),
      { discard: true },
    );

  const consumeAgent = (lease: Lease, base: Omit<StreamContext, "agentId">, agentId: string) => {
    const context: StreamContext = { ...base, agentId };
    let backfilling = false;
    const onFrame = (frame: EventFrame) => {
      if (frame.kind === "event" && frame.event.seq !== undefined) {
        const event = frame.event;
        const seq = frame.event.seq;
        return Effect.forEach(
          handlers.filter((handler) => handler.types.includes(event.type as never)),
          (handler) => runHandler(handler, event, context),
          { discard: true },
        ).pipe(Effect.andThen(saveCursor(lease, agentId, seq)));
      }
      if (frame.kind === "end" && frame.reason === "deleted") return dropCursor(lease, agentId);
      return Effect.void;
    };
    const attempt = Effect.gen(function* () {
      const after = yield* startAfter(lease, base.paddock, agentId).pipe(
        Effect.mapError((error) => new StreamFailed({ error })),
      );
      if (!backfilling) {
        backfilling = true;
        yield* startBackfills(lease, context, after);
      }
      yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          streams += 1;
          return base.paddock.agent(agentId).events.stream({ after, types });
        }),
        (events) =>
          Stream.fromAsyncIterable(events, (error) => new StreamFailed({ error })).pipe(
            Stream.runForEach(onFrame),
          ),
        (events) =>
          Effect.sync(() => {
            streams -= 1;
            events.close();
          }),
      );
    });
    return attempt.pipe(
      Effect.catchTags({
        StreamFailed: (failure) => {
          if (isCredentialError(failure.error)) {
            return Effect.fail(new CredentialRejected({ status: 401 }));
          }
          if (isGone(failure.error)) return dropCursor(lease, agentId);
          return Effect.logWarning("agent stream failed", {
            userId: lease.userId,
            agentId,
            error: describe(failure.error),
          }).pipe(Effect.andThen(Effect.fail(failure)));
        },
      }),
      Effect.retry({
        while: (error) => error._tag === "StreamFailed",
        schedule: backoff(options.retryCap),
      }),
      Effect.catchTags({ StreamFailed: Effect.die }),
    );
  };

  const consumeUser = Effect.fn("Streams.consumeUser")(function* (lease: Lease) {
    const renewal = yield* renew(lease).pipe(
      Effect.delay(Duration.millis(Math.floor(ttl / 3))),
      Effect.forever,
      Effect.forkScoped,
    );
    const credential = yield* credentials.forUser(lease.userId);
    const paddock = new Paddock({
      credential: Redacted.value(credential.credential),
      baseUrl: credential.baseUrl,
    });
    const project = paddock.project(credential.projectId);
    const base = { userId: lease.userId, projectId: credential.projectId, paddock };
    const agents = yield* FiberMap.make<string, void, LeaseLost | CredentialRejected>();
    let known: ReadonlySet<string> | undefined;

    const syncAgents = Effect.gen(function* () {
      const listed = yield* collect((signal) =>
        project.agents.list({ limit: 200, metadata: PADCODE_AGENTS }, { signal }),
      ).pipe(Effect.timeout(options.handlerTimeout));
      const ids = new Set(listed.map((agent) => agent.id));
      for (const id of known ?? []) {
        if (ids.has(id)) continue;
        yield* FiberMap.remove(agents, id);
        yield* dropCursor(lease, id);
      }
      const changed =
        known === undefined || known.size !== ids.size || [...ids].some((id) => !known?.has(id));
      for (const handler of handlers) {
        if (handler.agents === undefined || !changed) continue;
        yield* runHook(
          handler,
          lease.userId,
          null,
          handler.agents(base, ids).pipe(Effect.timeout(options.handlerTimeout)),
          { schedule: Schedule.exponential(Duration.millis(100)), times: HANDLER_ATTEMPTS - 1 },
        );
      }
      for (const id of ids) {
        yield* FiberMap.run(agents, id, consumeAgent(lease, base, id), { onlyIfMissing: true });
      }
      known = ids;
    });

    yield* syncAgents;
    yield* healthy(lease);
    const polling = syncAgents.pipe(
      Effect.delay(options.agentsEvery),
      Effect.catchIf(
        (error) => !isCredentialError(error),
        (error) =>
          Effect.logWarning("listing agents failed", {
            userId: lease.userId,
            error: describe(error),
          }),
      ),
      Effect.forever,
    );
    return yield* Effect.raceFirst(
      FiberMap.join(agents),
      Effect.raceFirst(polling, Fiber.join(renewal)),
    );
  }, Effect.scoped);

  const users = yield* FiberMap.make<string, void, never>();

  const startUser = (lease: Lease) =>
    FiberMap.run(
      users,
      lease.userId,
      consumeUser(lease).pipe(
        Effect.asVoid,
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
          const error = Cause.squash(cause);
          if (isLeaseLost(error)) {
            return Effect.logInfo("user stream lease lost", { userId: lease.userId });
          }
          const stop = isCredentialError(error)
            ? Effect.logInfo("user has no usable Paddock credential", { userId: lease.userId })
            : Effect.logWarning("user stream stopped", {
                userId: lease.userId,
                cause: Cause.pretty(cause),
              });
          return stop.pipe(Effect.andThen(postpone(lease)));
        }),
        Effect.ensuring(release(lease)),
      ),
    );

  let capped = false;
  const scan = Effect.gen(function* () {
    const running = yield* FiberMap.size(users);
    const full = running >= options.maxUsers || streams >= options.maxStreams;
    if (full !== capped) {
      capped = full;
      yield* Effect.logInfo(full ? "stream consumer at capacity" : "stream consumer has capacity", {
        users: running,
        streams,
      });
    }
    if (full) return;
    const candidates = yield* sql<{ readonly user_id: string }>`
      SELECT u.user_id FROM users u LEFT JOIN stream_leases l USING (user_id)
      WHERE l.user_id IS NULL OR l.expires_at < now()
      ORDER BY l.expires_at NULLS FIRST
      LIMIT ${options.maxUsers - running}
    `;
    for (const { user_id: userId } of candidates) {
      if (yield* FiberMap.has(users, userId)) continue;
      const lease = yield* acquire(userId).pipe(Effect.orElseSucceed(() => undefined));
      if (lease !== undefined) yield* startUser(lease);
    }
  });

  if (types.length === 0) return;
  yield* scan.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("stream scan failed", { cause: Cause.pretty(cause) }),
    ),
    Effect.repeat(Schedule.spaced(options.scanEvery)),
  );
});

export const layerHandlers = Layer.effect(StreamHandlers)(
  Effect.all([Titles.make, Push.make, Search.make]).pipe(
    Effect.map((handlers) => StreamHandlers.of(handlers)),
  ),
).pipe(Layer.provide(PushSenders.layer), Layer.provide(PushSenders.layerEndpoints));

export const layerWith = (options: ConsumerOptions) =>
  Layer.effectDiscard(
    run(options).pipe(
      Effect.tapCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logError("stream consumer stopped", { cause: Cause.pretty(cause) }),
      ),
      Effect.forkScoped,
    ),
  ).pipe(Layer.provide(layerHandlers));

export const layer = Layer.unwrap(Effect.sync(() => layerWith(defaultOptions())));
