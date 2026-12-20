import type { Session } from "@paddockai/server";
import * as Arr from "effect/Array";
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
import { linkedPullRequests, PullRequestStatus, parsePullRequestUrl } from "../contract/github.ts";
import { decrypt } from "../crypto.ts";
import * as Events from "../events.ts";
import { collect, listPadcodeAgents, userPaddock } from "../paddock.ts";
import { sessionAccess } from "../servers.ts";
import {
  markNeedsReconnect,
  pendingAad,
  readAccount,
  setAgentsSynced,
  syncAgentSecrets,
  tokenKey,
} from "./accounts.ts";
import { GitHubApi } from "./api.ts";
import {
  isDue,
  retryDelay,
  SLOW_READ_INTERVAL_MS,
  statusChanged,
  SWEEP_INTERVAL_MS,
} from "./cadence.ts";

const USERS_PER_SWEEP = 25;
const USER_CONCURRENCY = 4;
const READ_CONCURRENCY = 4;
const MAX_LIST_AGENTS = 100;
const TICK = Duration.seconds(15);
/** Shorter than the claim, so a user's sweep ends before another replica may claim the user. */
const USER_SWEEP_TIMEOUT = Duration.millis(SWEEP_INTERVAL_MS * 0.75);
const PADDOCK_TIMEOUT = Duration.seconds(20);
const LINK_REFRESH_MS = 2 * 60_000;

const decodeStatus = Schema.decodeUnknownOption(PullRequestStatus);
const encodeStatus = Schema.encodeEffect(Schema.fromJsonString(PullRequestStatus));

interface Link {
  readonly sessionId: string;
  readonly agentId: string;
  readonly key: string;
  readonly url: string;
}

interface Row {
  readonly session_id: string;
  readonly pr_key: string;
  readonly agent_id: string;
  readonly url: string;
  readonly status: unknown;
  readonly missing: boolean;
  readonly read_at: Date | null;
  readonly changed_at: Date | null;
  readonly failures: number;
  readonly retry_at: Date | null;
}

const shown = (row: Pick<Row, "status" | "missing">) => row.status !== null && !row.missing;

/** The github.com pull requests the user's threads link, one per thread and pull request. */
const linkedSessions = Effect.gen(function* () {
  const user = yield* userPaddock;
  const agents = (yield* listPadcodeAgents(user)).map((agent) => agent.id);
  const batches = Arr.chunksOf(agents, MAX_LIST_AGENTS);
  const pages = yield* Effect.forEach(
    batches,
    (batch) =>
      collect((signal) =>
        user.project.sessions.list({ agents: [...batch], limit: 200 }, { signal }),
      ),
    { concurrency: READ_CONCURRENCY },
  );
  const links: Array<Link> = [];
  const owned = new Set(agents);
  for (const session of pages.flat() as ReadonlyArray<Session>) {
    if (session.deleted || !owned.has(session.agentId)) continue;
    for (const { key, url } of linkedPullRequests(session.metadata)) {
      if (parsePullRequestUrl(url) === undefined) continue;
      links.push({ sessionId: session.id, agentId: session.agentId, key, url });
    }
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
      const current = yield* sql<Pick<Row, "session_id" | "pr_key" | "url" | "status" | "missing">>`
        SELECT session_id, pr_key, url, status, missing FROM github_pull_requests
        WHERE user_id = ${userId} FOR UPDATE
      `;
      const rowKey = (sessionId: string, key: string) => `${sessionId}\0${key}`;
      const linked = new Map(links.map((link) => [rowKey(link.sessionId, link.key), link.url]));
      const dropped = current.filter(
        (row) => linked.get(rowKey(row.session_id, row.pr_key)) !== row.url,
      );
      for (const row of dropped) {
        if (linked.has(rowKey(row.session_id, row.pr_key))) continue;
        yield* sql`
          DELETE FROM github_pull_requests
          WHERE user_id = ${userId} AND session_id = ${row.session_id} AND pr_key = ${row.pr_key}
        `;
      }
      for (const link of links) {
        yield* sql`
          INSERT INTO github_pull_requests (user_id, session_id, pr_key, agent_id, url)
          VALUES (${userId}, ${link.sessionId}, ${link.key}, ${link.agentId}, ${link.url})
          ON CONFLICT (user_id, session_id, pr_key) DO UPDATE
            SET agent_id = EXCLUDED.agent_id, url = EXCLUDED.url, status = NULL, missing = false,
              read_at = NULL, changed_at = NULL, failures = 0, retry_at = NULL
            WHERE github_pull_requests.url IS DISTINCT FROM EXCLUDED.url
        `;
      }
      yield* sql`UPDATE github_accounts SET links_at = now() WHERE user_id = ${userId}`;
      for (const row of dropped.filter(shown)) {
        yield* Events.publish(userId, {
          type: "github.pr.removed",
          sessionId: row.session_id,
          key: row.pr_key,
        });
      }
    }),
  );
});

export const currentLink = Effect.fn("GitHubTracker.currentLink")(
  function* (userId: string, link: Link) {
    const { role, session } = yield* sessionAccess(userId, link.sessionId, link.agentId);
    return (
      role === "owner" &&
      linkedPullRequests(session.metadata).some(
        ({ key, url }) => key === link.key && url === link.url,
      )
    );
  },
  Effect.orElseSucceed(() => false),
);

type ReadOutcome = "ok" | "unauthorized" | "rate_limited";

const readPullRequest = Effect.fn("GitHubTracker.readPullRequest")(function* (
  github: GitHubConfig,
  userId: string,
  token: string,
  row: Row,
) {
  const sql = yield* SqlClient.SqlClient;
  const api = yield* GitHubApi;
  const ref = parsePullRequestUrl(row.url);
  if (ref === undefined) return "ok" as ReadOutcome;
  if (
    !(yield* currentLink(userId, {
      agentId: row.agent_id,
      sessionId: row.session_id,
      key: row.pr_key,
      url: row.url,
    }))
  )
    return "ok" as ReadOutcome;
  const read = yield* api.pullRequest(github, token, ref).pipe(Effect.result);
  if (read._tag === "Failure") {
    const error = read.failure;
    if (error.reason === "unauthorized") return "unauthorized" as ReadOutcome;
    if (error.reason === "not_found") {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE github_pull_requests
            SET missing = true, read_at = now(), failures = 0, retry_at = NULL
            WHERE user_id = ${userId} AND session_id = ${row.session_id}
              AND pr_key = ${row.pr_key} AND url = ${row.url}
          `;
          if (shown(row)) {
            yield* Events.publish(userId, {
              type: "github.pr.removed",
              sessionId: row.session_id,
              key: row.pr_key,
            });
          }
        }),
      );
      return "ok" as ReadOutcome;
    }
    const failures = row.failures + 1;
    yield* sql`
      UPDATE github_pull_requests
      SET failures = ${failures},
        retry_at = now() + ${retryDelay(failures)} * interval '1 millisecond'
      WHERE user_id = ${userId} AND session_id = ${row.session_id}
          AND pr_key = ${row.pr_key} AND url = ${row.url}
    `;
    if (error.reason === "rate_limited") return "rate_limited" as ReadOutcome;
    yield* Effect.logWarning("could not read a linked pull request", {
      userId,
      reason: error.reason,
      failures,
    });
    return "ok" as ReadOutcome;
  }
  const now = yield* Clock.currentTimeMillis;
  const status: PullRequestStatus = {
    ...read.success,
    url: row.url,
    sessionId: row.session_id,
    key: row.pr_key,
    agentId: row.agent_id,
    syncedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
  };
  const encoded = yield* encodeStatus(status).pipe(Effect.orDie);
  const changed = row.missing || statusChanged(Option.getOrNull(decodeStatus(row.status)), status);
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const updated = yield* sql`
        UPDATE github_pull_requests
        SET status = ${encoded}::jsonb, missing = false, read_at = now(),
          changed_at = CASE WHEN ${changed} THEN now() ELSE changed_at END,
          failures = 0, retry_at = NULL
        WHERE user_id = ${userId} AND session_id = ${row.session_id}
          AND pr_key = ${row.pr_key} AND url = ${row.url}
        RETURNING session_id
      `;
      if (updated.length > 0 && changed) {
        yield* Events.publish(userId, { type: "github.pr.status", pullRequest: status });
      }
    }),
  );
  return "ok" as ReadOutcome;
});

/**
 * One pass over one user: give the agents the token if an earlier attempt failed, refresh which
 * threads link a pull request, then read the ones due. A refused token marks the account for
 * reconnecting; a rate limit pauses the user.
 */
export const sweepUser = Effect.fn("GitHubTracker.sweepUser")(function* (
  github: GitHubConfig,
  userId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const account = yield* readAccount(github, userId);
  if (account === undefined) return;
  if (account.token === undefined) {
    return yield* markNeedsReconnect(userId, account.login, account.version);
  }
  if (account.needsReconnect) return;
  const token = Redacted.value(account.token);
  const asUser = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(CurrentUser, { userId, email: null }),
      Effect.timeout(PADDOCK_TIMEOUT),
      Effect.tapError(() =>
        Effect.logWarning("Paddock did not answer the GitHub tracker", { userId }),
      ),
      Effect.option,
    );

  if (!account.agentsSynced) {
    const synced = yield* asUser(
      Effect.flatMap(userPaddock, (user) => syncAgentSecrets(user, token)),
    );
    if (Option.isSome(synced) && synced.value.failed === 0) {
      yield* setAgentsSynced(userId, account.version);
    }
  }

  const now = yield* Clock.currentTimeMillis;
  if (account.linksAt === null || now - account.linksAt.getTime() >= LINK_REFRESH_MS) {
    const links = yield* asUser(linkedSessions);
    if (Option.isSome(links)) yield* storeLinks(userId, links.value);
  }

  const rows = yield* sql<Row>`
    SELECT session_id, pr_key, agent_id, url, status, missing, read_at, changed_at, failures,
      retry_at
    FROM github_pull_requests WHERE user_id = ${userId}
  `;
  const due = rows.filter((row) =>
    isDue(
      {
        status: Option.getOrNull(decodeStatus(row.status)),
        missing: row.missing,
        readAt: row.read_at?.getTime() ?? null,
        changedAt: row.changed_at?.getTime() ?? null,
        retryAt: row.retry_at?.getTime() ?? null,
      },
      now,
    ),
  );
  const outcomes = yield* Effect.forEach(
    due,
    (row) => readPullRequest(github, userId, token, row),
    { concurrency: READ_CONCURRENCY },
  );
  if (outcomes.includes("unauthorized")) {
    yield* markNeedsReconnect(userId, account.login, account.version);
  } else if (outcomes.includes("rate_limited")) {
    yield* sql`
      UPDATE github_accounts
      SET sweep_at = now() + ${SLOW_READ_INTERVAL_MS} * interval '1 millisecond'
      WHERE user_id = ${userId}
    `;
  }
});

/** Deletes expired connect attempts, revoking tokens an app fetched but never finished with. */
const purgeExpiredStates = Effect.fn("GitHubTracker.purgeExpiredStates")(function* (
  github: GitHubConfig,
) {
  const sql = yield* SqlClient.SqlClient;
  const api = yield* GitHubApi;
  const expired = yield* sql<{
    readonly user_id: string;
    readonly token_ciphertext: Uint8Array | null;
  }>`
    DELETE FROM github_oauth_states WHERE expires_at < now() RETURNING user_id, token_ciphertext
  `;
  for (const row of expired) {
    if (row.token_ciphertext === null) continue;
    const token = Option.liftThrowable(decrypt)(
      tokenKey(github),
      row.token_ciphertext,
      pendingAad(row.user_id),
    );
    if (Option.isSome(token)) yield* api.revoke(github, token.value, "token");
  }
});

/**
 * Claims up to `USERS_PER_SWEEP` connected users whose turn has come and sweeps them. The claim
 * moves each user's next turn a sweep interval ahead, so replicas share users without overlap.
 */
export const sweep = Effect.fn("GitHubTracker.sweep")(function* (github: GitHubConfig) {
  const sql = yield* SqlClient.SqlClient;
  yield* purgeExpiredStates(github);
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
        Effect.timeout(USER_SWEEP_TIMEOUT),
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
