import type { Session } from "@paddockai/server";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { CurrentUser } from "../auth.ts";
import type { GitHubConfig } from "../config.ts";
import { PR_URL_METADATA_KEY, PullRequestStatus, parsePullRequestUrl } from "../contract/github.ts";
import * as Events from "../events.ts";
import { collect, listPadcodeAgents, userPaddock } from "../paddock.ts";
import { markNeedsReconnect, readAccount } from "./accounts.ts";
import { GitHubApi } from "./api.ts";
import { isDue, retryDelay, statusChanged, SWEEP_INTERVAL_MS } from "./cadence.ts";

const USERS_PER_SWEEP = 25;
const USER_CONCURRENCY = 4;
const READ_CONCURRENCY = 4;
const TICK = Duration.seconds(15);

const decodeStatus = Schema.decodeUnknownOption(PullRequestStatus);
const encodeStatus = Schema.encodeEffect(Schema.fromJsonString(PullRequestStatus));

interface Link {
  readonly sessionId: string;
  readonly agentId: string;
  readonly url: string;
}

interface Row {
  readonly session_id: string;
  readonly url: string;
  readonly status: unknown;
  readonly missing: boolean;
  readonly read_at: Date | null;
  readonly failures: number;
  readonly retry_at: Date | null;
}

/**
 * The user's threads linked to a pull request: Padcode sessions whose `metadata.prUrl` is a
 * github.com pull request URL. Read from each agent's session list (pin: no project-level list or
 * metadata-presence filter yet).
 */
const linkedSessions = Effect.gen(function* () {
  const user = yield* userPaddock;
  const agents = yield* listPadcodeAgents(user);
  const perAgent = yield* Effect.forEach(
    agents,
    (agent) =>
      collect((signal) => user.paddock.agent(agent.id).sessions.list({ limit: 200 }, { signal })),
    { concurrency: READ_CONCURRENCY },
  );
  const links: Array<Link> = [];
  for (const session of perAgent.flat() as ReadonlyArray<Session>) {
    const url = session.metadata[PR_URL_METADATA_KEY];
    if (session.deleted || parsePullRequestUrl(url) === undefined) continue;
    links.push({ sessionId: session.id, agentId: session.agentId, url: String(url).trim() });
  }
  return links;
});

const storeLinks = Effect.fn("GitHubTracker.storeLinks")(function* (
  userId: string,
  links: ReadonlyArray<Link>,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const sessionIds = links.map((link) => link.sessionId);
      yield* sql`
        DELETE FROM github_pull_requests
        WHERE user_id = ${userId} AND NOT (session_id = ANY(${sessionIds}::text[]))
      `;
      for (const link of links) {
        yield* sql`
          INSERT INTO github_pull_requests (user_id, session_id, agent_id, url)
          VALUES (${userId}, ${link.sessionId}, ${link.agentId}, ${link.url})
          ON CONFLICT (user_id, session_id) DO UPDATE
            SET agent_id = EXCLUDED.agent_id, url = EXCLUDED.url, status = NULL, missing = false,
              read_at = NULL, failures = 0, retry_at = NULL
            WHERE github_pull_requests.url IS DISTINCT FROM EXCLUDED.url
        `;
      }
    }),
  );
});

type ReadOutcome = "ok" | "unauthorized";

const readPullRequest = Effect.fn("GitHubTracker.readPullRequest")(function* (
  github: GitHubConfig,
  userId: string,
  token: string,
  row: Row,
  agentId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const api = yield* GitHubApi;
  const ref = parsePullRequestUrl(row.url);
  if (ref === undefined) return "ok" as ReadOutcome;
  const now = yield* Clock.currentTimeMillis;
  const read = yield* api.pullRequest(github, token, ref).pipe(Effect.result);
  if (read._tag === "Failure") {
    const error = read.failure;
    if (error.reason === "unauthorized") return "unauthorized" as ReadOutcome;
    if (error.reason === "not_found") {
      yield* sql`
        UPDATE github_pull_requests SET missing = true, read_at = now(), failures = 0, retry_at = NULL
        WHERE user_id = ${userId} AND session_id = ${row.session_id} AND url = ${row.url}
      `;
      return "ok" as ReadOutcome;
    }
    const failures = row.failures + 1;
    yield* sql`
      UPDATE github_pull_requests
      SET failures = ${failures},
        retry_at = now() + ${retryDelay(failures)} * interval '1 millisecond'
      WHERE user_id = ${userId} AND session_id = ${row.session_id} AND url = ${row.url}
    `;
    yield* Effect.logWarning("could not read a linked pull request", {
      userId,
      reason: error.reason,
      failures,
    });
    return "ok" as ReadOutcome;
  }
  const status: PullRequestStatus = {
    ...read.success,
    sessionId: row.session_id,
    agentId,
    syncedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
  };
  const encoded = yield* encodeStatus(status).pipe(Effect.orDie);
  const before = Option.getOrNull(decodeStatus(row.status));
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const updated = yield* sql`
        UPDATE github_pull_requests
        SET status = ${encoded}::jsonb, missing = false, read_at = now(),
          failures = 0, retry_at = NULL
        WHERE user_id = ${userId} AND session_id = ${row.session_id} AND url = ${row.url}
        RETURNING session_id
      `;
      if (updated.length > 0 && statusChanged(before, status)) {
        yield* Events.publish(userId, { type: "github.pr.status", pullRequest: status });
      }
    }),
  );
  return "ok" as ReadOutcome;
});

/**
 * One pass over one user: refresh which threads link a pull request, then read the ones due.
 * A refused token marks the account for reconnecting and stops the pass.
 */
export const sweepUser = Effect.fn("GitHubTracker.sweepUser")(function* (
  github: GitHubConfig,
  userId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const account = yield* readAccount(github, userId);
  if (account === undefined || account.needsReconnect) return;
  const links = yield* linkedSessions.pipe(
    Effect.provideService(CurrentUser, { userId, email: null }),
    Effect.option,
  );
  if (Option.isSome(links)) yield* storeLinks(userId, links.value);
  const rows = yield* sql<Row & { readonly agent_id: string }>`
    SELECT session_id, agent_id, url, status, missing, read_at, failures, retry_at
    FROM github_pull_requests WHERE user_id = ${userId}
  `;
  const now = yield* Clock.currentTimeMillis;
  const due = rows.filter((row) =>
    isDue(
      {
        status: Option.getOrNull(decodeStatus(row.status)),
        missing: row.missing,
        readAt: row.read_at?.getTime() ?? null,
        retryAt: row.retry_at?.getTime() ?? null,
      },
      now,
    ),
  );
  const token = Redacted.value(account.token);
  const outcomes = yield* Effect.forEach(
    due,
    (row) => readPullRequest(github, userId, token, row, row.agent_id),
    { concurrency: READ_CONCURRENCY },
  );
  if (outcomes.includes("unauthorized")) yield* markNeedsReconnect(userId, account.login);
});

/**
 * Claims up to `USERS_PER_SWEEP` connected users whose turn has come and sweeps them. The claim
 * moves each user's next turn a sweep interval ahead, so replicas share users without overlap.
 */
export const sweep = Effect.fn("GitHubTracker.sweep")(function* (github: GitHubConfig) {
  const sql = yield* SqlClient.SqlClient;
  const claimed = yield* sql<{ readonly user_id: string }>`
    UPDATE github_accounts SET sweep_at = now() + ${SWEEP_INTERVAL_MS} * interval '1 millisecond'
    WHERE user_id IN (
      SELECT user_id FROM github_accounts
      WHERE sweep_at <= now() AND NOT needs_reconnect
      ORDER BY sweep_at LIMIT ${USERS_PER_SWEEP}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING user_id
  `;
  yield* Effect.forEach(
    claimed,
    ({ user_id }) =>
      sweepUser(github, user_id).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) => Effect.logWarning("pull request sweep failed", { userId: user_id, cause }),
        ),
      ),
    { concurrency: USER_CONCURRENCY, discard: true },
  );
});

/** Runs the sweep in the background while GitHub is configured. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const api = yield* GitHubApi;
    if (Option.isNone(api.config)) return;
    const github = api.config.value;
    yield* sweep(github).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) => Effect.logWarning("pull request sweep failed", cause),
      ),
      Effect.repeat(Schedule.spaced(TICK)),
      Effect.forkScoped,
    );
  }),
);
