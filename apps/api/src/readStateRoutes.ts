import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";

import * as Auth from "./auth.ts";
import { type ReadState, ReadStateUpdate, SessionId } from "./contract/readState.ts";
import * as Events from "./events.ts";
import { ApiError } from "./http.ts";

const noStore = { "cache-control": "no-store" };

const isSessionId = Schema.is(SessionId);

interface ReadStateRow {
  readonly session_id: string;
  readonly last_visited_at: string | null;
  readonly marked_unread: boolean;
}

const toReadState = (row: ReadStateRow): ReadState => ({
  sessionId: row.session_id,
  lastVisitedAt: row.last_visited_at,
  markedUnread: row.marked_unread,
});

const layerList = HttpRouter.add(
  "GET",
  "/read-state",
  Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<ReadStateRow>`
      SELECT session_id, marked_unread,
        to_char(last_visited_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_visited_at
      FROM read_state WHERE user_id = ${user.userId}
      ORDER BY session_id
    `;
    return HttpServerResponse.jsonUnsafe(
      { readState: rows.map(toReadState) },
      { headers: noStore },
    );
  }),
);

const layerPut = HttpRouter.add(
  "PUT",
  "/read-state/:sessionId",
  Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const sql = yield* SqlClient.SqlClient;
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
            message: "Expected {lastVisitedAt?: ISO 8601 timestamp, markedUnread?: boolean}",
          }),
      ),
    );
    const visitedAt =
      update.lastVisitedAt === undefined
        ? sql`NULL::timestamptz`
        : sql`LEAST(${update.lastVisitedAt}::timestamptz, now() + interval '5 minutes')`;
    const readState = yield* sql.withTransaction(
      Effect.gen(function* () {
        const [row] = yield* sql<ReadStateRow>`
          INSERT INTO read_state (user_id, session_id, last_visited_at, marked_unread)
          VALUES (${user.userId}, ${sessionId}, ${visitedAt},
            COALESCE(${update.markedUnread ?? null}::boolean, false))
          ON CONFLICT (user_id, session_id) DO UPDATE SET
            last_visited_at = GREATEST(read_state.last_visited_at, EXCLUDED.last_visited_at),
            marked_unread = COALESCE(${update.markedUnread ?? null}::boolean, read_state.marked_unread),
            updated_at = now()
          RETURNING session_id, marked_unread,
            to_char(last_visited_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_visited_at
        `;
        const readState = toReadState(row!);
        yield* Events.publish(user.userId, { type: "readState.changed", readState });
        return readState;
      }),
    );
    return HttpServerResponse.jsonUnsafe(readState, { headers: noStore });
  }),
);

export const layer = Layer.mergeAll(layerList, layerPut).pipe(Layer.provide(Auth.layerMiddleware));
