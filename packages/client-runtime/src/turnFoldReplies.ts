import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { looksLikeInterimNarration } from "@t3tools/shared/orchestrationV2Timeline";

type AssistantReply = {
  readonly kind: "assistant";
  readonly id: string;
  readonly text: string;
  readonly phase?: Extract<OrchestrationV2TurnItem, { type: "assistant_message" }>["phase"];
  readonly interrupted?: boolean;
};

export type TurnFoldReplyEntry =
  | AssistantReply
  | { readonly kind: "question-answer" | "interactive-pause" | "reasoning" | "work" };

const INTERACTIVE_TOOL_RE = /(?:^|[._:/-])(?:askuserquestion|ask_question|request_secret)$/i;
const INTERACTIVE_REQUEST_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "user_input_request",
  "approval_request",
  "secret_request",
  "link_request",
  "feedback_request",
  "handoff_request",
]);

export function assistantFoldReplyEntry(
  id: string,
  text: string,
  item: OrchestrationV2TurnItem | undefined,
): AssistantReply {
  return {
    kind: "assistant",
    id,
    text,
    phase: item?.type === "assistant_message" ? item.phase : undefined,
    interrupted: item?.status === "interrupted" || item?.status === "failed",
  };
}

export function turnItemFoldReplyEntry(
  item: OrchestrationV2TurnItem | undefined,
): TurnFoldReplyEntry {
  if (item?.type === "reasoning") return { kind: "reasoning" };
  if (item?.type === "user_input_request" && item.questionAnswer !== undefined) {
    return { kind: "question-answer" };
  }
  if (
    item !== undefined &&
    (INTERACTIVE_REQUEST_TYPES.has(item.type) ||
      (item.type === "dynamic_tool" && INTERACTIVE_TOOL_RE.test(item.toolName ?? "")))
  ) {
    return { kind: "interactive-pause" };
  }
  return { kind: "work" };
}

const MAX_BRIEF_REPLY_LENGTH = 260;
const RICH_STRUCTURE_RE = /(?:^#{1,6}\s+\S|^```|^\|.+\|\s*$)/m;
const LIST_MARKER_RE = /^\s*(?:[-*+]|\d+\.)\s+(?=\S)/gm;

function structured(text: string): boolean {
  return RICH_STRUCTURE_RE.test(text) || (text.match(LIST_MARKER_RE)?.length ?? 0) >= 2;
}

function substantive(text: string): boolean {
  if (structured(text)) return true;
  if (text.length < 320 && !text.includes("\n\n") && looksLikeInterimNarration(text)) return false;
  return (
    text.length >= 120 ||
    (text.replace(LIST_MARKER_RE, "").match(/\p{Sentence_Terminal}+/gu)?.length ?? 0) >= 2
  );
}

// A full structured reply can stand on its own even when the next reply is also an answer.
// For less conclusive text, look at the steer or sign-off in this segment, not intervening tools.
function retainSegment(replies: AssistantReply[], steered: boolean, retained: Set<string>) {
  const last = replies.at(-1);
  if (!last) return;
  if (
    !steered &&
    (last.interrupted || last.phase === "commentary" || last.phase === "partial_answer")
  ) {
    for (const reply of replies) retained.add(reply.id);
    return;
  }
  const closing = last.text.trim();
  const signOff = closing.length <= MAX_BRIEF_REPLY_LENGTH && !structured(closing);
  for (const reply of replies) {
    if (reply.phase === "final_answer" || reply.interrupted) {
      retained.add(reply.id);
    } else if (reply.phase === undefined && (reply !== last || steered)) {
      const text = reply.text.trim();
      const standalone = text.length > MAX_BRIEF_REPLY_LENGTH && structured(text);
      const beforeSignOff = signOff && text.length >= closing.length * 1.5;
      if (standalone || ((reply === last || beforeSignOff) && substantive(text))) {
        retained.add(reply.id);
      }
    }
  }
}

export function selectRetainedTurnFoldAssistantIds<T>(
  group: {
    readonly entries: readonly T[];
    readonly steerSegments: readonly { startIndex: number }[];
  },
  project: (entry: T) => readonly TurnFoldReplyEntry[],
): ReadonlySet<string> {
  const retained = new Set<string>();
  const replies: AssistantReply[] = [];
  let context: AssistantReply | undefined;
  let paused = false;
  let steer = 0;
  for (let i = 0; i <= group.entries.length; i++) {
    if (i === group.steerSegments[steer]?.startIndex) {
      if (context && paused) retained.add(context.id);
      retainSegment(replies, true, retained);
      replies.length = 0;
      context = undefined;
      steer++;
    }
    if (i === group.entries.length) break;
    for (const entry of project(group.entries[i]!)) {
      if (entry.kind === "assistant") {
        replies.push(entry);
        context = entry.phase === "commentary" ? undefined : entry;
        paused = false;
      } else if (entry.kind === "work") {
        context = undefined;
      } else if (entry.kind === "question-answer" || entry.kind === "interactive-pause") {
        if (context && entry.kind === "question-answer") retained.add(context.id);
        paused = true;
      }
    }
  }
  retainSegment(replies, false, retained);
  return retained;
}
