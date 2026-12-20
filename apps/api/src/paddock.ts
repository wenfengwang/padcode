import { type Agent, type Paddock, PaddockError, type ProjectHandle } from "@paddockai/server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { CurrentUser } from "./auth.ts";
import { PaddockCredentials, paddockClient } from "./credentials.ts";
import { ApiError, isApiError } from "./http.ts";

export interface UserPaddock {
  readonly userId: string;
  readonly email: string | null;
  readonly projectId: string;
  readonly baseUrl: string;
  readonly grantId: Effect.Effect<string | null, ApiError>;
  readonly paddock: Paddock;
  readonly project: ProjectHandle;
}

export const paddockFor = Effect.fn("paddockFor")(function* (userId: string, email: string | null) {
  const credentials = yield* PaddockCredentials;
  const credential = yield* credentials.forUser(userId);
  const paddock = paddockClient(credential);
  return {
    userId,
    email,
    projectId: credential.projectId,
    baseUrl: credential.baseUrl,
    grantId: credential.grantId ?? Effect.succeed(null),
    paddock,
    project: paddock.project(credential.projectId),
  } satisfies UserPaddock;
});

export const userPaddock = Effect.gen(function* () {
  const user = yield* CurrentUser;
  return yield* paddockFor(user.userId, user.email);
});

class PaddockCallFailed extends Schema.TaggedError<PaddockCallFailed>()("PaddockCallFailed", {
  error: Schema.Unknown,
}) {}

const PASSED_THROUGH = new Set([400, 403, 404, 409, 413, 422, 429, 503]);

const retryAtOf = (error: PaddockError) => ({
  ...(typeof error.details.retryAt === "string" ? { retryAt: error.details.retryAt } : {}),
  ...(error.retryAfterMs === null ? {} : { retryAfterMs: error.retryAfterMs }),
});

const toApiError = ({ error }: PaddockCallFailed): Effect.Effect<never, ApiError> => {
  if (isApiError(error)) return Effect.fail(error);
  if (PaddockError.is(error) && PASSED_THROUGH.has(error.status)) {
    const passed = Effect.fail(
      new ApiError({
        status: error.status,
        code: error.reason ?? error.code,
        message: error.message,
        ...retryAtOf(error),
      }),
    );
    return error.status === 503
      ? Effect.logWarning("paddock unavailable", {
          code: error.code,
          reason: error.reason,
          requestId: error.requestId,
        }).pipe(Effect.andThen(passed))
      : passed;
  }
  if (PaddockError.is(error) && error.status === 401) {
    return Effect.fail(
      new ApiError({
        status: 409,
        code: "no_paddock_credential",
        message: "Sign in again to reconnect Padcode to Paddock",
      }),
    );
  }
  const unavailable = new ApiError({
    status: 502,
    code: "paddock_unavailable",
    message: "Paddock did not answer",
    ...(PaddockError.is(error) ? retryAtOf(error) : {}),
  });
  const logged = PaddockError.is(error)
    ? {
        status: error.status,
        code: error.code,
        reason: error.reason,
        requestId: error.requestId,
      }
    : { error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  return Effect.logWarning("paddock call failed", logged).pipe(
    Effect.andThen(Effect.fail(unavailable)),
  );
};

export const call = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => new PaddockCallFailed({ error }) }).pipe(
    Effect.catch(toApiError),
  );

export const collect = <A>(list: (signal: AbortSignal) => { all(): Promise<Array<A>> }) =>
  call((signal) => list(signal).all());

export const notFound = new ApiError({ status: 404, code: "not_found", message: "Not found" });

export const PADCODE_APP_KEY = "app";
export const PADCODE_APP = "padcode";

export const isPadcodeAgent = (agent: Agent) => agent.metadata[PADCODE_APP_KEY] === PADCODE_APP;

export const registerServer = Effect.fn("registerServer")(function* (
  user: UserPaddock,
  agent: Agent,
) {
  if (agent.projectId !== user.projectId || !isPadcodeAgent(agent)) return yield* notFound;
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    INSERT INTO servers (agent_id, owner_id, project_id)
    SELECT ${agent.id}, user_id, project_id FROM users
    WHERE user_id = ${user.userId} AND project_id = ${user.projectId}
    ON CONFLICT (agent_id) DO NOTHING RETURNING agent_id
  `.pipe(Effect.orDie);
  if (rows.length > 0) return;
  const existing = yield* sql`
    SELECT 1 FROM servers
    WHERE agent_id = ${agent.id} AND owner_id = ${user.userId} AND project_id = ${user.projectId}
  `.pipe(Effect.orDie);
  if (existing.length === 0) return yield* notFound;
});

// Before Padcode kept a creation record, the immutable event recorded the OAuth grant as the
// service actor. A display name, a user-supplied author or today's metadata cannot prove ownership.
const recoverServer = Effect.fn("recoverServer")(function* (user: UserPaddock, agent: Agent) {
  const grantId = yield* user.grantId;
  if (!grantId?.startsWith("grt_")) return false;
  const type = "agent.lifecycle.created";
  const page = yield* call(
    async (signal) =>
      await user.paddock
        .agent(agent.id)
        .events.list({ after: 0, types: [type], limit: 1 }, { signal }),
  );
  const event = page.data[0];
  if (
    event?.type !== type ||
    event.agentId !== agent.id ||
    event.actor.kind !== "service" ||
    event.actor.id !== grantId ||
    event.data.metadata[PADCODE_APP_KEY] !== PADCODE_APP
  )
    return false;
  yield* registerServer(user, agent);
  return true;
});

/** Only servers created by this user. In particular, never sync personal secrets to joined servers. */
export const listPadcodeAgents = Effect.fn("listPadcodeAgents")(function* (user: UserPaddock) {
  const agents = (yield* collect((signal) =>
    user.project.agents.list({ limit: 200 }, { signal }),
  )).filter((agent) => agent.projectId === user.projectId && isPadcodeAgent(agent));
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ agent_id: string; owner_id: string }>`
    SELECT agent_id, owner_id FROM servers WHERE project_id = ${user.projectId}
  `.pipe(Effect.orDie);
  const owners = new Map(rows.map((row) => [row.agent_id, row.owner_id]));
  const unknown = agents.filter((agent) => !owners.has(agent.id));
  const recovered = yield* Effect.filter(unknown, (agent) => recoverServer(user, agent), {
    concurrency: 4,
  });
  if (recovered.length !== unknown.length) {
    yield* Effect.logWarning("Unverified Padcode servers omitted", {
      count: unknown.length - recovered.length,
    });
  }
  for (const agent of recovered) owners.set(agent.id, user.userId);
  return agents.filter((agent) => owners.get(agent.id) === user.userId);
});

export const ownedAgent = Effect.fn("ownedAgent")(function* (user: UserPaddock, agentId: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ owner_id: string; project_id: string }>`
    SELECT owner_id, project_id FROM servers WHERE agent_id = ${agentId}
  `.pipe(Effect.orDie);
  if (row && (row.owner_id !== user.userId || row.project_id !== user.projectId))
    return yield* notFound;
  const agent = yield* call((signal) => user.paddock.agent(agentId).get({ signal })).pipe(
    Effect.catchIf(
      (error) => error.status === 400 || error.status === 404,
      () => Effect.fail(notFound),
    ),
  );
  if (agent.id !== agentId || agent.projectId !== user.projectId || !isPadcodeAgent(agent))
    return yield* notFound;
  if (!row && !(yield* recoverServer(user, agent))) return yield* notFound;
  return agent;
});

export const getSession = Effect.fn("getSession")(function* (user: UserPaddock, sessionId: string) {
  const session = yield* call((signal) => user.paddock.session(sessionId).get({ signal })).pipe(
    Effect.catchIf(
      (error) => error.status === 400 || error.status === 404,
      () => Effect.fail(notFound),
    ),
  );
  if (session.deleted || session.id !== sessionId) return yield* notFound;
  return session;
});

export const ownedSessionAgent = Effect.fn("ownedSessionAgent")(function* (
  user: UserPaddock,
  sessionId: string,
) {
  const session = yield* getSession(user, sessionId);
  return yield* ownedAgent(user, session.agentId);
});
