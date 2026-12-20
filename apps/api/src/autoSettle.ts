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

import { linkedPullRequests, PullRequestStatus } from "./contract/github.ts";
import type { ReadState as SessionReadState } from "./contract/readState.ts";
import { Settings } from "./contract/settings.ts";
import { TEXT_GENERATION_PURPOSE } from "./contract/threads.ts";
import { PaddockCredentials } from "./credentials.ts";
import { isApiError } from "./http.ts";
import { collect, listPadcodeAgents, paddockFor, type UserPaddock } from "./paddock.ts";
import * as ReadState from "./readState.ts";
import { sessionAccess } from "./servers.ts";
import { sessionCreator } from "./sessionCreator.ts";
import { LATEST_USER_MESSAGE_AT } from "./streams/userMessages.ts";

const DAY_MS = 24 * 60 * 60_000;
const SWEEP_EVERY = Duration.minutes(10);
const TICK = Duration.seconds(30);
const USERS_PER_TICK = 25;
const USER_CONCURRENCY = 4;
const MAX_LIST_AGENTS = 100;
const USER_SWEEP_TIMEOUT = Duration.minutes(2);
const NO_PULL_REQUESTS: ReadonlyMap<string, TrackedPullRequest | null> = new Map();
const OWNER_LOOKUP_CONCURRENCY = 8;

/** The user's auto-settle settings. */
export interface AutoSettleRules {
  readonly afterDays: number | null;
  readonly onMerge: boolean;
  readonly keepPullRequests: boolean;
}

/**
 * When each rule began to apply to the user, in ms: the first sweep that found it on. Null while
 * the rule is off. A rule only acts on what happened after its clock started, so turning
 * auto-settle on (or the first sweep of a default user) settles nothing that was merely old.
 */
export interface AutoSettleClocks {
  readonly idleSince: number | null;
  readonly mergeSince: number | null;
}

/** A pull request the tracker follows for a thread, as it last read it; GitHub sets `closedAt` when it merges too. */
export interface TrackedPullRequest {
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

const earliest = (a: number | null, b: number | null) =>
  a === null ? b : b === null ? a : Math.min(a, b);

/**
 * The pull request whose ending can settle the thread, among the tracked ones it linked before
 * they finished: `wait` while one is unread, none while one is open, else the last to finish.
 * `tracked` holds the tracker's reads by metadata key, null for one not read yet.
 */
function finishedPullRequest(
  metadata: Readonly<Record<string, unknown>>,
  tracked: ReadonlyMap<string, TrackedPullRequest | null>,
): TrackedPullRequest | null | "wait" {
  let open = false;
  let latest: { readonly status: TrackedPullRequest; readonly at: number } | null = null;
  for (const link of linkedPullRequests(metadata)) {
    if (!tracked.has(link.key)) continue;
    const status = tracked.get(link.key) ?? null;
    if (status === null) return "wait";
    if (status.state === "open") {
      open = true;
      continue;
    }
    const at = time(status.closedAt);
    const linkedAt = time(link.linkedAt);
    if (at === null || linkedAt === null || at <= linkedAt) continue;
    if (latest === null || at > latest.at) latest = { status, at };
  }
  return open ? null : (latest?.status ?? null);
}

const hasBackgroundWork = (session: AutoSettleSession) => {
  const { threads, tasks } = session.summary.background;
  return (
    (threads ?? []).some((group) => group.count > 0) ||
    (tasks ?? []).some((group) => group.count > 0)
  );
};

/**
 * When the user's auto-settle rules settle a thread, as its last activity; null to leave it. A
 * thread the user brought back stays until it runs again; a pull request that finished after the
 * user last acted and after its rule's clock started settles it, inactivity one idle for
 * `afterDays` counted from no earlier than the inactivity clock, and not snoozed.
 */
export function autoSettleAt(input: {
  readonly session: AutoSettleSession;
  readonly readState: SessionReadState | undefined;
  readonly rules: AutoSettleRules;
  readonly clocks: AutoSettleClocks;
  readonly pullRequests: ReadonlyMap<string, TrackedPullRequest | null>;
  readonly nowMs: number;
}): string | null {
  const { session, readState, rules, clocks, nowMs } = input;
  const { metadata, summary } = session;
  if (session.deleted || metadata.purpose === TEXT_GENERATION_PURPOSE) return null;
  if (time(metadata.archived) !== null || time(readState?.pinnedAt) !== null) return null;
  if (time(readState?.autoSettleDisabledAt) !== null) return null;
  if (
    summary.running ||
    summary.queued > 0 ||
    summary.pendingQuestions.length > 0 ||
    hasBackgroundWork(session)
  ) {
    return null;
  }
  const pullRequest = finishedPullRequest(metadata, input.pullRequests);
  if (pullRequest === "wait") return null;
  const unsettledAt = time(readState?.unsettledAt);
  if (holdsSince(session, time(readState?.settledAt))) return null;
  if (holdsSince(session, unsettledAt)) return null;

  const activityAt = time(summary.lastActivityAt) ?? time(session.createdAt);
  if (activityAt === null) return null;
  const turnAt = lastTurnStartedAt(session) ?? 0;
  const settleAt = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(Math.max(at, turnAt)));

  const finishedAt = pullRequest === null ? null : time(pullRequest.closedAt);
  const ruleSince =
    pullRequest?.state === "merged"
      ? rules.onMerge
        ? clocks.mergeSince
        : null
      : pullRequest?.state === "closed"
        ? earliest(clocks.idleSince, clocks.mergeSince)
        : null;
  const userAt = Math.max(
    time(session.createdAt) ?? 0,
    time(metadata[LATEST_USER_MESSAGE_AT]) ?? 0,
    unsettledAt ?? 0,
  );
  if (finishedAt !== null && ruleSince !== null && finishedAt >= Math.max(userAt, ruleSince)) {
    return settleAt(activityAt);
  }

  const snoozedUntil = time(readState?.snoozedUntil);
  if (snoozedUntil !== null && snoozedUntil > nowMs) return null;
  if (rules.keepPullRequests && linkedPullRequests(metadata).length > 0) return null;
  if (rules.afterDays === null || clocks.idleSince === null) return null;
  const idleSince = Math.max(activityAt, snoozedUntil ?? 0);
  return Math.max(idleSince, clocks.idleSince) < nowMs - rules.afterDays * DAY_MS
    ? settleAt(idleSince)
    : null;
}

/**
 * Starts a rule's clock when the user turns the rule on and clears it when they turn it off, in
 * the transaction that saves their settings, so turning a rule on never counts time from before.
 */
export const recordRuleSwitches = Effect.fn("AutoSettle.recordRuleSwitches")(function* (
  userId: string,
  before: Settings,
  after: Settings,
) {
  const idleOn = after.sidebarAutoSettleAfterDays !== null;
  const mergeOn = after.sidebarAutoSettleOnMerge;
  const idleSwitched = (before.sidebarAutoSettleAfterDays !== null) !== idleOn;
  const mergeSwitched = before.sidebarAutoSettleOnMerge !== mergeOn;
  if (!idleSwitched && !mergeSwitched) return;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE users SET
      auto_settle_idle_since = CASE WHEN ${idleSwitched}
        THEN CASE WHEN ${idleOn} THEN now() END ELSE auto_settle_idle_since END,
      auto_settle_merge_since = CASE WHEN ${mergeSwitched}
        THEN CASE WHEN ${mergeOn} THEN now() END ELSE auto_settle_merge_since END
    WHERE user_id = ${userId}
  `;
});

const decodeSettings = Schema.decodeUnknownEffect(Settings);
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
    const rows = yield* sql<{
      readonly session_id: string;
      readonly pr_key: string;
      readonly status: unknown;
    }>`
      SELECT p.session_id, p.pr_key, p.status
      FROM github_pull_requests p JOIN github_accounts a USING (user_id)
      WHERE p.user_id = ${userId} AND NOT p.missing
        AND (p.status IS NOT NULL OR NOT a.needs_reconnect)
    `;
    const tracked = new Map<string, Map<string, TrackedPullRequest | null>>();
    for (const row of rows) {
      const status = Option.getOrNull(decodeStatus(row.status));
      const session = tracked.get(row.session_id) ?? new Map<string, TrackedPullRequest | null>();
      session.set(
        row.pr_key,
        status === null ? null : { state: status.state, closedAt: status.closedAt },
      );
      tracked.set(row.session_id, session);
    }
    return tracked;
  });

  const listSessions = Effect.fn("AutoSettle.listSessions")(function* (user: UserPaddock) {
    const agents = (yield* listPadcodeAgents(user).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    )).map((agent) => agent.id);
    const pages = yield* Effect.forEach(Arr.chunksOf(agents, MAX_LIST_AGENTS), (batch) =>
      collect((signal) =>
        user.project.sessions.list({ agents: [...batch], limit: 200 }, { signal }),
      ),
    );
    const owned = new Set(agents);
    return pages.flat().filter((session) => owned.has(session.agentId));
  });

  const settle = Effect.fn("AutoSettle.settle")(function* (
    userId: string,
    target: Session,
    decide: (session: Session, readState: SessionReadState | undefined) => string | null,
  ) {
    const { session, role } = yield* sessionAccess(userId, target.id, target.agentId).pipe(
      Effect.provideService(PaddockCredentials, credentials),
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.catchTags({ SqlError: Effect.die }),
    );
    if (role !== "owner") return false;
    return yield* ReadState.settle(userId, session.agentId, session.id, (readState) =>
      decide(session, readState),
    ).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);
  });

  const advanceClocks = Effect.fn("AutoSettle.advanceClocks")(function* (
    userId: string,
    rules: AutoSettleRules,
  ) {
    const [row] = yield* sql<{
      readonly idle_since: number | null;
      readonly merge_since: number | null;
    }>`
      UPDATE users SET
        auto_settle_idle_since = CASE WHEN ${rules.afterDays !== null}
          THEN COALESCE(auto_settle_idle_since, now()) ELSE auto_settle_idle_since END,
        auto_settle_merge_since = CASE WHEN ${rules.onMerge}
          THEN COALESCE(auto_settle_merge_since, now()) ELSE auto_settle_merge_since END
      WHERE user_id = ${userId}
      RETURNING (extract(epoch FROM auto_settle_idle_since) * 1000)::float8 AS idle_since,
        (extract(epoch FROM auto_settle_merge_since) * 1000)::float8 AS merge_since
    `;
    return {
      idleSince: rules.afterDays === null ? null : (row?.idle_since ?? null),
      mergeSince: rules.onMerge ? (row?.merge_since ?? null) : null,
    } satisfies AutoSettleClocks;
  });

  const creators = new Map<string, Map<string, string | null>>();
  const createdBy = Effect.fn("AutoSettle.createdBy")(function* (
    user: UserPaddock,
    known: Map<string, string | null>,
    sessionId: string,
  ) {
    const cached = known.get(sessionId);
    if (cached !== undefined) return cached;
    const creator = yield* sessionCreator(user, sessionId);
    if (creator !== undefined) known.set(sessionId, creator);
    return creator;
  });

  const knownCreators = (userId: string, sessions: ReadonlyArray<Session>) => {
    const known = creators.get(userId) ?? new Map<string, string | null>();
    const listed = new Set(sessions.map((session) => session.id));
    for (const sessionId of known.keys()) if (!listed.has(sessionId)) known.delete(sessionId);
    creators.set(userId, known);
    return known;
  };

  const sweepUser = Effect.fn("AutoSettle.sweepUser")(
    function* (userId: string) {
      const rules = yield* readRules(userId);
      const clocks = yield* advanceClocks(userId, rules);
      if (rules.afterDays === null && !rules.onMerge) return 0;
      const user = yield* paddockFor(userId, null).pipe(
        Effect.provideService(PaddockCredentials, credentials),
      );
      const pullRequests = yield* readPullRequests(userId);
      const sessions = yield* listSessions(user);
      const readStates = yield* ReadState.read(
        userId,
        sessions.map((session) => session.id),
      ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
      const nowMs = yield* Clock.currentTimeMillis;
      const decide = (session: Session, readState: SessionReadState | undefined) =>
        autoSettleAt({
          session,
          readState,
          rules,
          clocks,
          pullRequests: pullRequests.get(session.id) ?? NO_PULL_REQUESTS,
          nowMs,
        });
      const known = knownCreators(userId, sessions);
      const skip = (sessionId: string) => (error: { readonly code: string }) =>
        Effect.logWarning("auto-settle could not settle a thread", {
          userId,
          sessionId,
          code: error.code,
        }).pipe(Effect.as(false));
      const due = sessions.filter(
        (session) => decide(session, readStates.get(session.id)) !== null,
      );
      const owned = yield* Effect.forEach(
        due,
        (session) =>
          createdBy(user, known, session.id).pipe(
            Effect.map((creator) => creator === userId),
            Effect.catch(skip(session.id)),
          ),
        { concurrency: OWNER_LOOKUP_CONCURRENCY },
      );
      const settled = yield* Effect.forEach(
        due.filter((_, index) => owned[index]),
        (session) => settle(userId, session, decide).pipe(Effect.catch(skip(session.id))),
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
