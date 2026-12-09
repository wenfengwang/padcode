import { type Agent, Paddock, PaddockError, type ProjectHandle } from "@paddockai/server";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { CurrentUser } from "./auth.ts";
import { PaddockCredentials } from "./credentials.ts";
import { ApiError } from "./http.ts";

export interface UserPaddock {
  readonly userId: string;
  readonly email: string | null;
  readonly projectId: string;
  readonly paddock: Paddock;
  readonly project: ProjectHandle;
}

export const userPaddock = Effect.gen(function* () {
  const user = yield* CurrentUser;
  const credentials = yield* PaddockCredentials;
  const credential = yield* credentials.forUser(user.userId);
  const paddock = new Paddock({
    apiKey: Redacted.value(credential.apiKey),
    baseUrl: credential.baseUrl,
  });
  return {
    userId: user.userId,
    email: user.email,
    projectId: credential.projectId,
    paddock,
    project: paddock.project(credential.projectId),
  } satisfies UserPaddock;
});

class PaddockCallFailed extends Schema.TaggedError<PaddockCallFailed>()("PaddockCallFailed", {
  error: Schema.Unknown,
}) {}

const PASSED_THROUGH = new Set([400, 403, 404, 409, 422, 429]);

const toApiError = ({ error }: PaddockCallFailed): Effect.Effect<never, ApiError> => {
  if (PaddockError.is(error) && PASSED_THROUGH.has(error.status)) {
    return Effect.fail(
      new ApiError({
        status: error.status,
        code: error.reason ?? error.code,
        message: error.message,
      }),
    );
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

export const collect = <A>(items: (signal: AbortSignal) => AsyncIterable<A>) =>
  call(async (signal) => {
    const all: Array<A> = [];
    for await (const item of items(signal)) all.push(item);
    return all;
  });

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
