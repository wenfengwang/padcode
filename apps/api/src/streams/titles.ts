import { isMessage } from "@paddockai/server";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { call } from "../paddock.ts";
import { handler } from "./handlers.ts";

const MAX_TITLE = 120;

export const titleFromMessage = (text: string): string | undefined => {
  const line = text
    .split(/\r?\n/)
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate !== "" && !candidate.startsWith("```"))
    ?.replace(/^#{1,6}\s+/, "")
    .replace(/^(['"`])((?:(?!\1).)*)\1$/, "$2")
    .trim()
    .replace(/\s+/g, " ");
  if (!line) return undefined;
  if (line.length <= MAX_TITLE) return line;
  let end = MAX_TITLE - 3;
  const previous = line.charCodeAt(end - 1);
  if (previous >= 0xd800 && previous <= 0xdbff) end -= 1;
  return `${line.slice(0, end).trimEnd()}...`;
};

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return handler({
    name: "titles",
    types: ["message.queued", "session.lifecycle.deleted"],
    handle: Effect.fn("Titles.handle")(function* (event, { userId, paddock }) {
      const sessionId = event.sessionId;
      if (sessionId === null) return;
      if (event.type === "session.lifecycle.deleted") {
        yield* sql`DELETE FROM session_titles WHERE user_id = ${userId} AND session_id = ${sessionId}`;
        return;
      }
      const message = event.data.message;
      if (!isMessage(message, "user.text")) return;
      const title = titleFromMessage(message.content.text);
      if (title === undefined) return;
      const done = yield* sql`
          SELECT 1 FROM session_titles WHERE user_id = ${userId} AND session_id = ${sessionId}
        `;
      if (done.length > 0) return;
      const session = paddock.session(sessionId);
      const current = yield* call((signal) => session.get({ turns: 1 }, { signal })).pipe(
        Effect.catchIf(
          (error) => error.status === 404,
          () => Effect.undefined,
        ),
      );
      if (current !== undefined && current.metadata.title == null) {
        yield* call((signal) => session.update({ metadata: { title } }, { signal }));
      }
      yield* sql`
          INSERT INTO session_titles (user_id, session_id) VALUES (${userId}, ${sessionId})
          ON CONFLICT DO NOTHING
        `;
    }),
  });
});
