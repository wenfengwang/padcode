// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import { type Event, PaddockError, type Session, type SessionsUpdate } from "@paddockai/server";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { isApiError } from "../http.ts";
import { call, getSession, paddockFor, type UserPaddock } from "../paddock.ts";
import { listServers, serverAccess, sessionAccess } from "../servers.ts";
import * as Push from "../push/handler.ts";
import * as FollowUps from "../queue/handler.ts";
import * as ScheduledTasks from "../scheduledTasks/runner.ts";
import * as Search from "../search/indexer.ts";
import { type StreamContext, type StreamHandler, StreamHandlers } from "./handlers.ts";
import * as Titles from "./titles.ts";
import * as CreatedPullRequests from "./createdPullRequests.ts";
import * as UserMessages from "./userMessages.ts";

export interface ConsumerOptions {
  readonly owner: string;
  readonly maxUsers: number;
  readonly leaseTtl: Duration.Duration;
  readonly scanEvery: Duration.Duration;
  readonly agentsEvery: Duration.Duration;
  readonly retryCap: Duration.Duration;
  readonly retryEvery: Duration.Duration;
  readonly handlerTimeout: Duration.Duration;
}

export const defaultOptions = (): ConsumerOptions => ({
  owner: `${NodeOS.hostname()}-${process.pid}-${NodeCrypto.randomBytes(4).toString("hex")}`,
  maxUsers: 200,
  leaseTtl: Duration.seconds(30),
  scanEvery: Duration.seconds(10),
  agentsEvery: Duration.seconds(30),
  retryCap: Duration.minutes(5),
  retryEvery: Duration.seconds(1),
  handlerTimeout: Duration.seconds(30),
});

const HANDLER_ATTEMPTS = 3;
const EVENTS_PAGE = 200;
const RETRY_BATCH = 10;
const RETRY_IDLE = Duration.seconds(30);
const RETRY_PAUSE = Duration.seconds(5);
const MAX_DOUBLINGS = 20;

class LeaseLost extends Schema.TaggedError<LeaseLost>()("LeaseLost", {}) {}

class CredentialRejected extends Schema.TaggedError<CredentialRejected>()("CredentialRejected", {
  status: Schema.Number,
}) {}

class WatchRejected extends Schema.TaggedError<WatchRejected>()("WatchRejected", {}) {}

class AgentGone extends Schema.TaggedError<AgentGone>()("AgentGone", {}) {}

class StreamFailed extends Schema.TaggedError<StreamFailed>()("StreamFailed", {
  error: Schema.Unknown,
}) {}

interface SessionRef {
  readonly id: string;
  readonly agentId: string;
}

interface Lease {
  readonly userId: string;
  readonly owner: string;
  readonly fence: string;
}

const millis = (duration: Duration.Duration) => Duration.toMillis(duration);

const describe = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

const isLeaseLost = Schema.is(LeaseLost);
const isCredentialRejected = Schema.is(CredentialRejected);

const isTransient = (error: unknown): boolean =>
  (error instanceof Error && error.name === "SqlError") ||
  (error instanceof Error && error.cause !== undefined && isTransient(error.cause)) ||
  Cause.isTimeoutError(error) ||
  (isApiError(error) && (error.status >= 500 || error.status === 429));

const isCredentialError = (error: unknown): boolean =>
  isCredentialRejected(error) ||
  (error instanceof Error && error.cause !== undefined && isCredentialError(error.cause)) ||
  (isApiError(error) && error.code === "no_paddock_credential") ||
  (PaddockError.is(error) && (error.status === 401 || error.status === 403));

const isGone = (error: unknown) =>
  (PaddockError.is(error) || isApiError(error)) && error.status === 404;

const failed = (error: unknown) => new StreamFailed({ error });

const retryAtOf = (error: unknown): string | null =>
  isApiError(error) && error.retryAt !== undefined && !Number.isNaN(Date.parse(error.retryAt))
    ? error.retryAt
    : null;

const retryAfterOf = (error: unknown): number | null =>
  isApiError(error) && error.retryAfterMs !== undefined ? error.retryAfterMs : null;

const holdsBack = (error: unknown) =>
  retryAtOf(error) !== null || retryAfterOf(error) !== null || Cause.isTimeoutError(error);

const isRejectedCursor = (error: unknown) =>
  PaddockError.is(error) && (error.status === 400 || error.status === 410);

/**
 * Runs the stream handlers for every bound user. A user is consumed by one replica at a time: it
 * holds the user's `stream_leases` row, and every cursor write checks that row's owner and fence.
 * Failures push the row's expiry out (backoff shared by all replicas); a stop expires it at once.
 */
export const run = Effect.fn("Streams.run")(function* (options: ConsumerOptions) {
  const sql = yield* SqlClient.SqlClient;
  const handlers = yield* StreamHandlers;
  const eventTypes = [...new Set(handlers.flatMap((handler) => handler.types))];
  const ttl = millis(options.leaseTtl);
  const cap = millis(options.retryCap);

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

  const holding = (lease: Lease) =>
    sql`EXISTS (SELECT 1 FROM stream_leases WHERE ${held(lease)} AND expires_at > now() FOR SHARE)`;

  const checked = (rows: ReadonlyArray<unknown>) =>
    rows.length === 0 ? Effect.fail(new LeaseLost()) : Effect.void;

  const renew = (lease: Lease) =>
    sql`
      UPDATE stream_leases SET expires_at = now() + ${ttl} * interval '1 millisecond'
      WHERE ${held(lease)} AND expires_at > now()
        AND NOT EXISTS (
          SELECT 1 FROM users WHERE user_id = ${lease.userId} AND signed_out_at IS NOT NULL
        )
      RETURNING 1
    `.pipe(Effect.orDie, Effect.flatMap(checked));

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

  const loadWatch = (lease: Lease, agentId: string) =>
    sql<{ readonly cursor: string }>`
      SELECT cursor FROM stream_agent_watches
      WHERE user_id = ${lease.userId} AND agent_id = ${agentId}
    `.pipe(
      Effect.orDie,
      Effect.map(([row]) => row?.cursor),
    );

  const saveWatch = (lease: Lease, agentId: string, cursor: string) =>
    sql`
      INSERT INTO stream_agent_watches (user_id, agent_id, cursor)
      SELECT ${lease.userId}, ${agentId}, ${cursor} WHERE ${holding(lease)}
      ON CONFLICT (user_id, agent_id) DO UPDATE SET cursor = EXCLUDED.cursor
      RETURNING 1
    `.pipe(Effect.orDie, Effect.flatMap(checked));

  const loadCursor = (lease: Lease, sessionId: string) =>
    sql<{ readonly seq: string }>`
      SELECT seq FROM stream_cursors WHERE user_id = ${lease.userId} AND session_id = ${sessionId}
    `.pipe(
      Effect.orDie,
      Effect.map(([row]) => (row === undefined ? undefined : Number(row.seq))),
    );

  const saveCursor = (lease: Lease, session: SessionRef, seq: number) =>
    sql`
      INSERT INTO stream_cursors (user_id, session_id, agent_id, seq)
      SELECT ${lease.userId}, ${session.id}, ${session.agentId}, ${seq} WHERE ${holding(lease)}
      ON CONFLICT (user_id, session_id) DO UPDATE
        SET seq = EXCLUDED.seq, agent_id = EXCLUDED.agent_id
      RETURNING 1
    `.pipe(Effect.orDie, Effect.flatMap(checked));

  const clearWatch = (lease: Lease, agentId: string) =>
    sql`
      DELETE FROM stream_agent_watches WHERE user_id = ${lease.userId} AND agent_id = ${agentId} AND ${holding(lease)}
    `.pipe(Effect.orDie);

  const trackedAgents = (lease: Lease) =>
    sql<{ readonly agent_id: string }>`
      SELECT agent_id FROM stream_agent_watches WHERE user_id = ${lease.userId}
      UNION SELECT agent_id FROM stream_cursors
        WHERE user_id = ${lease.userId} AND agent_id IS NOT NULL
      UNION SELECT agent_id FROM stream_retries WHERE user_id = ${lease.userId}
    `.pipe(
      Effect.orDie,
      Effect.map((rows) => rows.map((row) => row.agent_id)),
    );

  const claimCursors = (lease: Lease, agentId: string, sessionIds: ReadonlyArray<string>) =>
    sql`
      UPDATE stream_cursors SET agent_id = ${agentId}
      WHERE user_id = ${lease.userId} AND agent_id IS NULL
        AND session_id = ANY(${sessionIds}::text[])
    `.pipe(Effect.orDie);

  const agentCursors = (lease: Lease, agentId: string) =>
    sql<{ readonly session_id: string }>`
      SELECT session_id FROM stream_cursors WHERE user_id = ${lease.userId} AND agent_id = ${agentId}
      UNION SELECT session_id FROM stream_retries
        WHERE user_id = ${lease.userId} AND agent_id = ${agentId}
    `.pipe(
      Effect.orDie,
      Effect.map((rows) => rows.map((row) => row.session_id)),
    );

  const dropCursor = (lease: Lease, sessionId: string) =>
    sql`
      DELETE FROM stream_cursors WHERE user_id = ${lease.userId} AND session_id = ${sessionId}
    `.pipe(Effect.orDie);

  const clearRetry = (lease: Lease, sessionId: string) =>
    sql`
      DELETE FROM stream_retries
      WHERE user_id = ${lease.userId} AND session_id = ${sessionId} AND ${holding(lease)}
    `.pipe(Effect.orDie);

  const postponeSession = (lease: Lease, session: SessionRef, error: unknown) =>
    sql<{ readonly attempts: number; readonly retry_at: string }>`
      INSERT INTO stream_retries
        (user_id, session_id, agent_id, attempts, retry_at, error, hinted)
      SELECT ${lease.userId}, ${session.id}, ${session.agentId}, 1,
        GREATEST(
          now() + least(1000, ${cap}) * interval '1 millisecond',
          ${retryAtOf(error)}::timestamptz,
          now() + ${retryAfterOf(error)}::float8 * interval '1 millisecond'
        ),
        ${describe(error)},
        ${holdsBack(error)}
      WHERE ${holding(lease)}
      ON CONFLICT (user_id, session_id) DO UPDATE SET
        agent_id = EXCLUDED.agent_id,
        attempts = stream_retries.attempts + 1,
        retry_at = GREATEST(
          now() + least(1000 * power(2, least(stream_retries.attempts, ${MAX_DOUBLINGS})), ${cap}) * interval '1 millisecond',
          ${retryAtOf(error)}::timestamptz,
          now() + ${retryAfterOf(error)}::float8 * interval '1 millisecond'
        ),
        error = EXCLUDED.error,
        hinted = EXCLUDED.hinted
      RETURNING attempts, retry_at::text
    `.pipe(
      Effect.orDie,
      Effect.tap(checked),
      Effect.flatMap(([row]) =>
        Effect.logWarning("session events postponed", {
          userId: lease.userId,
          sessionId: session.id,
          attempts: row?.attempts,
          retryAt: row?.retry_at,
          error: describe(error),
        }),
      ),
    );

  const heldBack = (lease: Lease, sessionId: string) =>
    sql`
      SELECT 1 FROM stream_retries
      WHERE user_id = ${lease.userId} AND session_id = ${sessionId} AND hinted
        AND retry_at > now()
    `.pipe(
      Effect.orDie,
      Effect.map((rows) => rows.length > 0),
    );

  const assertHeld = (lease: Lease) =>
    sql`SELECT 1 WHERE ${holding(lease)}`.pipe(Effect.orDie, Effect.flatMap(checked));

  const nextRetry = (lease: Lease) =>
    sql<{ readonly wait: number | null }>`
      SELECT (extract(epoch FROM min(retry_at) - now()) * 1000)::float8 AS wait
      FROM stream_retries WHERE user_id = ${lease.userId}
    `.pipe(
      Effect.orDie,
      Effect.map(([row]) => row?.wait ?? null),
    );

  const dueRetries = (lease: Lease) =>
    sql<{ readonly session_id: string; readonly agent_id: string }>`
      SELECT session_id, agent_id FROM stream_retries
      WHERE user_id = ${lease.userId} AND retry_at <= now()
      ORDER BY retry_at LIMIT ${RETRY_BATCH}
    `.pipe(Effect.orDie);

  const runStep = (
    handler: StreamHandler,
    step: Effect.Effect<void, Error>,
    detail: Record<string, unknown>,
  ) =>
    step.pipe(
      Effect.timeout(options.handlerTimeout),
      Effect.retry({
        schedule: Schedule.exponential(Duration.millis(100)),
        times: HANDLER_ATTEMPTS - 1,
        while: (error) => !Cause.isTimeoutError(error),
      }),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        const error = Cause.squash(cause);
        if (isTransient(error)) return Effect.fail(failed(error));
        return Effect.logWarning("stream handler failed; skipped", {
          handler: handler.name,
          ...detail,
          cause: Cause.pretty(cause),
        });
      }),
    );

  const consumeUser = Effect.fn("Streams.consumeUser")(function* (lease: Lease) {
    const renewal = yield* renew(lease).pipe(
      Effect.delay(Duration.millis(Math.floor(ttl / 3))),
      Effect.forever,
      Effect.forkScoped,
    );
    const user = yield* paddockFor(lease.userId, null);
    const base = { userId: lease.userId, projectId: user.projectId, paddock: user.paddock };
    const contextFor = (owner: UserPaddock, agentId: string): StreamContext => ({
      userId: lease.userId,
      agentId,
      projectId: owner.projectId,
      paddock: owner.paddock,
    });
    const [bound] = yield* sql<{ readonly bound_at: number }>`
      SELECT (extract(epoch FROM bound_at) * 1000)::float8 AS bound_at
      FROM users WHERE user_id = ${lease.userId}
    `.pipe(Effect.orDie);
    const boundAt = bound?.bound_at ?? 0;
    let known: ReadonlySet<string> | undefined;
    const watches = yield* FiberMap.make<string, void, LeaseLost | CredentialRejected>();
    let retained: ReadonlySet<string> | undefined;

    const serial = yield* Semaphore.make(1);
    const wake = yield* Queue.unbounded<void>();
    const resync = yield* Queue.unbounded<void>();

    const readEvents = Effect.fn("Streams.readEvents")(function* (
      session: SessionRef,
      context: StreamContext,
      shared: boolean,
    ) {
      let after = (yield* loadCursor(lease, session.id)) ?? 0;
      const events = context.paddock.session(session.id).events;
      while (true) {
        const page = yield* call(
          async (signal) =>
            await events.list({ after, types: eventTypes, limit: EVENTS_PAGE }, { signal }),
        ).pipe(Effect.timeout(options.handlerTimeout), Effect.mapError(failed));
        let since = boundAt;
        if (!shared) {
          const [membership] = yield* sql<{ joined_at: Date }>`
            SELECT joined_at FROM server_members WHERE user_id = ${lease.userId} AND agent_id = ${session.agentId}
          `.pipe(Effect.orDie);
          if (!membership) return;
          since = Math.max(since, membership.joined_at.getTime());
        }
        const start = after;
        for (const event of page.data) {
          const seq = event.seq;
          if (
            seq === undefined ||
            event.sessionId !== session.id ||
            event.agentId !== session.agentId
          )
            continue;
          const history = !(Date.parse(event.recordedAt) >= since);
          for (const handler of handlers) {
            const handle = handler.handle;
            if (handle === undefined || !handler.types.includes(event.type as never)) continue;
            if (handler.shared && !shared) continue;
            if (history && handler.history !== true) continue;
            yield* runStep(handler, handle(event as Event, context), {
              userId: lease.userId,
              sessionId: session.id,
              seq,
              type: event.type,
            });
          }
          yield* saveCursor(lease, session, seq);
          after = seq;
        }
        if (page.nextCursor === null || after === start) return;
      }
    });

    const deleted = Effect.fn("Streams.deleted")(function* (
      sessionId: string,
      context: StreamContext,
      shared: boolean,
    ) {
      for (const handler of handlers) {
        if (handler.deleted === undefined || (handler.shared && !shared)) continue;
        yield* runStep(handler, handler.deleted(sessionId, context), {
          userId: lease.userId,
          sessionId,
        });
      }
      yield* dropCursor(lease, sessionId);
      yield* clearRetry(lease, sessionId);
    });

    const confirmDeleted = Effect.fn("Streams.confirmDeleted")(function* (
      sessionId: string,
      agentId: string,
    ) {
      const tracked = yield* sql`
        SELECT 1 FROM stream_cursors WHERE user_id = ${lease.userId}
          AND agent_id = ${agentId} AND session_id = ${sessionId}
      `.pipe(Effect.orDie);
      if (!tracked.length) return;
      const { owner, role } = yield* serverAccess(lease.userId, agentId).pipe(
        Effect.timeout(options.handlerTimeout),
        Effect.mapError(failed),
      );
      const gone = yield* getSession(owner, sessionId).pipe(
        Effect.as(false),
        Effect.catchIf(isGone, () => Effect.succeed(true)),
        Effect.timeout(options.handlerTimeout),
        Effect.mapError(failed),
      );
      if (gone) yield* deleted(sessionId, contextFor(owner, agentId), role === "owner");
    });

    const consume = Effect.fn("Streams.consume")(
      function* (session: SessionRef, watched: boolean) {
        if (watched && (yield* heldBack(lease, session.id))) return;
        const read = Effect.gen(function* () {
          const access = yield* sessionAccess(lease.userId, session.id, session.agentId).pipe(
            Effect.timeout(options.handlerTimeout),
            Effect.mapError(failed),
          );
          yield* readEvents(
            session,
            contextFor(access.owner, session.agentId),
            access.role === "owner",
          );
        });
        yield* read.pipe(
          Effect.andThen(clearRetry(lease, session.id)),
          Effect.catchTags({
            StreamFailed: (failure) => {
              if (isGone(failure.error)) return clearRetry(lease, session.id);
              if (isTransient(failure.error) || isCredentialError(failure.error)) {
                return postponeSession(lease, session, failure.error).pipe(
                  Effect.andThen(Queue.offer(wake, undefined)),
                );
              }
              return Effect.logWarning("session events skipped", {
                userId: lease.userId,
                sessionId: session.id,
                error: describe(failure.error),
              }).pipe(Effect.andThen(clearRetry(lease, session.id)));
            },
          }),
        );
      },
      (effect) => serial.withPermits(1)(effect),
    );

    const retries = Effect.gen(function* () {
      const wait = yield* nextRetry(lease);
      if (wait === null) {
        yield* Queue.take(wake).pipe(
          Effect.timeoutOrElse({ duration: RETRY_IDLE, orElse: () => Effect.void }),
        );
      } else if (wait > 0) {
        yield* Queue.take(wake).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(Math.max(wait, millis(options.retryEvery))),
            orElse: () => Effect.void,
          }),
        );
      } else {
        yield* assertHeld(lease);
        for (const row of yield* dueRetries(lease)) {
          yield* consume({ id: row.session_id, agentId: row.agent_id }, false);
        }
      }
    }).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        const error = Cause.squash(cause);
        if (isLeaseLost(error) || isCredentialRejected(error)) return Effect.failCause(cause);
        return Effect.logWarning("session retries failed", {
          userId: lease.userId,
          cause: Cause.pretty(cause),
        }).pipe(Effect.andThen(Effect.sleep(RETRY_PAUSE)));
      }),
      Effect.forever,
    );

    const forget = Effect.fn("Streams.forget")(function* (agentId: string) {
      yield* sql`DELETE FROM stream_cursors WHERE user_id = ${lease.userId} AND agent_id = ${agentId} AND ${holding(lease)}`.pipe(
        Effect.orDie,
      );
      yield* sql`DELETE FROM stream_retries WHERE user_id = ${lease.userId} AND agent_id = ${agentId} AND ${holding(lease)}`.pipe(
        Effect.orDie,
      );
      yield* clearWatch(lease, agentId);
    });

    const syncAgents = Effect.gen(function* () {
      const { data, unavailableAgentIds } = yield* listServers(user).pipe(
        Effect.timeout(options.handlerTimeout),
        Effect.mapError(failed),
      );
      const ids = new Set(data.map(({ agent }) => agent.id));
      for (const id of known ?? []) {
        if (!ids.has(id)) yield* FiberMap.remove(watches, id);
      }
      known = ids;
      for (const { agent, role } of data) {
        yield* FiberMap.run(watches, agent.id, watchAgent(agent.id, role === "owner"), {
          onlyIfMissing: true,
        });
      }
      const keep = new Set([...ids, ...unavailableAgentIds]);
      if (retained && retained.size === keep.size && [...keep].every((id) => retained?.has(id)))
        return;
      for (const id of yield* trackedAgents(lease)) {
        if (keep.has(id)) continue;
        const [registration] = yield* sql<{ owner_id: string }>`
          SELECT owner_id FROM servers WHERE agent_id = ${id}
        `.pipe(Effect.orDie);
        if (registration?.owner_id === lease.userId) {
          // Losing the app marker stops the watch but does not delete the underlying server.
          const gone = yield* call((signal) => user.paddock.agent(id).get({ signal })).pipe(
            Effect.as(false),
            Effect.catchIf(isGone, () => Effect.succeed(true)),
            Effect.timeout(options.handlerTimeout),
            Effect.mapError(failed),
          );
          if (!gone) {
            keep.add(id);
            continue;
          }
          for (const sessionId of yield* agentCursors(lease, id)) {
            yield* deleted(sessionId, contextFor(user, id), true);
          }
        }
        yield* forget(id);
      }
      for (const handler of handlers) {
        if (handler.agents === undefined) continue;
        yield* runStep(handler, handler.agents(base, keep), { userId: lease.userId });
      }
      retained = keep;
    });

    const watchAgent = Effect.fn("Streams.watchAgent")(function* (
      agentId: string,
      shared: boolean,
    ) {
      let progressed = false;

      const onUpdate = Effect.fn("Streams.onUpdate")(function* (
        update: SessionsUpdate,
        context: StreamContext,
      ) {
        switch (update.kind) {
          case "session":
            if (update.session.agentId === agentId) yield* consume(update.session, true);
            break;
          case "sessionDeleted":
            if (update.agentId === agentId) {
              yield* serial.withPermits(1)(confirmDeleted(update.sessionId, agentId));
            }
            break;
          case "end":
            if (update.reason === "deleted") {
              yield* serial.withPermits(1)(
                Effect.gen(function* () {
                  for (const sessionId of yield* agentCursors(lease, agentId)) {
                    yield* deleted(sessionId, context, shared);
                  }
                }),
              );
              return yield* new AgentGone();
            }
            return yield* failed(new Error(`session watch ended: ${update.reason}`));
          default:
            break;
        }
        const cursor = "cursor" in update ? update.cursor : undefined;
        if (typeof cursor === "string") yield* saveWatch(lease, agentId, cursor);
      });

      const sweep = Effect.fn("Streams.sweep")(function* (listed: ReadonlyArray<Session>) {
        const ids = listed.map((session) => session.id);
        yield* claimCursors(lease, agentId, ids);
        for (const session of listed) yield* consume(session, true);
        const live = new Set(ids);
        yield* serial.withPermits(1)(
          Effect.gen(function* () {
            for (const sessionId of yield* agentCursors(lease, agentId)) {
              if (!live.has(sessionId)) yield* confirmDeleted(sessionId, agentId);
            }
          }),
        );
      });

      const attempt = Effect.gen(function* () {
        const { owner } = yield* serverAccess(lease.userId, agentId).pipe(
          Effect.timeout(options.handlerTimeout),
          Effect.mapError(failed),
        );
        const context = contextFor(owner, agentId);
        const sessions = owner.paddock.agent(agentId).sessions;
        const since = yield* loadWatch(lease, agentId);
        // A watch without `since` begins with every session; a cut before `synced` begins it anew.
        let listing: Array<Session> | null = since === undefined ? [] : null;
        const receive = Effect.fn("Streams.receive")(function* (update: SessionsUpdate) {
          if (listing !== null) {
            if (update.kind === "connection" && update.state === "reconnecting") listing = [];
            if (update.kind === "session") {
              if (update.session.agentId === agentId) listing.push(update.session);
              return;
            }
            if (update.kind === "synced") {
              const listed = listing;
              listing = null;
              yield* sweep(listed);
            }
          }
          yield* onUpdate(update, context);
        });
        return yield* Effect.acquireUseRelease(
          Effect.sync(() => sessions.watch(since === undefined ? {} : { since })),
          (watch) =>
            Stream.fromAsyncIterable(watch, (error) =>
              since !== undefined && isRejectedCursor(error) ? new WatchRejected() : failed(error),
            ).pipe(
              Stream.runForEach((update) =>
                receive(update).pipe(Effect.tap(() => Effect.sync(() => (progressed = true)))),
              ),
              Effect.andThen(Effect.fail(failed(new Error("session watch closed")))),
            ),
          (watch) => Effect.sync(() => watch.close()),
        );
      }).pipe(
        Effect.catchTags({
          WatchRejected: () =>
            Effect.logWarning("stored session watch cursor rejected; listing again", {
              userId: lease.userId,
              agentId,
            }).pipe(
              Effect.andThen(clearWatch(lease, agentId)),
              Effect.andThen(Effect.fail(failed(new Error("session watch cursor rejected")))),
            ),
        }),
      );

      let failures = 0;
      while (true) {
        progressed = false;
        const failure = yield* Effect.flip(attempt);
        if (
          failure._tag === "AgentGone" ||
          (failure._tag === "StreamFailed" && isGone(failure.error))
        ) {
          return yield* Queue.offer(resync, undefined);
        }
        if (failure._tag !== "StreamFailed") return yield* failure;
        if (shared && isCredentialError(failure.error)) {
          return yield* new CredentialRejected({ status: 401 });
        }
        if (progressed) failures = 0;
        yield* Effect.logWarning("session watch failed", {
          userId: lease.userId,
          agentId,
          error: describe(failure.error),
        });
        yield* Effect.sleep(Duration.millis(Math.min(1000 * 2 ** failures, cap)));
        failures += 1;
      }
    });

    const agents = Effect.gen(function* () {
      let failures = 0;
      while (true) {
        const failure = yield* serial
          .withPermits(1)(syncAgents)
          .pipe(
            Effect.andThen(healthy(lease)),
            Effect.as(undefined),
            Effect.catchTags({ StreamFailed: (failure) => Effect.succeed(failure) }),
          );
        if (failure === undefined) {
          failures = 0;
          yield* Queue.take(resync).pipe(
            Effect.timeoutOrElse({ duration: options.agentsEvery, orElse: () => Effect.void }),
          );
          continue;
        }
        if (isCredentialError(failure.error)) {
          return yield* new CredentialRejected({ status: 401 });
        }
        yield* Effect.logWarning("agent list failed", {
          userId: lease.userId,
          error: describe(failure.error),
        });
        yield* Effect.sleep(Duration.millis(Math.min(1000 * 2 ** failures, cap)));
        failures += 1;
      }
    });

    return yield* Effect.raceFirst(
      Effect.raceFirst(Effect.raceFirst(agents, FiberMap.join(watches)), retries),
      Fiber.join(renewal),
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
    const full = running >= options.maxUsers;
    if (full !== capped) {
      capped = full;
      yield* Effect.logInfo(full ? "stream consumer at capacity" : "stream consumer has capacity", {
        users: running,
      });
    }
    if (full) return;
    const candidates = yield* sql<{ readonly user_id: string }>`
      SELECT u.user_id FROM users u LEFT JOIN stream_leases l USING (user_id)
      WHERE (l.user_id IS NULL OR l.expires_at < now()) AND u.signed_out_at IS NULL
      ORDER BY l.expires_at NULLS FIRST
      LIMIT ${options.maxUsers - running}
    `;
    for (const { user_id: userId } of candidates) {
      if (yield* FiberMap.has(users, userId)) continue;
      const lease = yield* acquire(userId).pipe(Effect.orElseSucceed(() => undefined));
      if (lease !== undefined) yield* startUser(lease);
    }
  });

  if (handlers.length === 0) return;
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
  Effect.all([
    Titles.make,
    UserMessages.make,
    UserMessages.personal,
    Push.make,
    Search.make,
    FollowUps.make,
    CreatedPullRequests.make,
    ScheduledTasks.make,
  ]).pipe(Effect.map((handlers) => StreamHandlers.of(handlers))),
);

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
