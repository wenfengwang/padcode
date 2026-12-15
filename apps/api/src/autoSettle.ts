import type { Session } from "@paddockai/server";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { PR_URL_METADATA_KEY, PullRequestStatus } from "./contract/github.ts";
import { Settings } from "./contract/settings.ts";
import {
  AUTO_SETTLE_DISABLED_METADATA_KEY,
  TEXT_GENERATION_PURPOSE,
  UNSETTLED_METADATA_KEY,
} from "./contract/threads.ts";
import { PaddockCredentials } from "./credentials.ts";
import { ApiError } from "./http.ts";
import { call, collect, listPadcodeAgents, paddockFor, type UserPaddock } from "./paddock.ts";
import { LATEST_USER_MESSAGE_AT } from "./streams/userMessages.ts";

const DAY_MS = 24 * 60 * 60_000;
const SWEEP_EVERY = Duration.minutes(10);
const TICK = Duration.seconds(30);
const USERS_PER_TICK = 25;
const USER_CONCURRENCY = 4;
const MAX_LIST_AGENTS = 100;
const USER_SWEEP_TIMEOUT = Duration.minutes(2);

/** The user's auto-settle settings. */
export interface AutoSettleRules {
  readonly afterDays: number | null;
  readonly onMerge: boolean;
  readonly keepPullRequests: boolean;
}

/** The state of a thread's linked pull request, as the pull request tracker last read it. */
export interface LinkedPullRequest {
  readonly state: PullRequestStatus["state"];
  readonly closedAt: string | null;
}

type AutoSettleSession = Pick<Session, "createdAt" | "deleted" | "metadata" | "summary">;

const time = (value: unknown): number | null => {
  if (typeof value !== "string" || value.trim() === "") return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : at;
};

const lastTurnStartedAt = (session: AutoSettleSession) => {
  const startedAt = session.summary.lastTurn?.startedAt;
  return startedAt ? time(startedAt.occurredAt ?? startedAt.recordedAt) : null;
};

/** Whether a mark set at `at` still holds: no turn of the session started after it. */
const holdsSince = (session: AutoSettleSession, at: number | null) => {
  if (at === null) return false;
  const turnAt = lastTurnStartedAt(session);
  return turnAt === null || turnAt <= at;
};

const hasBackgroundWork = (session: AutoSettleSession) => {
  const { threads, tasks } = session.summary.background;
  return (
    (threads ?? []).some((group) => group.count > 0) ||
    (tasks ?? []).some((group) => group.count > 0)
  );
};

/**
 * When the user's auto-settle rules settle a thread, as its last activity; null to leave it. A
 * thread the user brought back stays until it runs again; a finished pull request settles a thread
 * whose user last acted before it finished, inactivity one idle for `afterDays` and not snoozed.
 */
export function autoSettleAt(input: {
  readonly session: AutoSettleSession;
  readonly rules: AutoSettleRules;
  readonly pullRequest: LinkedPullRequest | null;
  readonly nowMs: number;
}): string | null {
  const { session, rules, pullRequest, nowMs } = input;
  const { metadata, summary } = session;
  if (session.deleted || metadata.purpose === TEXT_GENERATION_PURPOSE) return null;
  if (time(metadata.archived) !== null || time(metadata.pinned) !== null) return null;
  if (time(metadata[AUTO_SETTLE_DISABLED_METADATA_KEY]) !== null) return null;
  if (
    summary.running ||
    summary.queued > 0 ||
    summary.pendingQuestions.length > 0 ||
    hasBackgroundWork(session)
  ) {
    return null;
  }
  const unsettledAt = time(metadata[UNSETTLED_METADATA_KEY]);
  if (holdsSince(session, time(metadata.settled))) return null;
  if (holdsSince(session, unsettledAt)) return null;

  const activityAt = time(summary.lastActivityAt) ?? time(session.createdAt);
  if (activityAt === null) return null;
  const turnAt = lastTurnStartedAt(session) ?? 0;
  const settleAt = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(Math.max(at, turnAt)));

  const finishedAt = pullRequest === null ? null : time(pullRequest.closedAt);
  const finished =
    pullRequest !== null &&
    (pullRequest.state === "closed" || (pullRequest.state === "merged" && rules.onMerge));
  const userAt = Math.max(
    time(session.createdAt) ?? 0,
    time(metadata[LATEST_USER_MESSAGE_AT]) ?? 0,
    unsettledAt ?? 0,
  );
  if (finished && finishedAt !== null && finishedAt >= userAt) return settleAt(activityAt);

  const snoozedUntil = time(metadata.snoozedUntil);
  if (snoozedUntil !== null && snoozedUntil > nowMs) return null;
  if (
    rules.keepPullRequests &&
    (pullRequest !== null || typeof metadata[PR_URL_METADATA_KEY] === "string")
  ) {
    return null;
  }
  if (rules.afterDays === null) return null;
  const inactiveSince = Math.max(activityAt, snoozedUntil ?? 0);
  return inactiveSince < nowMs - rules.afterDays * DAY_MS ? settleAt(inactiveSince) : null;
}

const decodeSettings = Schema.decodeUnknownEffect(Settings);
const isApiError = Schema.is(ApiError);
const decodeStatus = Schema.decodeUnknownOption(PullRequestStatus);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Settles the users' threads by their auto-settle settings. A user is swept every few minutes:
 * replicas claim users whose turn has come, so each user is swept by one at a time.
 */
export class AutoSettle extends Context.Service<
  AutoSettle,
  {
    /** Settles the user's threads the rules settle now; returns how many it settled. */
    readonly sweepUser: (userId: string) => Effect.Effect<number>;
    /** Claims the users due for a sweep and sweeps them. */
    readonly sweepDue: Effect.Effect<void, SqlError.SqlError>;
  }
>()("@t3tools/padcode-api/autoSettle") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const credentials = yield* PaddockCredentials;

  const readRules = Effect.fn("AutoSettle.readRules")(function* (userId: string) {
    const [row] = yield* sql<{ readonly settings: unknown }>`
      SELECT settings FROM user_settings WHERE user_id = ${userId}
    `;
    const settings = yield* decodeSettings(isObject(row?.settings) ? row.settings : {}).pipe(
      Effect.orDie,
    );
    return {
      afterDays: settings.sidebarAutoSettleAfterDays,
      onMerge: settings.sidebarAutoSettleOnMerge,
      keepPullRequests: settings.sidebarAutoSettleKeepPullRequests,
    } satisfies AutoSettleRules;
  });

  const readPullRequests = Effect.fn("AutoSettle.readPullRequests")(function* (userId: string) {
    const rows = yield* sql<{ readonly session_id: string; readonly status: unknown }>`
      SELECT session_id, status FROM github_pull_requests
      WHERE user_id = ${userId} AND status IS NOT NULL AND NOT missing
    `;
    const tracked = new Map<string, LinkedPullRequest>();
    for (const row of rows) {
      const status = decodeStatus(row.status);
      if (Option.isSome(status)) {
        tracked.set(row.session_id, {
          state: status.value.state,
          closedAt: status.value.closedAt,
        });
      }
    }
    return tracked;
  });

  const listSessions = Effect.fn("AutoSettle.listSessions")(function* (user: UserPaddock) {
    const agents = (yield* listPadcodeAgents(user)).map((agent) => agent.id);
    const pages = yield* Effect.forEach(Arr.chunksOf(agents, MAX_LIST_AGENTS), (batch) =>
      collect((signal) =>
        user.project.sessions.list({ agents: [...batch], limit: 200 }, { signal }),
      ),
    );
    return pages.flat() as ReadonlyArray<Session>;
  });

  const settle = Effect.fn("AutoSettle.settle")(function* (
    user: UserPaddock,
    sessionId: string,
    decide: (session: Session) => string | null,
  ) {
    const handle = user.paddock.session(sessionId);
    const current = yield* call((signal) => handle.get({ signal }));
    const settledAt = decide(current);
    if (settledAt === null) return false;
    yield* call((signal) =>
      handle.update({ metadata: { settled: settledAt, snoozedUntil: null } }, { signal }),
    );
    return true;
  });

  const sweepUser = Effect.fn("AutoSettle.sweepUser")(
    function* (userId: string) {
      const rules = yield* readRules(userId);
      if (rules.afterDays === null && !rules.onMerge) return 0;
      const user = yield* paddockFor(userId, null).pipe(
        Effect.provideService(PaddockCredentials, credentials),
      );
      const pullRequests = yield* readPullRequests(userId);
      const sessions = yield* listSessions(user);
      const nowMs = yield* Clock.currentTimeMillis;
      const decide = (session: Session) =>
        autoSettleAt({ session, rules, pullRequest: pullRequests.get(session.id) ?? null, nowMs });
      const due = sessions.filter((session) => decide(session) !== null);
      const settled = yield* Effect.forEach(due, (session) =>
        settle(user, session.id, decide).pipe(
          Effect.catch((error) =>
            Effect.logWarning("auto-settle could not settle a thread", {
              userId,
              sessionId: session.id,
              code: error.code,
            }).pipe(Effect.as(false)),
          ),
        ),
      );
      return settled.filter(Boolean).length;
    },
    (effect, userId) =>
      effect.pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
          const error = Cause.squash(cause);
          return isApiError(error) && error.code === "no_paddock_credential"
            ? Effect.succeed(0)
            : Effect.logWarning("auto-settle failed", { userId, cause: Cause.pretty(cause) }).pipe(
                Effect.as(0),
              );
        }),
      ),
  );

  const sweepDue = Effect.gen(function* () {
    const claimed = yield* sql<{ readonly user_id: string }>`
      UPDATE users
      SET auto_settle_at = now() + ${Duration.toMillis(SWEEP_EVERY)} * interval '1 millisecond'
      WHERE user_id IN (
        SELECT user_id FROM users
        WHERE signed_out_at IS NULL AND auto_settle_at <= now()
        ORDER BY auto_settle_at LIMIT ${USERS_PER_TICK}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING user_id
    `;
    yield* Effect.forEach(
      claimed,
      ({ user_id }) => sweepUser(user_id).pipe(Effect.timeout(USER_SWEEP_TIMEOUT), Effect.ignore),
      { concurrency: USER_CONCURRENCY, discard: true },
    );
  }).pipe(Effect.withSpan("AutoSettle.sweepDue"));

  return AutoSettle.of({ sweepUser, sweepDue });
});

export const layer = Layer.effect(AutoSettle, make);

/** Runs the sweep in the background. */
export const layerSweeper = Layer.effectDiscard(
  Effect.gen(function* () {
    const autoSettle = yield* AutoSettle;
    yield* autoSettle.sweepDue.pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) => Effect.logWarning("auto-settle sweep failed", { cause: Cause.pretty(cause) }),
      ),
      Effect.repeat(Schedule.spaced(TICK)),
      Effect.forkScoped,
    );
  }),
).pipe(Layer.provide(layer));
