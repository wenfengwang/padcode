import { Paddock, PaddockError, type ProjectHandle } from "@paddockai/server";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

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

/** A server-SDK client that acts as the signed-in user in the user's bound project. */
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

const PASSED_THROUGH = new Set([400, 404, 409, 422, 429]);

const toApiError = (error: unknown): ApiError => {
  if (PaddockError.is(error)) {
    if (PASSED_THROUGH.has(error.status)) {
      return new ApiError({
        status: error.status,
        code: error.reason ?? error.code,
        message: error.message,
      });
    }
    if (error.status === 401 || error.status === 403) {
      return new ApiError({
        status: 409,
        code: "no_paddock_credential",
        message: "Sign in again to reconnect Padcode to Paddock",
      });
    }
  }
  return new ApiError({
    status: 502,
    code: "paddock_unavailable",
    message: "Paddock did not answer",
  });
};

export const call = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: toApiError }).pipe(
    Effect.tapError((error) =>
      error.status === 502 ? Effect.logWarning("paddock call failed", error) : Effect.void,
    ),
  );

export const collect = <A>(items: AsyncIterable<A>) =>
  call(async () => {
    const all: Array<A> = [];
    for await (const item of items) all.push(item);
    return all;
  });

export const notFound = new ApiError({ status: 404, code: "not_found", message: "Not found" });
