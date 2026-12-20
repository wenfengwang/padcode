import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as Auth from "./auth.ts";
import { ReadStateUpdate, SessionId } from "./contract/readState.ts";
import * as ReadState from "./readState.ts";
import { sessionAccess } from "./servers.ts";
import { ApiError } from "./http.ts";

const noStore = { "cache-control": "no-store" };

const isSessionId = Schema.is(SessionId);

const layerList = HttpRouter.add(
  "GET",
  "/read-state",
  Effect.gen(function* () {
    return HttpServerResponse.jsonUnsafe(
      { readState: yield* ReadState.list() },
      { headers: noStore },
    );
  }),
);

const layerPut = HttpRouter.add(
  "PUT",
  "/read-state/:sessionId",
  Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const { sessionId } = yield* HttpRouter.params;
    if (!isSessionId(sessionId)) {
      return yield* new ApiError({
        status: 400,
        code: "invalid_session_id",
        message: "Not a session id",
      });
    }
    const update = yield* HttpServerRequest.schemaBodyJson(ReadStateUpdate, {
      onExcessProperty: "error",
    }).pipe(
      Effect.mapError(
        () =>
          new ApiError({
            status: 400,
            code: "invalid_read_state",
            message:
              "Expected {lastVisitedAt?: ISO 8601 timestamp, markedUnread?: boolean} or a list placement",
          }),
      ),
    );
    const { agent } = yield* sessionAccess(user.userId, sessionId);
    const readState = yield* ReadState.record(user.userId, agent.id, sessionId, update);
    return HttpServerResponse.jsonUnsafe(readState, { headers: noStore });
  }),
);

export const layer = Layer.mergeAll(layerList, layerPut).pipe(Layer.provide(Auth.layerMiddleware));
