import type { PaddockClient, Session, TurnPage } from "@paddockai/client";
import { ThreadId, type OrchestrationV2ThreadTranscript } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { agentFolderPath } from "./agentFiles.ts";
import { AGENT_MAX_ATTACHMENT_BYTES } from "./agents/capabilities.ts";
import { paddockThreadShell } from "./paddockSessions.ts";
import { type PaddockTimelineNode, paddockVisibleTurnItems } from "./paddockTimeline.ts";

const HISTORY_PAGE_TURNS = 50;
// The attachment also holds a short header line.
const TRANSCRIPT_ROWS_LIMIT_BYTES = AGENT_MAX_ATTACHMENT_BYTES - 64 * 1024;
const HISTORY_READ_LIMIT_BYTES = 4 * AGENT_MAX_ATTACHMENT_BYTES;

/** A thread's history pages, in any order, as its timeline oldest first: turns and the items in no turn. */
function historyNodes(pages: ReadonlyArray<TurnPage>): ReadonlyArray<PaddockTimelineNode> {
  const placed: Array<{ readonly position: string; readonly node: PaddockTimelineNode }> = [];
  for (const page of pages) {
    for (const { items, ...turn } of page.turns) {
      placed.push({
        position: turn.position,
        node: { kind: "turn", turn, entries: items.map((item) => ({ kind: "item", item })) },
      });
    }
    for (const item of page.items)
      placed.push({ position: item.position, node: { kind: "item", item } });
  }
  placed.sort((left, right) =>
    left.position < right.position ? -1 : left.position > right.position ? 1 : 0,
  );
  return placed.map(({ node }) => node);
}

/** A Paddock session's main thread, from its history pages, as the transcript a dropped thread attaches. */
export function paddockThreadTranscript(
  session: Session,
  pages: ReadonlyArray<TurnPage>,
): OrchestrationV2ThreadTranscript {
  return {
    threadId: ThreadId.make(session.id),
    title: paddockThreadShell(session).title,
    updatedAt: DateTime.makeUnsafe(session.summary.lastActivityAt),
    items: paddockVisibleTurnItems({
      sessionId: session.id,
      nodes: historyNodes(pages),
      threads: new Map(),
      tasks: new Map(),
      cwd: agentFolderPath(session.cwd),
      harness: session.harness,
    }),
  };
}

export class ThreadTranscriptTooLargeError extends Schema.TaggedError<ThreadTranscriptTooLargeError>()(
  "ThreadTranscriptTooLargeError",
  { threadId: Schema.String },
) {
  override get message(): string {
    return "The thread is larger than an attachment may be.";
  }
}

export const isThreadTranscriptTooLargeError = Schema.is(ThreadTranscriptTooLargeError);

const encoder = new TextEncoder();
const byteLength = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;

/**
 * Reads a Paddock session and its whole main-thread history as its transcript. A thread whose
 * rows do not fit in one attachment fails with ThreadTranscriptTooLargeError; reading stops once
 * the raw history alone is several times that size.
 */
export async function readPaddockThreadTranscript(
  client: PaddockClient,
  sessionId: string,
  signal: AbortSignal,
): Promise<OrchestrationV2ThreadTranscript> {
  const handle = client.session(sessionId);
  const session = await handle.get({ signal });
  const pages: TurnPage[] = [];
  let read = 0;
  for await (const page of handle.history({ limit: HISTORY_PAGE_TURNS }, { signal }).pages()) {
    pages.push(page);
    read += byteLength(page);
    if (read > HISTORY_READ_LIMIT_BYTES) {
      throw new ThreadTranscriptTooLargeError({ threadId: sessionId });
    }
  }
  const transcript = paddockThreadTranscript(session, pages);
  const rows = transcript.items.reduce((total, row) => total + byteLength(row) + 1, 0);
  if (rows > TRANSCRIPT_ROWS_LIMIT_BYTES) {
    throw new ThreadTranscriptTooLargeError({ threadId: sessionId });
  }
  return transcript;
}
