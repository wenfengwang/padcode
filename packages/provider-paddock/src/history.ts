import type { Event as PaddockEvent, Paddock } from "@paddockai/server";

/** A message of a Paddock session's conversation, as a thread shows it. */
export interface PaddockHistoryMessage {
  /** The Paddock message id. */
  readonly id: string;
  readonly role: "user" | "assistant" | "reasoning";
  readonly text: string;
  readonly occurredAt: string;
}

/** The event types that carry a session's conversation. */
export const HISTORY_EVENT_TYPES = ["message.created", "message.queued"] as const;

/**
 * Folds a session's message events, in log order, into its conversation: the user's text as it
 * was queued, the agent's text, final result and reasoning. A harness may end a turn with a
 * result that repeats its last text; that repeat is left out. Text is kept as it is, even empty.
 * Only the main thread's messages are kept; a subagent thread's text is not the conversation.
 */
export function foldPaddockHistory(
  events: Iterable<Pick<PaddockEvent, "type" | "threadId" | "turnId" | "occurredAt" | "data">>,
): Array<PaddockHistoryMessage> {
  const out: Array<PaddockHistoryMessage> = [];
  const lastText = new Map<string, string>();
  for (const event of events) {
    if (event.threadId !== null && event.threadId !== "main") continue;
    const message = (
      event.data as { message?: { id?: unknown; kind?: unknown; content?: { text?: unknown } } }
    ).message;
    if (!message || typeof message.id !== "string") continue;
    const text = typeof message.content?.text === "string" ? message.content.text : "";
    const turn = event.turnId;
    let role: PaddockHistoryMessage["role"] | undefined;
    if (event.type === "message.queued") {
      if (message.kind === "user.text") role = "user";
    } else if (event.type === "message.created") {
      if (message.kind === "assistant.text") role = "assistant";
      else if (message.kind === "assistant.reason") role = "reasoning";
      else if (
        message.kind === "assistant.result" &&
        (turn === null || lastText.get(turn) !== text.trim())
      )
        role = "assistant";
    }
    if (!role) continue;
    if (role === "assistant" && turn !== null) lastText.set(turn, text.trim());
    out.push({ id: message.id, role, text, occurredAt: event.occurredAt });
  }
  return out;
}

/** Reads a session's conversation from the agent's event log, oldest first. */
export async function readPaddockHistory(
  api: Paddock,
  agentId: string,
  sessionId: string,
): Promise<Array<PaddockHistoryMessage>> {
  const events: Array<PaddockEvent> = [];
  let after = 0;
  for (let page = 0; page < 200; page++) {
    const result = await api.agents.events(agentId, {
      session: sessionId,
      after,
      types: [...HISTORY_EVENT_TYPES],
      limit: 500,
    });
    events.push(...result.data);
    if (result.nextCursor === null) break;
    after = Number(result.nextCursor);
  }
  return foldPaddockHistory(events);
}
