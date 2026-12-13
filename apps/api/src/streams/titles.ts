import type { Event, Paddock } from "@paddockai/server";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { call } from "../paddock.ts";
import { imageChips, providerText, readableText, writtenText } from "../writtenText.ts";
import { handler } from "./handlers.ts";

const MAX_TITLE = 50;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const truncate = (text: string) => {
  if (Array.from(text).length <= MAX_TITLE) return text;
  let cut = "";
  let length = 0;
  for (const { segment } of graphemes.segment(text)) {
    length += Array.from(segment).length;
    if (length > MAX_TITLE) break;
    cut += segment;
  }
  return `${cut === "" ? Array.from(text).slice(0, MAX_TITLE).join("") : cut.trimEnd()}...`;
};

const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim().normalize("NFC");

export const titleFromMessage = (message: {
  readonly content: {
    readonly text: string;
    readonly attachments?: ReadonlyArray<{ readonly name: string; readonly mediaType: string }>;
  };
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}): string | undefined => {
  const written = writtenText(message);
  const text = oneLine(
    written === undefined ? providerText(message.content.text) : readableText(written),
  );
  if (text !== "") return truncate(text);
  const attachments = message.content.attachments ?? [];
  const images = Math.max(
    written === undefined ? 0 : imageChips(written),
    attachments.filter((attachment) => attachment.mediaType.startsWith("image/")).length,
  );
  if (images > 0) return images === 1 ? "Attached image" : "Attached images";
  const name = oneLine(attachments[0]?.name ?? "");
  return name === "" ? undefined : truncate(`File: ${name}`);
};

const FIRST_MESSAGES = 20;

const onMainThread = (event: Event) => event.threadId === null || event.threadId === "main";

export const firstMessageTitle = Effect.fn("Titles.firstMessageTitle")(function* (
  paddock: Paddock,
  sessionId: string,
) {
  const page = yield* call(
    async (signal) =>
      await paddock
        .session(sessionId)
        .events.list({ after: 0, types: ["message.queued"], limit: FIRST_MESSAGES }, { signal }),
  );
  for (const event of page.data) {
    if (event.type !== "message.queued" || !onMainThread(event)) continue;
    const message = event.data.message;
    if (message.kind === "user.text") return titleFromMessage(message);
  }
  return undefined;
});

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return handler({
    name: "titles",
    types: ["message.queued"],
    history: true,
    handle: Effect.fn("Titles.handle")(function* (event, { userId, paddock }) {
      const sessionId = event.sessionId;
      if (sessionId === null || !onMainThread(event)) return;
      if (event.data.message.kind !== "user.text") return;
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
        const title = yield* firstMessageTitle(paddock, sessionId);
        if (title !== undefined) {
          yield* call((signal) => session.update({ metadata: { title } }, { signal }));
        }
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
