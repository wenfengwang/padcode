import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { call } from "../paddock.ts";
import { readableText, writtenText } from "../writtenText.ts";
import { handler } from "./handlers.ts";

const MAX_TITLE = 50;

const ENVELOPE = /<([A-Za-z_][\w-]*)(?:\s[^>]*)?>[\s\S]*?<\/\1>/g;

const bodyText = (text: string) =>
  text
    .replace(ENVELOPE, "")
    .replace(/^Attached file: \S+$/gm, "")
    .replace(/\[assistant-quote-\d+\]/g, "")
    .replace(/^\(empty message\)$/, "");

export const titleFromText = (text: string): string | undefined => {
  const title = readableText(text).replace(/\s+/gu, " ").trim().normalize("NFC");
  if (!title) return undefined;
  const characters = Array.from(title);
  if (characters.length <= MAX_TITLE) return title;
  return `${characters.slice(0, MAX_TITLE).join("").trimEnd()}...`;
};

export const titleFromMessage = (message: {
  readonly content: { readonly text: string };
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}): string | undefined => titleFromText(writtenText(message) ?? bodyText(message.content.text));

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return handler({
    name: "titles",
    types: ["message.queued"],
    handle: Effect.fn("Titles.handle")(function* (event, { userId, paddock }) {
      const sessionId = event.sessionId;
      if (sessionId === null) return;
      const message = event.data.message;
      if (message.kind !== "user.text") return;
      const title = titleFromMessage(message);
      if (title === undefined) return;
      const done = yield* sql`
          SELECT 1 FROM session_titles WHERE user_id = ${userId} AND session_id = ${sessionId}
        `;
      if (done.length > 0) return;
      const session = paddock.session(sessionId);
      const current = yield* call((signal) => session.get({ signal })).pipe(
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
    deleted: (sessionId, { userId }) =>
      sql`DELETE FROM session_titles WHERE user_id = ${userId} AND session_id = ${sessionId}`,
  });
});
