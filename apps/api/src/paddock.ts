import { type Agent, type Paddock, PaddockError, type ProjectHandle } from "@paddockai/server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { CurrentUser } from "./auth.ts";
import { PaddockCredentials, paddockClient } from "./credentials.ts";
import { ApiError } from "./http.ts";

export interface UserPaddock {
  readonly userId: string;
  readonly email: string | null;
  readonly projectId: string;
  readonly baseUrl: string;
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

const PASSED_THROUGH = new Set([400, 403, 404, 409, 422, 429, 503]);

const isApiError = Schema.is(ApiError);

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

export const listPadcodeAgents = (user: UserPaddock) =>
  collect((signal) =>
    user.project.agents.list(
      { limit: 200, metadata: { [PADCODE_APP_KEY]: PADCODE_APP } },
      { signal },
    ),
  );

export const ownedAgent = Effect.fn("ownedAgent")(function* (user: UserPaddock, agentId: string) {
  const agent = yield* call((signal) => user.paddock.agent(agentId).get({ signal })).pipe(
    Effect.catchIf(
      (error) => error.status === 400 || error.status === 404,
      () => Effect.fail(notFound),
    ),
  );
  if (agent.projectId !== user.projectId || !isPadcodeAgent(agent)) return yield* notFound;
  return agent;
});

export const ownedSessionAgent = Effect.fn("ownedSessionAgent")(function* (
  user: UserPaddock,
  sessionId: string,
) {
  const session = yield* call((signal) => user.paddock.session(sessionId).get({ signal })).pipe(
    Effect.catchIf(
      (error) => error.status === 400 || error.status === 404,
      () => Effect.fail(notFound),
    ),
  );
  if (session.deleted) return yield* notFound;
  return yield* ownedAgent(user, session.agentId);
});
