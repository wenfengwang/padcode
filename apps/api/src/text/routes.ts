import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as Auth from "../auth.ts";
import { ApiError } from "../http.ts";
import * as Generation from "./generation.ts";

const MAX_BODY_BYTES = 1_000_000;

const CommitMessageRequest = Schema.Struct({
  branch: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1_000))),
  stagedSummary: Schema.String.check(Schema.isMaxLength(200_000)),
  stagedPatch: Schema.String.check(Schema.isMaxLength(MAX_BODY_BYTES)),
});

const invalidRequest = new ApiError({
  status: 400,
  code: "invalid_commit_message_request",
  message: "branch, stagedSummary and stagedPatch are expected",
});

const routes = Effect.gen(function* () {
  const generation = yield* Generation.TextGeneration;

  const commitMessage = Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const input = yield* HttpServerRequest.schemaBodyJson(CommitMessageRequest).pipe(
      Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
      Effect.mapError(() => invalidRequest),
    );
    if (input.stagedSummary.trim() === "" && input.stagedPatch.trim() === "")
      return yield* invalidRequest;
    const message = yield* generation.commitMessage(user.userId, input);
    return HttpServerResponse.jsonUnsafe(message, { headers: { "cache-control": "no-store" } });
  });

  return HttpRouter.add("POST", "/text/commit-message", commitMessage);
});

export const layer = Layer.unwrap(routes).pipe(Layer.provide(Auth.layerMiddleware));
