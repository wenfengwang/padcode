import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { handler } from "../streams/handlers.ts";
import * as Queue from "./queue.ts";

/** Wakes the dispatcher for a session whose turn ended, so its queue moves with every client closed. */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return handler({
    name: "queue",
    types: ["session.turn.ended"],
    handle: (event, context) =>
      event.sessionId === null
        ? Effect.void
        : Queue.wake(context.userId, event.sessionId).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          ),
    deleted: (sessionId, context) =>
      Queue.drop(context.userId, sessionId).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
  });
});
