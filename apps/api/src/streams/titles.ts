import type { Event, Paddock } from "@paddockai/server";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { call } from "../paddock.ts";
import { fileChips, imageChips, legacyMessage, readableText, writtenText } from "../writtenText.ts";
import { handler } from "./handlers.ts";

const MAX_TITLE = 50;

const IMAGE_NAME = /\.(?:png|jpe?g|gif|webp|heic|bmp|svg)$/iu;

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

const words = (text: string) => oneLine(text).replace(/^[,;:]+\s*/u, "");

export const titleFromMessage = (message: {
  readonly content: {
    readonly text: string;
    readonly attachments?: ReadonlyArray<{ readonly name: string; readonly mediaType: string }>;
  };
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}): string | undefined => {
  const written = writtenText(message);
  const legacy = written === undefined ? legacyMessage(message.content.text) : undefined;
  const text = words(legacy?.text ?? readableText(written ?? ""));
  if (text !== "") return truncate(text);
  const chippedImages = written === undefined ? 0 : imageChips(written);
  const chippedFiles = written === undefined ? [] : fileChips(written);
  const attachments = [
    ...(message.content.attachments ?? []),
    ...(legacy?.files ?? []).map((path) => {
      const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
      return { name, mediaType: IMAGE_NAME.test(name) ? "image/*" : "" };
    }),
    ...chippedFiles.map((name) => ({ name, mediaType: "" })),
  ];
  const images =
    chippedImages + chippedFiles.length > 0
      ? chippedImages
      : attachments.filter((attachment) => attachment.mediaType.startsWith("image/")).length;
  if (images > 0) return images === 1 ? "Attached image" : "Attached images";
  const name = oneLine(attachments[0]?.name ?? "");
  return name === "" ? undefined : truncate(`File: ${name}`);
};

const FIRST_MESSAGES = 20;

const onMainThread = (event: Event) => event.threadId === null || event.threadId === "main";

export const firstMessage = Effect.fn("Titles.firstMessage")(function* (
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
    if (message.kind === "user.text") return message;
  }
  return undefined;
});

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return handler({
    name: "titles",
    shared: true,
    types: ["message.queued"],
    history: true,
    handle: Effect.fn("Titles.handle")(function* (event, { userId, paddock }) {
      const sessionId = event.sessionId;
      if (sessionId === null || !onMainThread(event)) return;
      const message = event.data.message;
      if (message.kind !== "user.text") return;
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
        const title = titleFromMessage((yield* firstMessage(paddock, sessionId)) ?? message);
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
