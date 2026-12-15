import * as Effect from "effect/Effect";

import { call, type UserPaddock } from "./paddock.ts";

const SESSION_CREATED = "session.lifecycle.created";

/**
 * Who started the session, from its `session.lifecycle.created` event: the user id when a user
 * did, null for anyone else, undefined while the event is not there yet.
 */
export const sessionCreator = Effect.fn("sessionCreator")(function* (
  user: UserPaddock,
  sessionId: string,
) {
  const page = yield* call(
    async (signal) =>
      await user.paddock
        .session(sessionId)
        .events.list({ after: 0, types: [SESSION_CREATED], limit: 1 }, { signal }),
  );
  const created = page.data.find((event) => event.type === SESSION_CREATED);
  if (created === undefined) return undefined;
  return created.actor.kind === "user" ? created.actor.id : null;
});
