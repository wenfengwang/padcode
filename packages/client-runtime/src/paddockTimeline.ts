import type {
  LiveContext,
  CompactionItem,
  ErrorItem,
  InputItem,
  Item,
  KilledReason,
  Marker,
  PendingQuestion,
  PlanSnapshotItem,
  Question,
  QuestionAnswer,
  QuestionItem,
  ReasoningItem,
  Session,
  Task,
  TextItem,
  Thread,
  ThreadRefItem,
  ToolCallItem,
  TurnHead,
  UnknownReason,
} from "@paddockai/client";
import {
  ChatAttachmentId,
  deletedSandboxWorkspaceMessage,
  GuestMessageId,
  isOrchestrationV2WorkActive,
  MessageId,
  OrchestrationMessageContext,
  NodeId,
  PlanId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2FileChangeDetail,
  type OrchestrationV2Notification,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2RoutineNotice,
  type OrchestrationV2RunStatus,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type OrchestrationV2TurnItemStatus,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import type { Entry } from "@paddockai/react";
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import {
  backgroundWorkNotification,
  type BackgroundWorkReport,
} from "@t3tools/provider-core/server/notification";
import { SCHEDULED_TASK_METADATA_KEY } from "@t3tools/padcode-api/contract/scheduledTasks";
import { turnFailureLabel } from "@t3tools/padcode-api/contract/threadAlerts";
import { AGENT_WORKSPACE_PATH, agentFolderPath } from "./agentFiles.ts";
import { PADDOCK_DRIVER } from "./providerClients.ts";
import { paddockChildThreadId } from "./paddockChildThreadRef.ts";
import { paddockFileSearchResults, paddockWebSearchResults } from "./paddockSearchResults.ts";
import { restoreAssistantCitationsFromProvider } from "@t3tools/shared/assistantCitations";
import * as DateTime from "effect/DateTime";
import { mFallback, msg, type M, type Msg } from "gt-i18n";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { PendingUserInputDraftAnswer } from "./state/pendingUserInput.ts";
import type { ThreadPendingUserInput, ThreadUserInputQuestion } from "./state/threadRequests.ts";
import { sentMessageView } from "./sentAttachment.ts";

/**
 * One entry of a Paddock thread timeline as the React SDK lists it: a turn with its items and
 * markers by position, or an item or marker outside any turn (queued input, task start, error,
 * sandbox and config changes).
 */
export type PaddockTimelineNode =
  | {
      readonly kind: "turn";
      readonly turn: TurnHead;
      readonly entries: ReadonlyArray<PaddockTimelineEntry>;
    }
  | PaddockTimelineEntry;

export type PaddockTimelineEntry =
  | { readonly kind: "item"; readonly item: Item }
  | { readonly kind: "marker"; readonly marker: Marker };

/** A Paddock session timeline and the threads and tasks its items refer to. */
export interface PaddockTimelineInput {
  readonly sessionId: string;
  readonly nodes: ReadonlyArray<PaddockTimelineNode>;
  readonly threads: ReadonlyMap<string, Thread>;
  readonly tasks: ReadonlyMap<string, Task>;
  readonly cwd?: string;
  /** The session's harness: the provider its subagents run on. */
  readonly harness: string;
  readonly resolve?: M;
}

const EPOCH = DateTime.makeUnsafe(0);

// Paddock reports the question itself as a question item.
const QUESTION_TOOL_NAME = "AskUserQuestion";

const PLAN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "TodoWrite",
  "TaskCreate",
  "TaskUpdate",
  "TaskList",
  "TaskGet",
  "update_plan",
]);

export interface PaddockAttachmentRef {
  readonly id: string;
  readonly messageId: string;
  readonly name: string;
  readonly mediaType: string;
}

/** The input a timeline attachment id (`paddockAttachmentRefs`) belongs to. */
export function paddockAttachmentMessageId(attachmentId: string): string {
  const index = attachmentId.lastIndexOf("-");
  return index < 0 ? attachmentId : attachmentId.slice(0, index);
}

interface SentInput {
  readonly id: string;
  readonly attachments: Parameters<typeof sentMessageView>[1];
}

export function paddockAttachmentRefs(item: SentInput): PaddockAttachmentRef[] {
  return item.attachments.map((attachment, index) => ({
    id: `${item.id}-${index}`,
    messageId: item.id,
    name: attachment.name,
    mediaType: attachment.mediaType,
  }));
}

/** The attachments of every input on the timeline, in timeline order. */
export function paddockTimelineAttachmentRefs(
  nodes: ReadonlyArray<PaddockTimelineNode>,
): PaddockAttachmentRef[] {
  return nodes.flatMap((node) =>
    (node.kind === "turn" ? node.entries : [node]).flatMap((entry) =>
      entry.kind === "item" && entry.item.kind === "input"
        ? paddockAttachmentRefs(entry.item as InputItem)
        : [],
    ),
  );
}

/** What a failed send says: a lost sandbox names the workspace it took with it. */
export function paddockSendFailureMessage(
  error: { readonly message: string; readonly reason?: string | null } | null,
  cwd: string,
): string | null {
  if (error === null) return null;
  return error.reason === "sandbox_lost" ? deletedSandboxWorkspaceMessage(cwd) : error.message;
}

/**
 * An input Paddock holds behind work and when the agent reads it. `steer`: steered into the running
 * turn, which reads it at its next step, after the running command. `next_turn`: the next turn
 * takes it, as it does one queued during or behind a compact turn, which takes no other input, or
 * one the turn it was queued during ended without reading.
 */
export interface PaddockQueuedInput {
  readonly input: InputItem;
  readonly delivery: "steer" | "next_turn";
}

function isCompactInput(entry: PaddockTimelineEntry): boolean {
  return (
    entry.kind === "item" &&
    entry.item.kind === "input" &&
    (entry.item as InputItem).message.kind === "user.compact"
  );
}

/**
 * The main timeline's queued inputs that wait behind work, in queue order: those queued while a
 * turn ran, and those behind a compact request. A new turn takes every other queued input at once
 * (264 §4.1), so one queued while the thread was idle is already sent.
 */
function heldInputs(nodes: ReadonlyArray<PaddockTimelineNode>): ReadonlyArray<InputItem> {
  const latest = nodes.findLast((node) => node.kind === "turn");
  let behindCompact =
    latest?.kind === "turn" && latest.turn.endedAt === null && latest.entries.some(isCompactInput);
  const held: InputItem[] = [];
  for (const node of nodes) {
    if (node.kind !== "item" || node.item.kind !== "input" || node.item.state !== "queued") {
      continue;
    }
    const input = node.item as InputItem;
    if (input.queuedDuringTurn !== null || behindCompact) held.push(input);
    if (input.message.kind === "user.compact") behindCompact = true;
  }
  return held;
}

/** The main timeline's inputs Paddock holds behind work, in queue order. */
export function paddockQueuedInputs(view: {
  readonly nodes: ReadonlyArray<PaddockTimelineNode>;
  readonly openTurnId: string | null;
}): ReadonlyArray<PaddockQueuedInput> {
  const open = view.nodes.findLast(
    (node) => node.kind === "turn" && node.turn.id === view.openTurnId,
  );
  const steeringTurnId =
    open?.kind === "turn" && open.entries.some(isCompactInput) ? null : view.openTurnId;
  return heldInputs(view.nodes).map((input) => ({
    input,
    delivery:
      steeringTurnId !== null && input.queuedDuringTurn === steeringTurnId ? "steer" : "next_turn",
  }));
}

/** Why Send now, Edit and Remove do nothing for an input Paddock holds. */
export function paddockQueuedInputBlockedReasons(
  delivery: PaddockQueuedInput["delivery"],
  resolve: M = mFallback,
): { readonly sendNow: string; readonly change: string } {
  return {
    sendNow:
      delivery === "steer"
        ? resolve(
            msg(
              "Already sent into the current turn. The agent reads it after the running command finishes.",
            ),
          )
        : resolve(msg("Already sent. The agent reads it when its next turn starts.")),
    change: resolve(msg("Already sent, so it can't be edited or removed.")),
  };
}

export function stampTime(stamp: {
  readonly occurredAt: string | null;
  readonly recordedAt: string | null;
}) {
  const iso = stamp.occurredAt ?? stamp.recordedAt;
  return iso === null ? EPOCH : DateTime.makeUnsafe(iso);
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function nonEmpty(value: string | null | undefined, fallback: string): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : fallback;
}

function paddockToolOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (output === null || output === undefined) return "";
  if (Array.isArray(output)) {
    return output
      .map((part) => {
        const value = record(part);
        return typeof value.text === "string" ? value.text : JSON.stringify(part);
      })
      .join("");
  }
  const value = record(output);
  if (typeof value.stdout === "string" || typeof value.stderr === "string") {
    return [value.stdout, value.stderr]
      .filter((part) => typeof part === "string" && part)
      .join("\n");
  }
  if (typeof value.output === "string") return value.output;
  if (typeof value.text === "string") return value.text;
  return JSON.stringify(output);
}

function shellCommand(input: unknown, rawName: string): string {
  const args = record(input);
  const command = args.command;
  if (Array.isArray(command)) {
    return command.filter((part) => typeof part === "string").join(" ");
  }
  return text(command) ?? text(args.cmd) ?? rawName;
}

function toolStatus(item: ToolCallItem): OrchestrationV2TurnItemStatus {
  switch (item.state) {
    case "running":
      return "running";
    case "done":
      return item.result?.isError ? "failed" : "completed";
    case "error":
      return "failed";
    case "unfinished":
      return "interrupted";
  }
}

export function paddockThreadStatus(state: Thread["state"]): OrchestrationV2TurnItemStatus {
  switch (state) {
    case "running":
    case "unknown":
      return "running";
    case "idle":
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "stopped":
    case "killed":
      return "interrupted";
  }
}

export function paddockTaskStatus(state: Task["state"]): OrchestrationV2TurnItemStatus {
  switch (state) {
    case "running":
    case "unknown":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "stopped":
    case "killed":
      return "interrupted";
  }
}

function questionStatus(state: QuestionItem["state"]): OrchestrationV2TurnItemStatus {
  switch (state) {
    case "pending":
      return "waiting";
    case "answered":
      return "completed";
    case "dismissed":
    case "timed_out":
    case "closed":
      return "cancelled";
  }
}

function paddockQuestion(question: Question): ThreadUserInputQuestion {
  return {
    id: question.id,
    header: nonEmpty(question.header, "Question"),
    question: nonEmpty(question.prompt, "The agent has a question."),
    options: question.options.map((option) => ({
      label: nonEmpty(option.label, option.id),
      description: nonEmpty(option.description, nonEmpty(option.label, option.id)),
      value: option.id,
    })),
    multiSelect: question.multiSelect,
    allowCustomAnswer: question.freeText || question.options.length === 0,
  };
}

/** A Paddock error type as the T3 failure class: a rate limit is a usage limit. */
export function paddockFailureClass(errorType: string): OrchestrationV2ProviderFailure["class"] {
  switch (errorType) {
    case "rate_limited":
      return "usage_limit";
    case "auth_failed":
      return "permission_error";
    case "context_too_long":
      return "validation_error";
    default:
      return "provider_error";
  }
}

export function paddockErrorTitle(
  error: { readonly errorType: string; readonly httpStatus: number | null },
  resolve: M = mFallback,
): string {
  const title =
    turnFailureLabel(error.errorType, resolve) ??
    resolve(msg`Model request failed: ${{ type: error.errorType }}`);
  return error.httpStatus === null ? title : `${title} (${error.httpStatus})`;
}

function failureOf(error: {
  readonly errorType: ErrorItem["errorType"];
  readonly message: string;
  readonly retrying: boolean;
}): OrchestrationV2ProviderFailure {
  return {
    class: paddockFailureClass(error.errorType),
    message: nonEmpty(error.message, error.errorType.replaceAll("_", " ")).slice(0, 4_096),
    code: error.errorType,
    retryable: error.retrying,
  };
}

type AssistantPhase = "commentary" | "partial_answer" | "final_answer";

interface Context {
  readonly sessionId: ThreadId;
  readonly provider: ProviderInstanceId;
  readonly runId: RunId | null;
  readonly ordinal: number;
  readonly threads: PaddockTimelineInput["threads"];
  readonly triggerLabel: (id: string) => string | undefined;
  readonly tasks: PaddockTimelineInput["tasks"];
  readonly phases: ReadonlyMap<string, AssistantPhase>;
  readonly resolve: M;
}

function base(
  item: { readonly id: string; readonly at: Item["at"] },
  ctx: Context,
  status: OrchestrationV2TurnItemStatus,
  completedAt: DateTime.Utc | null,
  title: string | null = null,
) {
  const startedAt = stampTime(item.at);
  return {
    id: TurnItemId.make(item.id),
    threadId: ctx.sessionId,
    runId: ctx.runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: ctx.ordinal,
    status,
    title,
    startedAt,
    completedAt,
    updatedAt: completedAt ?? startedAt,
  };
}

const MessageContextJson = Schema.toCodecJson(OrchestrationMessageContext);
const encodeMessageContext = Schema.encodeSync(MessageContextJson);
const decodeMessageContext = Schema.decodeUnknownOption(MessageContextJson);

/**
 * The metadata of a user message: the text as written, with its assistant quote links and the
 * chips' inline references, and the chips when there are any. The message's own text is what the
 * agent reads.
 */
export function paddockMessageMetadata(
  text: string,
  context: OrchestrationMessageContext | undefined,
): Record<string, unknown> {
  return context && context.records.length > 0
    ? { text, context: encodeMessageContext(context) }
    : { text };
}

/**
 * What a user message shows: the text and chips of its metadata when the app wrote them, else the
 * message's text with its assistant quotes read back into quote links.
 */
export function paddockMessageView(
  text: string,
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): { readonly text: string; readonly context?: OrchestrationMessageContext } {
  const written = metadata?.text;
  if (typeof written !== "string") return { text: restoreAssistantCitationsFromProvider(text) };
  const context = Option.getOrUndefined(decodeMessageContext(metadata?.context));
  // Message metadata is sender-writable. Only the input's actor can supply attribution.
  return context && context.records.length > 0
    ? { text: written, context: { version: context.version, records: context.records } }
    : { text: written };
}

const SYSTEM_INPUT_NOTICES: Record<NonNullable<InputItem["message"]["reason"]>, Msg | string> = {
  interrupted: msg("The previous turn was interrupted; the agent was asked to continue it."),
  rolled_back: msg(
    "The sandbox woke from an older snapshot; changes made after that snapshot are gone.",
  ),
  recreated: msg(
    "The sandbox was recreated; the workspace is new and the earlier conversation is gone.",
  ),
  conversation_lost: msg("The earlier conversation could not be restored; the agent starts over."),
};

function systemInputItem(item: InputItem, ctx: Context): OrchestrationV2TurnItem | null {
  const reason = item.message.reason;
  const message =
    reason === null ? text(item.message.text) : ctx.resolve(SYSTEM_INPUT_NOTICES[reason]);
  if (message === undefined) return null;
  return {
    ...base(item, ctx, "completed", stampTime(item.at)),
    type: "system_notice",
    message,
    level: reason === "interrupted" ? "info" : "warning",
  };
}

function actorName(actor: InputItem["actor"]) {
  return text(actor.name?.split("@", 1)[0]?.trim());
}

function isGuestActor(actor: InputItem["actor"]) {
  return actor.kind === "user" && actor.id?.startsWith("guest_") === true;
}

/**
 * A user's input as people read it, sent or still queued: the written text, the context with each
 * chip bound to the attachment it was sent with, and those attachments.
 */
export function paddockInputMessage(
  item: InputItem,
  resolve: M,
): Pick<
  Extract<OrchestrationV2TurnItem, { type: "user_message" }>,
  "text" | "context" | "attachments" | "createdBy" | "creationSource" | "author" | "scheduledTaskId"
> {
  const sent = paddockSentMessage(item, item.message.text ?? "", item.message.metadata);
  const { actor } = item;
  if (actor.kind === "agent") return { ...sent, createdBy: "agent", creationSource: "provider" };
  const name = actorName(actor);
  if (isGuestActor(actor)) {
    const guest = {
      guestMessageId: GuestMessageId.make(item.id),
      name: name ?? resolve(msg("Guest")),
      text: sent.text,
    };
    return {
      ...sent,
      createdBy: "user",
      creationSource: "web",
      context: { version: 1, records: [], ...sent.context, guest },
    };
  }
  const userId = actor.kind === "user" ? (text(actor.id) ?? null) : null;
  const taskId = item.message.metadata[SCHEDULED_TASK_METADATA_KEY];
  return {
    ...sent,
    createdBy: actor.kind === "system" ? "system" : "user",
    creationSource: "web",
    author: {
      userId,
      name:
        name ?? text(userId?.split("@", 1)[0]?.trim().slice(-8)) ?? resolve(msg("User message")),
    },
    ...(actor.kind === "user" && typeof taskId === "string" && taskId !== ""
      ? { scheduledTaskId: ScheduledTaskId.make(taskId) }
      : {}),
  };
}

export function paddockSentMessage(
  item: SentInput,
  text: string,
  metadata: Readonly<Record<string, unknown>> | undefined,
) {
  return sentMessageView(
    paddockMessageView(text, metadata),
    item.attachments,
    paddockAttachmentRefs(item).map((ref) => ChatAttachmentId.make(ref.id)),
  );
}

function inputItem(item: InputItem, ctx: Context, held: boolean): OrchestrationV2TurnItem | null {
  if (item.message.kind === "system") return systemInputItem(item, ctx);
  if (item.message.kind !== "user.text") return null;
  const status: OrchestrationV2TurnItemStatus =
    item.state === "accepted"
      ? "completed"
      : item.state === "queued"
        ? "pending"
        : item.state === "cancelled"
          ? "cancelled"
          : "failed";
  return {
    ...base(item, ctx, status, item.state === "accepted" ? stampTime(item.at) : null),
    type: "user_message",
    messageId: MessageId.make(item.id),
    inputIntent:
      held || item.state === "cancelled"
        ? "queued_turn"
        : item.turnId !== null && item.turnId === item.queuedDuringTurn
          ? "steer"
          : "turn_start",
    ...paddockInputMessage(item, ctx.resolve),
  };
}

function textItem(item: TextItem, ctx: Context): OrchestrationV2TurnItem | null {
  if (item.state === "superseded") return null;
  const streaming = item.state === "streaming";
  const phase = ctx.phases.get(item.id);
  return {
    ...base(
      item,
      ctx,
      streaming ? "running" : item.state === "unfinished" ? "interrupted" : "completed",
      streaming ? null : stampTime(item.at),
    ),
    type: "assistant_message",
    ...(phase === undefined ? {} : { phase }),
    messageId: MessageId.make(item.id),
    text: item.text,
    streaming,
  };
}

function harnessPhase(item: TextItem): AssistantPhase | undefined {
  switch (item.phase) {
    case "commentary":
    case "partial_answer":
    case "final_answer":
      return item.phase;
  }
  return item.stopReason === "toolUse" ? "commentary" : undefined;
}

/**
 * Which texts of a turn are its answer. Codex marks each text with a phase and Pi with its stop
 * reason; Claude Code reports the answer as the turn's result. A settled turn no harness marked
 * answers with its last text.
 */
export function paddockTextPhases(
  turn: TurnHead,
  entries: ReadonlyArray<PaddockTimelineEntry>,
): ReadonlyMap<string, AssistantPhase> {
  const texts = entries.flatMap((entry) =>
    entry.kind === "item" && entry.item.kind === "text" && entry.item.state !== "superseded"
      ? [entry.item as TextItem]
      : [],
  );
  const phases = new Map<string, AssistantPhase>();
  for (const item of texts) {
    const phase = harnessPhase(item);
    if (phase !== undefined) phases.set(item.id, phase);
  }
  const stopped = texts.findLast((item) => item.stopReason === "stop");
  if (stopped !== undefined && !phases.has(stopped.id)) phases.set(stopped.id, "final_answer");
  if (turn.state === "running") return phases;
  if (turn.results.length > 1) {
    // Claude can report several results in a single turn. Equal text after a result belongs
    // to a later response, so only match the last text in that result's position interval.
    let cursor = 0;
    for (const result of turn.results) {
      const start = cursor;
      while (cursor < texts.length && texts[cursor]!.position < result.position) cursor++;
      const candidate = cursor > start ? texts[cursor - 1] : undefined;
      if (
        candidate?.state === "complete" &&
        !phases.has(candidate.id) &&
        result.subtype === "success" &&
        !result.isError &&
        candidate.text.trim() === text(result.text)?.trim()
      ) {
        phases.set(candidate.id, "final_answer");
      }
    }
  }
  if ([...phases.values()].includes("final_answer")) return phases;
  const result = turn.results.length === 1 ? text(turn.results[0]?.text)?.trim() : undefined;
  const answer =
    (result === undefined ? undefined : texts.findLast((item) => item.text.trim() === result)) ??
    (turn.state === "completed" ? texts.findLast((item) => !phases.has(item.id)) : undefined);
  if (answer !== undefined) phases.set(answer.id, "final_answer");
  return phases;
}

function reasoningItem(item: ReasoningItem, ctx: Context): OrchestrationV2TurnItem | null {
  if (item.state === "superseded" || item.text.trim() === "") return null;
  const streaming = item.state === "streaming";
  return {
    ...base(item, ctx, streaming ? "running" : "completed", streaming ? null : stampTime(item.at)),
    type: "reasoning",
    text: item.text,
    streaming,
  };
}

const END_REASONS: Readonly<Record<string, Msg | string>> = {
  daemon_restart: msg("Stopped: the agent's runtime restarted."),
  daemon_crash: msg("Stopped: the agent's runtime crashed."),
  daemon_update: msg("Stopped: the agent's runtime was upgraded."),
  daemon_hung: msg("Stopped: the agent's runtime stopped responding."),
  cold_boot: msg("Stopped: the sandbox restarted."),
  sandbox_lost: msg("Stopped: the sandbox was lost."),
  rolled_back: msg("Stopped: the sandbox was rolled back."),
  recreated: msg("Stopped: the sandbox was recreated."),
  session_deleted: msg("Stopped: the session was deleted."),
  stopped: msg("Stopped."),
  superseded: msg("Stopped: replaced by a newer run."),
  not_running: msg("Stopped: it was no longer running."),
  daemon_unreachable: msg("Unknown: the agent's runtime cannot be reached."),
  sandbox_asleep: msg("Unknown: the sandbox is asleep."),
} satisfies Record<KilledReason | UnknownReason, Msg | string>;

function endReason(reason: string | null, resolve: M): string | undefined {
  if (reason === null) return undefined;
  const known = END_REASONS[reason];
  return known === undefined
    ? resolve(msg`Ended: ${{ reason: reason.replaceAll("_", " ") }}.`)
    : resolve(known);
}

const HAND_BACK_FRAME = "[Subagent hand-back]";
const HAND_BACK_REPORT = "The report follows:\n";
const CLAUDE_SUBAGENT_TRAILER =
  /\nagentId: \S+ \(use SendMessage[^\n]*(?:\n<usage>[\s\S]*<\/usage>)?\s*$/;

/**
 * A Claude Code subagent's report without the harness framing: the hand-back preamble, the two-space
 * indent of the report lines and the agentId/usage trailer after them.
 */
export function subagentReport(output: string): string {
  const normalized = output.replaceAll("\r\n", "\n");
  const start = normalized.startsWith(HAND_BACK_FRAME) ? normalized.indexOf(HAND_BACK_REPORT) : -1;
  if (start === -1) return normalized.replace(CLAUDE_SUBAGENT_TRAILER, "").trim();
  return normalized
    .slice(start + HAND_BACK_REPORT.length)
    .replace(CLAUDE_SUBAGENT_TRAILER, "")
    .split("\n")
    .map((line) => (line.startsWith("  ") ? line.slice(2) : line))
    .join("\n")
    .trim();
}

function reportText(value: unknown): string | undefined {
  const output = text(value);
  return output === undefined ? undefined : text(subagentReport(output));
}

function subagentItem(
  item: { readonly id: string; readonly at: Item["at"] },
  threadId: string | null,
  thread: Thread | undefined,
  spawn: {
    readonly status: OrchestrationV2TurnItemStatus;
    readonly progress: string | null;
    readonly output: string | undefined;
  },
  ctx: Context,
): OrchestrationV2TurnItem {
  const status = thread ? paddockThreadStatus(thread.state) : spawn.status;
  const done = status !== "running" && status !== "waiting" && status !== "pending";
  const spawnResult =
    threadId === null || (thread !== undefined && thread.background !== true && done)
      ? reportText(spawn.output)
      : undefined;
  const result =
    reportText(thread?.result) ??
    text(thread?.error) ??
    spawnResult ??
    (done ? endReason(thread?.reason ?? null, ctx.resolve) : undefined);
  return {
    ...base(
      item,
      ctx,
      status,
      done ? (thread?.endedAt ? stampTime(thread.endedAt) : stampTime(item.at)) : null,
      thread?.description ?? thread?.agentType ?? null,
    ),
    type: "subagent",
    subagentId: NodeId.make(thread?.id ?? item.id),
    origin: "provider_native",
    driver: PADDOCK_DRIVER,
    providerInstanceId: ctx.provider,
    childThreadId:
      threadId === null ? null : paddockChildThreadId({ sessionId: ctx.sessionId, threadId }),
    prompt: thread?.prompt ?? thread?.description ?? "",
    ...(spawn.progress ? { progress: spawn.progress } : {}),
    result: result ?? null,
  };
}

/** What a subagent card's details show beyond its row: the agent kind and the model it ran on. */
export interface PaddockSubagentFacts {
  readonly agentType: string | null;
  readonly model: string | null;
  readonly requestedModel: string | null;
}

/** The facts of each subagent thread on the timeline, by the subagent id its row carries. */
export function paddockSubagentFacts(
  input: PaddockTimelineInput,
  rows = paddockVisibleTurnItems(input),
): ReadonlyMap<string, PaddockSubagentFacts> {
  if (input.threads.size === 0) return NO_SUBAGENT_FACTS;
  const calls = spawnCalls(input.nodes);
  const facts = new Map<string, PaddockSubagentFacts>();
  for (const { item } of rows) {
    if (item.type !== "subagent") continue;
    const thread = input.threads.get(item.subagentId);
    if (!thread) continue;
    const requested = text(record(calls.get(thread.id)?.input).model)?.trim();
    facts.set(thread.id, {
      agentType: thread.agentType,
      model: thread.model,
      requestedModel:
        requested !== undefined &&
        thread.model !== null &&
        (/\d/.test(requested) ? requested !== thread.model : !thread.model.includes(requested))
          ? requested
          : null,
    });
  }
  return facts;
}

/** The model a Paddock subagent was asked for, which its row carries only when it ran on another. */
export function paddockRequestedModel(
  subagent: Pick<OrchestrationV2Subagent, "driver" | "modelSelection">,
): string | null {
  return subagent.driver === PADDOCK_DRIVER ? (subagent.modelSelection?.model ?? null) : null;
}

function addSpawnCall(calls: Map<string, ToolCallItem>, entry: PaddockTimelineEntry) {
  if (entry.kind !== "item" || entry.item.kind !== "tool_call") return;
  const call = entry.item as ToolCallItem;
  if (call.tool === "subagent" && call.spawnedThreadId) calls.set(call.spawnedThreadId, call);
}

const turnSpawnCalls = new WeakMap<PaddockTimelineNode, ReadonlyMap<string, ToolCallItem>>();

const timelineSpawnCalls = new WeakMap<
  ReadonlyArray<PaddockTimelineNode>,
  ReadonlyMap<string, ToolCallItem>
>();

/** The subagent tool calls on the timeline, by the thread each spawned; read once per turn node. */
function spawnCalls(nodes: ReadonlyArray<PaddockTimelineNode>): ReadonlyMap<string, ToolCallItem> {
  const known = timelineSpawnCalls.get(nodes);
  if (known !== undefined) return known;
  const calls = new Map<string, ToolCallItem>();
  for (const node of nodes) {
    if (node.kind !== "turn") {
      addSpawnCall(calls, node);
      continue;
    }
    let own = turnSpawnCalls.get(node);
    if (own === undefined) {
      const found = new Map<string, ToolCallItem>();
      for (const entry of node.entries) addSpawnCall(found, entry);
      own = found;
      turnSpawnCalls.set(node, own);
    }
    for (const [threadId, call] of own) calls.set(threadId, call);
  }
  timelineSpawnCalls.set(nodes, calls);
  return calls;
}

function fileChanges(
  item: ToolCallItem,
  args: Record<string, unknown>,
  path: string | undefined,
): OrchestrationV2FileChangeDetail[] {
  if (!item.result || item.result.isError) return [];
  if (item.tool === "file_patch" && Array.isArray(args.changes)) {
    return args.changes.flatMap((value) => {
      const { path, movePath, kind } = record(value);
      const file = text(path);
      if (!file || (kind !== "add" && kind !== "update" && kind !== "delete")) return [];
      const moved = kind === "update" && text(movePath);
      return [{ operation: kind, path: moved || file, ...(moved ? { oldPath: file } : {}) }];
    });
  }
  const report = record(item.result.report);
  if ((text(report.type) ?? text(report.filePath)) !== undefined && path) {
    return [{ operation: report.type === "create" ? "add" : "update", path }];
  }
  // Older recorded results carry normalized files instead of a harness edit report.
  const files = record(item.result).files;
  if (!Array.isArray(files)) return [];
  return files.flatMap((value) => {
    const { path, change, from } = record(value);
    const file = text(path);
    if (!file) return [];
    const oldPath = text(from);
    const operation = change === "added" ? "add" : change === "deleted" ? "delete" : "update";
    return [{ operation, path: file, ...(oldPath ? { oldPath } : {}) }];
  });
}

function toolCallItem(item: ToolCallItem, ctx: Context): OrchestrationV2TurnItem | null {
  if (PLAN_TOOL_NAMES.has(item.rawName) || item.rawName === QUESTION_TOOL_NAME) return null;
  const status = toolStatus(item);
  const completedAt = item.result ? stampTime(item.result.at) : null;
  const common = base(item, ctx, status, status === "running" ? null : completedAt);
  const args = record(item.input);
  const output = item.result ? paddockToolOutputText(item.result.output) : undefined;
  switch (item.tool) {
    case "shell": {
      const shown = output ?? item.progress ?? undefined;
      return {
        ...common,
        type: "command_execution",
        input: shellCommand(item.input, item.rawName),
        ...(shown === undefined ? {} : { output: shown }),
        ...(item.result?.isError ? { outputIndicatesFailure: true } : {}),
      };
    }
    case "file_edit":
    case "file_write":
    case "file_patch": {
      const oldStr = text(args.old_string);
      const newStr =
        text(args.new_string) ?? (item.tool === "file_write" ? text(args.content) : undefined);
      const diffStr =
        text(args.patch) ??
        text(args.diff) ??
        (item.tool === "file_patch" ? text(args.input) : undefined);
      const path =
        text(record(item.result?.report).filePath) ??
        text(args.file_path) ??
        text(args.path) ??
        text(args.notebook_path) ??
        text(args.file);
      const changes = fileChanges(item, args, path);
      return {
        ...common,
        type: "file_change",
        fileName: changes[0]?.path ?? path ?? item.rawName,
        ...(oldStr === undefined ? {} : { oldStr }),
        ...(newStr === undefined ? {} : { newStr }),
        ...(diffStr === undefined ? {} : { diffStr }),
        ...(changes.length > 0 ? { changes } : {}),
      };
    }
    case "glob":
    case "grep": {
      const pattern = text(args.pattern) ?? text(args.query);
      const results = item.result
        ? paddockFileSearchResults(
            { tool: item.tool, args, isError: item.result.isError },
            output ?? "",
          )
        : [];
      return {
        ...common,
        type: "file_search",
        ...(pattern === undefined ? {} : { pattern }),
        ...(results.length === 0 ? {} : { results }),
      };
    }
    case "web_search": {
      const query = text(args.query) ?? text(args.q);
      const results = item.result
        ? paddockWebSearchResults(item.result.output, item.result.isError)
        : [];
      return {
        ...common,
        type: "web_search",
        ...(query === undefined ? {} : { patterns: [query] }),
        ...(results.length === 0 ? {} : { results }),
      };
    }
    case "subagent":
      return subagentItem(
        item,
        item.spawnedThreadId,
        item.spawnedThreadId ? ctx.threads.get(item.spawnedThreadId) : undefined,
        { status, progress: item.progress, output },
        ctx,
      );
    default: {
      const mcp = mcpToolPresentation({ toolName: item.rawName });
      return {
        ...common,
        ...(mcp.title === undefined ? {} : { title: mcp.title }),
        ...(mcp.toolIcon === undefined ? {} : { toolIcon: mcp.toolIcon }),
        ...(mcp.toolSource === undefined ? {} : { toolSource: mcp.toolSource }),
        type: "dynamic_tool",
        toolName: nonEmpty(item.rawName, item.tool),
        input: item.input ?? null,
        ...(item.result ? { output: item.result.output } : {}),
      };
    }
  }
}

function isPlanEntry(
  entry: PaddockTimelineEntry,
): entry is { readonly kind: "item"; readonly item: PlanSnapshotItem } {
  return entry.kind === "item" && entry.item.kind === "plan";
}

function planSteps(id: string, entries: PlanSnapshotItem["entries"]) {
  return entries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entry.text.trim() !== "")
    .map(({ entry, index }) => ({
      id: `${id}:${index}`,
      text: entry.text.trim(),
      status: entry.status === "in_progress" ? ("running" as const) : entry.status,
    }));
}

export function paddockThreadTaskList(thread: Thread | undefined) {
  if (!thread?.plan) return null;
  const steps = planSteps(thread.id, thread.plan);
  return steps.length === 0 ? null : { steps };
}

function planItem(first: PlanSnapshotItem, ctx: Context, latest = first) {
  return {
    ...base(first, ctx, "completed", stampTime(latest.at)),
    type: "todo_list" as const,
    planId: PlanId.make(first.id),
    steps: planSteps(first.id, latest.entries),
  };
}

function threadRefItem(
  item: ThreadRefItem,
  ctx: Context,
  spawnedByToolCall: ReadonlyMap<string, unknown>,
): OrchestrationV2TurnItem | null {
  if (spawnedByToolCall.has(item.spawnedThreadId)) return null;
  const thread = ctx.threads.get(item.spawnedThreadId);
  return subagentItem(
    item,
    item.spawnedThreadId,
    thread,
    { status: "running", progress: null, output: undefined },
    ctx,
  );
}

function questionAnswerValue(question: Question, answer: QuestionAnswer): unknown {
  const values = [...answer.optionIds, ...(answer.text?.trim() ? [answer.text] : [])];
  return values.length === 1 && !question.multiSelect ? values[0] : values;
}

/** A question item's recorded answers as the answered-question history shows them; undefined until answered. */
export function paddockQuestionAnswer(
  item: QuestionItem,
): UserInputAttachmentAnswerPayload | undefined {
  if (item.state !== "answered" || item.answers === null) return undefined;
  const answered = item.questions.flatMap((question) => {
    const answer = item.answers?.[question.id];
    return answer && (answer.optionIds.length > 0 || answer.text?.trim())
      ? [[question, answer] as const]
      : [];
  });
  return {
    requestId: item.id,
    questionTextById: Object.fromEntries(
      answered.map(([question]) => [question.id, question.prompt]),
    ),
    answers: Object.fromEntries(
      answered.map(([question, answer]) => [question.id, questionAnswerValue(question, answer)]),
    ),
    attachmentsByQuestionId: {},
  };
}

/**
 * A question waiting in `session.summary.pendingQuestions`, as the composer's question panel
 * reads it; `askedAt` is its question item's time once read.
 */
export function paddockPendingUserInput(
  pending: PendingQuestion,
  askedAt: string | null,
): ThreadPendingUserInput {
  return {
    requestId: RuntimeRequestId.make(pending.id),
    createdAt: askedAt ?? "",
    questions: pending.questions.map(paddockQuestion),
    responseCapability: "live",
    dismissible: true,
  };
}

/** A `useQuestionForm` draft as the question panel's draft answers: option ids are the option values. */
export function paddockQuestionDraftAnswers(
  draft: Readonly<Record<string, QuestionAnswer>>,
): Record<string, PendingUserInputDraftAnswer> {
  return Object.fromEntries(
    Object.entries(draft).map(([questionId, answer]) => [
      questionId,
      {
        selectedOptionValues: answer.optionIds,
        ...(answer.text === undefined ? {} : { customAnswer: answer.text }),
      },
    ]),
  );
}

function questionItem(item: QuestionItem, ctx: Context): OrchestrationV2TurnItem {
  const status = questionStatus(item.state);
  const questionAnswer = paddockQuestionAnswer(item);
  return {
    ...base(item, ctx, status, item.answeredAt ? stampTime(item.answeredAt) : null),
    type: "user_input_request",
    requestId: RuntimeRequestId.make(item.id),
    questions: item.questions.map(paddockQuestion),
    ...(questionAnswer === undefined ? {} : { questionAnswer }),
  };
}

function compactionItem(item: CompactionItem, ctx: Context): OrchestrationV2TurnItem {
  return {
    ...base(item, ctx, "completed", stampTime(item.at)),
    type: "compaction",
    driver: PADDOCK_DRIVER,
    ...(item.tokensBefore === null ? {} : { beforeTokenCount: item.tokensBefore }),
    ...(item.tokensAfter === null ? {} : { afterTokenCount: item.tokensAfter }),
  };
}

function errorItem(item: ErrorItem, ctx: Context): OrchestrationV2TurnItem {
  return item.retrying
    ? retryRunItem(item, item, 1, "retrying", null, ctx)
    : {
        ...base(item, ctx, "failed", stampTime(item.at), paddockErrorTitle(item, ctx.resolve)),
        type: "error",
        failure: failureOf(item),
      };
}

type RetryOutcome = "retrying" | "failed" | "recovered" | "stopped";

const RETRY_STATUS = {
  retrying: "running",
  failed: "failed",
  recovered: "completed",
  stopped: "interrupted",
} as const satisfies Record<RetryOutcome, OrchestrationV2TurnItemStatus>;

function retryRunItem(
  first: ErrorItem,
  latest: ErrorItem,
  count: number,
  outcome: RetryOutcome,
  settledAt: DateTime.Utc | null,
  ctx: Context,
): OrchestrationV2TurnItem {
  return {
    ...base(
      first,
      ctx,
      RETRY_STATUS[outcome],
      outcome === "retrying" ? null : settledAt,
      paddockErrorTitle(
        { errorType: latest.errorType, httpStatus: latest.httpStatus ?? first.httpStatus },
        ctx.resolve,
      ),
    ),
    type: "error",
    failure: failureOf(latest),
    retry: {
      attempt: latest.attempt !== null && latest.attempt > 0 ? latest.attempt : count,
      maxAttempts: null,
      retryDelayMs: null,
    },
  };
}

function taskItem(
  item: { readonly id: string; readonly at: Item["at"]; readonly taskId: string },
  ctx: Context,
): OrchestrationV2TurnItem | null {
  const task = ctx.tasks.get(item.taskId);
  if (task === undefined) return null;
  const status = paddockTaskStatus(task.state);
  return {
    ...base(item, ctx, status, task.endedAt ? stampTime(task.endedAt) : null, task.description),
    nativeItemRef: { driver: PADDOCK_DRIVER, nativeId: task.id, strength: "strong" },
    type: "command_execution",
    input: task.command ?? task.description ?? task.id,
    ...(task.output ? { output: task.output.text, outputTruncated: task.output.truncated } : {}),
    ...(task.exitCode === null ? {} : { exitCode: task.exitCode }),
    ...(task.kind === "monitor" ? { monitor: true } : {}),
  };
}

function itemOf(
  item: Item,
  ctx: Context,
  spawnedByToolCall: ReadonlyMap<string, unknown>,
  held: ReadonlySet<string>,
): OrchestrationV2TurnItem | null {
  switch (item.kind) {
    case "input":
      return inputItem(item, ctx, held.has(item.id));
    case "text":
      return textItem(item, ctx);
    case "reasoning":
      return reasoningItem(item, ctx);
    case "tool_call":
      return toolCallItem(item, ctx);
    case "plan": {
      const plan = planItem(item, ctx);
      return plan.steps.length === 0 ? null : plan;
    }
    case "thread":
      return threadRefItem(item, ctx, spawnedByToolCall);
    case "question":
      return questionItem(item, ctx);
    case "compaction":
      return compactionItem(item, ctx);
    case "error":
      return errorItem(item, ctx);
    case "task":
      return taskItem(item, ctx);
    default:
      return null;
  }
}

const TRIGGER_OUTCOMES = {
  completed: "completed",
  failed: "failed",
  stopped: "cancelled",
} as const satisfies Record<
  NonNullable<TurnHead["triggers"]>[number]["outcome"],
  OrchestrationV2Notification["outcome"]
>;

const TASK_WORK = {
  shell: "command",
  monitor: "monitor",
  other: "background_task",
} as const satisfies Record<Task["kind"], BackgroundWorkReport["kind"]>;

function threadLabel(thread: Thread) {
  return thread.description ?? thread.agentType ?? undefined;
}

function triggerReport(
  trigger: NonNullable<TurnHead["triggers"]>[number],
  ctx: Context,
): BackgroundWorkReport {
  const outcome = TRIGGER_OUTCOMES[trigger.outcome];
  if (trigger.kind === "thread") {
    return {
      kind: "subagent",
      label: ctx.triggerLabel(trigger.id),
      childThreadId: paddockChildThreadId({ sessionId: ctx.sessionId, threadId: trigger.id }),
      outcome,
    };
  }
  const task = ctx.tasks.get(trigger.id);
  const label = task?.command ?? task?.description ?? undefined;
  return task?.kind === "shell"
    ? {
        kind: "command",
        label,
        ...(task.exitCode === null ? {} : { exitCode: task.exitCode }),
        outcome,
      }
    : { kind: TASK_WORK[task?.kind ?? "other"] as "monitor" | "background_task", label, outcome };
}

function turnStartItem(turn: TurnHead, ctx: Context): OrchestrationV2TurnItem | null {
  const at = { id: `${turn.id}:start`, at: turn.startedAt };
  const notification =
    turn.origin === "harness"
      ? backgroundWorkNotification((turn.triggers ?? []).map((t) => triggerReport(t, ctx)))
      : null;
  if (notification !== null) {
    return {
      ...base(at, ctx, "completed", stampTime(turn.startedAt)),
      type: "notification",
      ...notification,
    };
  }
  const message =
    turn.origin === "harness"
      ? ctx.resolve(msg("A new turn started."))
      : turn.origin === "system"
        ? ctx.resolve(msg("Paddock started this turn to continue the conversation."))
        : undefined;
  return message === undefined
    ? null
    : {
        ...base(at, ctx, "completed", stampTime(turn.startedAt)),
        type: "system_notice",
        message,
        level: "info",
      };
}

function stoppedByMessage(actor: NonNullable<TurnHead["stoppedBy"]>, resolve: M): string {
  const name = actorName(actor);
  if (isGuestActor(actor)) {
    return name === undefined
      ? resolve(msg("Stopped by a guest."))
      : resolve(msg`Stopped by guest ${{ name }}.`);
  }
  if (name !== undefined) return resolve(msg`Stopped by ${{ name }}.`);
  switch (actor.kind) {
    case "user":
      return resolve(msg("Stopped by the user."));
    case "agent":
      return resolve(msg("Stopped by the agent."));
    case "system":
      return resolve(msg("Stopped by Paddock."));
    case "service":
      return resolve(msg("Stopped by a service."));
    case "external":
      return resolve(msg("Stopped by an external caller."));
  }
}

function turnEndItem(
  turn: TurnHead,
  errored: boolean,
  ctx: Context,
): OrchestrationV2TurnItem | null {
  if (turn.state === "running") return null;
  const at = turn.endedAt ?? turn.startedAt;
  const end = base({ id: `${turn.id}:end`, at }, ctx, "completed", stampTime(at));
  if (turn.stoppedBy !== null) {
    return {
      ...end,
      type: "run_interrupt_result",
      message: stoppedByMessage(turn.stoppedBy, ctx.resolve),
    };
  }
  const message = errored
    ? undefined
    : turn.state === "killed" || turn.state === "unknown"
      ? endReason(turn.reason, ctx.resolve)
      : turn.state === "failed"
        ? ctx.resolve(msg`The turn failed: ${{ reason: turn.reason.replaceAll("_", " ") }}.`)
        : undefined;
  if (message === undefined) return null;
  return { ...end, type: "system_notice", message, level: "warning" };
}

// Paddock wakes a forked agent's first sandbox with the trigger `fork`, which the SDK's type omits.
const WAKE_NOTICES: Readonly<Record<string, Msg | string>> = {
  message: msg("The sandbox woke up for a new message."),
  file: msg("The sandbox woke up to read files."),
  exec: msg("The sandbox woke up to run a command."),
  pty: msg("The sandbox woke up for a terminal."),
  fork: msg("The sandbox woke up for the first time after the fork."),
};

function configValue(value: unknown, resolve: M): string {
  if (value === null || value === undefined) return resolve(msg("default"));
  const shown = typeof value === "string" ? value : JSON.stringify(value);
  return shown.length > 60 ? `${shown.slice(0, 59)}…` : shown;
}

type Notice = {
  readonly message: string;
  readonly level: "info" | "warning" | "error";
  readonly routine?: OrchestrationV2RoutineNotice;
};

function sandboxNotice(
  data: Extract<Marker, { kind: "sandbox" }>["data"],
  cwd: string,
  resolve: M,
): Notice | null {
  switch (data.transition) {
    case "woke":
      return {
        message: resolve(
          (data.trigger === null ? undefined : WAKE_NOTICES[data.trigger]) ??
            msg("The sandbox woke up."),
        ),
        level: "info",
        routine: "sandbox_sleep_wake",
      };
    case "slept":
      return {
        message: resolve(msg("The sandbox went to sleep.")),
        level: "info",
        routine: "sandbox_sleep_wake",
      };
    case "lost":
      return { message: deletedSandboxWorkspaceMessage(cwd), level: "error" };
    case "recreated":
      return {
        message: resolve(msg("The sandbox was recreated; the workspace is new and empty.")),
        level: "warning",
      };
    case "rolled_back":
      return {
        message:
          data.snapshotAt === null
            ? resolve(msg("The sandbox was rolled back to an older snapshot."))
            : resolve(
                msg`The sandbox was rolled back to its snapshot of ${{ at: data.snapshotAt }}.`,
              ),
        level: "warning",
      };
    case "rebooted":
      // Routine: where a sleep keeps no memory, as on SSH, every wake is a cold boot.
      return data.reason === "daemon_hung"
        ? {
            message: resolve(
              msg("The sandbox restarted because the agent's runtime stopped responding."),
            ),
            level: "warning",
          }
        : {
            message: resolve(msg("The sandbox restarted.")),
            level: "info",
            routine: "sandbox_restart",
          };
    case "failed":
      return data.reason === "daemon_hung"
        ? {
            message: resolve(
              msg(
                "The sandbox was stopped because the agent's runtime stopped responding and restarts did not help. Send a message to try again.",
              ),
            ),
            level: "error",
          }
        : {
            message:
              data.message === null
                ? resolve(msg("The sandbox could not start."))
                : resolve(msg`The sandbox could not start: ${{ reason: data.message }}`),
            level: "error",
          };
  }
  return null;
}

function configNotice(marker: Marker, resolve: M): Notice | null {
  if (marker.kind === "config_updated") {
    const data = (marker as Extract<Marker, { kind: "config_updated" }>).data;
    const changes = Object.entries(data.changes)
      .map(([path, change]) =>
        path.startsWith("env.") ? path : `${path} → ${configValue(change.to, resolve)}`,
      )
      .join(", ");
    if (changes === "") return null;
    return {
      message:
        data.layer === "agent"
          ? resolve(msg`Agent settings changed: ${{ changes }}.`)
          : resolve(msg`Session settings changed: ${{ changes }}.`),
      level: "info",
    };
  }
  const data = (marker as Extract<Marker, { kind: "config_applied" }>).data;
  const failed = data.changes.filter((change) => change.error !== null);
  if (failed.length > 0) {
    const changes = failed.map((change) => `${change.change} (${change.error})`).join(", ");
    return {
      message: resolve(msg`Some settings did not apply: ${{ changes }}.`),
      level: "warning",
    };
  }
  return null;
}

function markerNotice(marker: Marker, cwd: string, resolve: M): Notice | null {
  switch (marker.kind) {
    case "sandbox":
      return sandboxNotice((marker as Extract<Marker, { kind: "sandbox" }>).data, cwd, resolve);
    case "daemon_upgraded": {
      const { from, to } = (marker as Extract<Marker, { kind: "daemon_upgraded" }>).data;
      return {
        message: resolve(msg`The agent's runtime was upgraded from ${{ from }} to ${{ to }}.`),
        level: "info",
        routine: "runtime_upgrade",
      };
    }
    case "config_updated":
    case "config_applied":
      return configNotice(marker, resolve);
    default:
      return null;
  }
}

function markerItem(marker: Marker, ctx: Context, cwd: string): OrchestrationV2TurnItem | null {
  const notice = markerNotice(marker, cwd, ctx.resolve);
  return notice === null
    ? null
    : {
        ...base(marker, ctx, "completed", stampTime(marker.at)),
        type: "system_notice",
        ...notice,
      };
}

/**
 * What a row reads beyond its own source: a thread or a task by id, or whether a subagent tool
 * call on the timeline spawned a thread.
 */
interface SourceRead {
  readonly from: "thread" | "triggerLabel" | "task" | "spawned";
  readonly id: string;
}

const NO_READS: ReadonlyArray<SourceRead> = Object.freeze([]);

function entryReads(entry: PaddockTimelineEntry): ReadonlyArray<SourceRead> {
  if (entry.kind === "marker") return NO_READS;
  const item = entry.item;
  switch (item.kind) {
    case "task":
      return [{ from: "task", id: item.taskId }];
    case "thread":
      return [
        { from: "spawned", id: item.spawnedThreadId },
        { from: "thread", id: item.spawnedThreadId },
      ];
    case "tool_call":
      return item.tool === "subagent" && item.spawnedThreadId
        ? [{ from: "thread", id: item.spawnedThreadId }]
        : NO_READS;
    default:
      return NO_READS;
  }
}

function turnStartReads(turn: TurnHead): ReadonlyArray<SourceRead> {
  return turn.origin === "harness"
    ? (turn.triggers ?? []).map((trigger): SourceRead => ({
        from: trigger.kind === "thread" ? "triggerLabel" : "task",
        id: trigger.id,
      }))
    : NO_READS;
}

interface CachedRow {
  readonly row: OrchestrationV2ProjectedTurnItem | null;
  readonly deps: ReadonlyArray<unknown>;
}

/**
 * One turn's rows, or a stretch of rows outside any turn, in timeline order: the same object while
 * its rows are the same, so readers derive what they need once per segment.
 */
export interface PaddockTimelineSegment {
  readonly turn: TurnHead | null;
  readonly rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  /** An explicit clear has no visible row but is still part of this turn's plan history. */
  readonly clearedPlan?: Extract<OrchestrationV2TurnItem, { type: "todo_list" }> | undefined;
}

/** A turn's rows as built, with where they started and what they read beyond the turn itself. */
interface CachedTurn {
  readonly start: number;
  readonly reads: ReadonlyArray<SourceRead>;
  readonly deps: ReadonlyArray<unknown>;
  readonly segment: PaddockTimelineSegment;
}

/** A timeline's rows and the segments they fall into. */
interface PaddockTimelineRows {
  readonly rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly segments: ReadonlyArray<PaddockTimelineSegment>;
}

/**
 * Rows already built, by the Paddock object they came from and everything else they read, so an
 * update rebuilds only rows whose sources changed. A turn whose node, starting position and reads
 * are unchanged keeps its whole segment. A change of session, harness or folder starts it over.
 */
export interface PaddockTimelineCache {
  scope: ReadonlyArray<unknown> | null;
  rows: WeakMap<Item | Marker, CachedRow>;
  starts: WeakMap<TurnHead, CachedRow>;
  ends: WeakMap<TurnHead, CachedRow>;
  retries: WeakMap<ErrorItem, CachedRow>;
  turns: WeakMap<PaddockTimelineNode, CachedTurn>;
  loose: WeakMap<OrchestrationV2ProjectedTurnItem, PaddockTimelineSegment>;
  last: PaddockTimelineRows | null;
}

export function paddockTimelineCache(): PaddockTimelineCache {
  return {
    scope: null,
    rows: new WeakMap(),
    starts: new WeakMap(),
    ends: new WeakMap(),
    retries: new WeakMap(),
    turns: new WeakMap(),
    loose: new WeakMap(),
    last: null,
  };
}

function sameDeps(left: ReadonlyArray<unknown>, right: ReadonlyArray<unknown>): boolean {
  return (
    left.length === right.length && left.every((value, index) => Object.is(value, right[index]))
  );
}

function cachedRow<K extends object>(
  cache: WeakMap<K, CachedRow> | undefined,
  key: K,
  deps: ReadonlyArray<unknown>,
  build: () => OrchestrationV2ProjectedTurnItem | null,
): OrchestrationV2ProjectedTurnItem | null {
  const hit = cache?.get(key);
  if (hit !== undefined && sameDeps(hit.deps, deps)) return hit.row;
  const row = build();
  cache?.set(key, { row, deps });
  return row;
}

const NO_PHASES: ReadonlyMap<string, AssistantPhase> = new Map();

/**
 * A Paddock thread timeline as T3 turn items, oldest first: a turn is a T3 run, the session the
 * T3 thread. Turn starts and stops, markers and system inputs become notices; consecutive retries
 * one row. Items with no T3 row (harness facts, plan tool calls, superseded text) are left out.
 */
export function paddockVisibleTurnItems(
  input: PaddockTimelineInput,
  cache?: PaddockTimelineCache,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  return paddockTimelineRows(input, cache).rows;
}

/**
 * The timeline's rows with their segments; an unchanged timeline returns the last result itself.
 * A turn is kept whole only when no retry group is open across its edges, as a later row rewrites
 * an open group's first row.
 */
function paddockTimelineRows(
  input: PaddockTimelineInput,
  cache?: PaddockTimelineCache,
  triggerLabels?: ReadonlyMap<string, { readonly label: string | undefined }>,
): PaddockTimelineRows {
  const sessionId = ThreadId.make(input.sessionId);
  const cwd = input.cwd ?? AGENT_WORKSPACE_PATH;
  if (cache !== undefined) {
    const scope = [input.sessionId, input.harness, cwd];
    if (cache.scope === null || !sameDeps(cache.scope, scope)) {
      Object.assign(cache, paddockTimelineCache(), { scope });
    }
  }
  const spawnedByToolCall = spawnCalls(input.nodes);
  const held = new Set(heldInputs(input.nodes).map((item) => item.id));
  const out: OrchestrationV2ProjectedTurnItem[] = [];
  let retries: {
    readonly index: number;
    readonly first: ErrorItem;
    latest: ErrorItem;
    count: number;
    outcome: RetryOutcome;
    at: DateTime.Utc | null;
    readonly ctx: Context;
  } | null = null;
  const provider = ProviderInstanceId.make(input.harness);
  const triggerLabel = (id: string) => {
    const thread = input.threads.get(id);
    return thread === undefined ? triggerLabels?.get(id)?.label : threadLabel(thread);
  };
  const context = (runId: RunId | null, phases: ReadonlyMap<string, AssistantPhase>): Context => ({
    sessionId,
    provider,
    runId,
    ordinal: out.length,
    threads: input.threads,
    triggerLabel,
    tasks: input.tasks,
    phases,
    resolve: input.resolve ?? mFallback,
  });
  const readValue = ({ from, id }: SourceRead) => {
    switch (from) {
      case "thread":
        return input.threads.get(id);
      case "triggerLabel":
        return triggerLabel(id);
      case "task":
        return input.tasks.get(id);
      case "spawned":
        return spawnedByToolCall.has(id);
    }
  };
  const deps = (reads: ReadonlyArray<SourceRead>) => reads.map(readValue);
  const row = (
    item: OrchestrationV2TurnItem,
    position: number,
  ): OrchestrationV2ProjectedTurnItem => ({
    position,
    visibility: "local",
    sourceThreadId: sessionId,
    sourceItemId: item.id,
    item,
  });
  const placeRetries = (group: NonNullable<typeof retries>) => {
    const { index, first, latest, count, outcome, at, ctx } = group;
    out[index] = cachedRow(
      cache?.retries,
      first,
      [index, ctx.runId, latest, count, outcome, at === null ? null : DateTime.toEpochMillis(at)],
      () => row(retryRunItem(first, latest, count, outcome, at, ctx), index),
    )!;
  };
  const settleRetries = (outcome: RetryOutcome, at: DateTime.Utc | null, error?: ErrorItem) => {
    if (retries === null) return;
    if (error !== undefined) retries.latest = error;
    retries.outcome = outcome;
    retries.at = at;
    if (outcome === "retrying") return;
    placeRetries(retries);
    retries = null;
  };
  const placeOpenRetries = () => {
    if (retries !== null) placeRetries(retries);
  };
  const stopRetries = (runId: RunId, at: DateTime.Utc) => {
    if (retries?.ctx.runId === runId) settleRetries("stopped", at);
  };
  const place = (projected: OrchestrationV2ProjectedTurnItem | null) => {
    if (projected !== null) out.push(projected);
  };
  const push = (
    entry: PaddockTimelineEntry,
    runId: RunId | null,
    phases: ReadonlyMap<string, AssistantPhase>,
  ) => {
    const source = entry.kind === "item" ? entry.item : entry.marker;
    const open = retries !== null && retries.ctx.runId === runId ? retries : null;
    if (open !== null && entry.kind === "item" && entry.item.kind === "error") {
      const error = entry.item as ErrorItem;
      if (error.retrying) {
        open.latest = error;
        open.count += 1;
        settleRetries("retrying", null);
      } else {
        settleRetries("failed", stampTime(error.at), error);
      }
      return;
    }
    const ctx = context(runId, phases);
    const position = out.length;
    const projected = cachedRow(
      cache?.rows,
      source,
      [position, runId, phases.get(source.id), held.has(source.id), ...deps(entryReads(entry))],
      () => {
        const built =
          entry.kind === "marker"
            ? markerItem(entry.marker, ctx, cwd)
            : itemOf(entry.item, ctx, spawnedByToolCall, held);
        return built === null ? null : row(built, position);
      },
    );
    if (projected === null) return;
    if (open !== null && entry.kind === "item" && entry.item.kind !== "input") {
      settleRetries("recovered", stampTime(entry.item.at));
    }
    if (
      entry.kind === "item" &&
      entry.item.kind === "error" &&
      (entry.item as ErrorItem).retrying
    ) {
      settleRetries("stopped", stampTime(entry.item.at));
      const error = entry.item as ErrorItem;
      retries = {
        index: out.length,
        first: error,
        latest: error,
        count: 1,
        outcome: "retrying",
        at: null,
        ctx,
      };
    }
    out.push(projected);
  };
  const turnReads = (node: Extract<PaddockTimelineNode, { kind: "turn" }>) => [
    ...turnStartReads(node.turn),
    ...node.entries.flatMap(entryReads),
  ];
  const buildTurn = (node: Extract<PaddockTimelineNode, { kind: "turn" }>) => {
    const { turn } = node;
    const runId = RunId.make(turn.id);
    const phases = paddockTextPhases(turn, node.entries);
    const startCtx = context(runId, phases);
    place(
      cachedRow(cache?.starts, turn, [out.length, ...deps(turnStartReads(turn))], () => {
        const start = turnStartItem(turn, startCtx);
        return start === null ? null : row(start, startCtx.ordinal);
      }),
    );
    let plan: OrchestrationV2ProjectedTurnItem | null = null;
    let clearedPlan: PaddockTimelineSegment["clearedPlan"];
    for (const entry of node.entries) {
      if (!isPlanEntry(entry)) {
        push(entry, runId, phases);
        continue;
      }
      // Every nonempty snapshot recovers a retry at its own position, even though only the first owns a row.
      const snapshot = entry.item;
      if (
        retries?.ctx.runId === runId &&
        snapshot.entries.some((step) => step.text.trim() !== "")
      ) {
        settleRetries("recovered", stampTime(snapshot.at));
      }
      if (plan !== null) continue;
      const latest = node.entries.findLast(isPlanEntry)!.item;
      const position = out.length;
      plan = cachedRow(cache?.rows, snapshot, [position, runId, latest], () =>
        row(planItem(snapshot, context(runId, phases), latest), position),
      )!;
      if (plan.item.type === "todo_list" && plan.item.steps.length === 0) clearedPlan = plan.item;
      else out.push(plan);
    }
    const turnError = turn.error;
    if (
      turnError !== null &&
      !node.entries.some((entry) => entry.kind === "item" && entry.item.id === turnError.id)
    ) {
      push({ kind: "item", item: turnError }, runId, phases);
    }
    if (turn.state !== "running") stopRetries(runId, stampTime(turn.endedAt ?? turn.startedAt));
    const errored =
      turnError !== null ||
      node.entries.some(
        (entry) =>
          entry.kind === "item" &&
          entry.item.kind === "error" &&
          !(entry.item as ErrorItem).retrying,
      );
    const endCtx = context(runId, phases);
    place(
      cachedRow(cache?.ends, turn, [out.length, errored], () => {
        const end = turnEndItem(turn, errored, endCtx);
        return end === null ? null : row(end, endCtx.ordinal);
      }),
    );
    return clearedPlan;
  };
  const spans: Array<{
    readonly turn: TurnHead | null;
    readonly clearedPlan?: PaddockTimelineSegment["clearedPlan"];
    readonly start: number;
    end: number;
    segment: PaddockTimelineSegment | null;
  }> = [];
  let loose: (typeof spans)[number] | null = null;
  for (const node of input.nodes) {
    if (node.kind !== "turn") {
      if (loose === null) {
        loose = { turn: null, start: out.length, end: out.length, segment: null };
        spans.push(loose);
      }
      push(node, null, NO_PHASES);
      loose.end = out.length;
      continue;
    }
    loose = null;
    const start = out.length;
    const hit = retries === null ? cache?.turns.get(node) : undefined;
    if (
      hit !== undefined &&
      hit.start === start &&
      hit.reads.every((read, index) => Object.is(hit.deps[index], readValue(read)))
    ) {
      for (const projected of hit.segment.rows) out.push(projected);
      spans.push({ turn: node.turn, start, end: out.length, segment: hit.segment });
      continue;
    }
    const open = retries !== null;
    const clearedPlan = buildTurn(node);
    const span = {
      turn: node.turn,
      clearedPlan,
      start,
      end: out.length,
      segment: null as PaddockTimelineSegment | null,
    };
    if (cache !== undefined && !open && retries === null) {
      const reads = turnReads(node);
      span.segment = { turn: node.turn, rows: out.slice(start), clearedPlan };
      cache.turns.set(node, { start, reads, deps: deps(reads), segment: span.segment });
    }
    spans.push(span);
  }
  placeOpenRetries();
  const segments = spans.flatMap((span): ReadonlyArray<PaddockTimelineSegment> => {
    if (span.segment !== null) return [span.segment];
    const rows = out.slice(span.start, span.end);
    if (span.turn !== null) return [{ turn: span.turn, rows, clearedPlan: span.clearedPlan }];
    if (rows.length === 0) return [];
    const known = cache?.loose.get(rows[0]!);
    if (known !== undefined && sameDeps(known.rows, rows)) return [known];
    const segment = { turn: null, rows };
    cache?.loose.set(rows[0]!, segment);
    return [segment];
  });
  const last = cache?.last;
  if (last != null && sameDeps(last.segments, segments)) return last;
  const result = { rows: out, segments };
  if (cache !== undefined) cache.last = result;
  return result;
}

/**
 * The latest turn when it ended on a usage limit the harness stopped retrying: the run the
 * composer's usage-limit banner names. Harnesses do not report when the limit resets.
 */
export function paddockUsageLimitRun(
  nodes: ReadonlyArray<PaddockTimelineNode>,
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): { readonly runId: RunId; readonly completedAt: string | null } | null {
  const latest = nodes.findLast((node) => node.kind === "turn");
  if (latest?.kind !== "turn" || latest.turn.state === "running") return null;
  const runId = RunId.make(latest.turn.id);
  const error = items.findLast(
    (row) => row.item.runId === runId && row.item.type === "error",
  )?.item;
  if (
    error?.type !== "error" ||
    error.failure.class !== "usage_limit" ||
    (error.status !== "failed" && error.status !== "interrupted")
  ) {
    return null;
  }
  const ended = latest.turn.endedAt;
  return {
    runId,
    completedAt: ended === null ? null : DateTime.formatIso(stampTime(ended)),
  };
}

/** The context meter's reading: the latest turn's context use and token counts. */
function turnTokenUsage(
  turns: ReadonlyArray<TurnHead>,
): OrchestrationV2ProviderTurnTokenUsage | null {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]!;
    const context = turn.stats?.context;
    if (!context || context.usedTokens === null) continue;
    const usage = turn.stats?.usage;
    const at = turn.endedAt ?? turn.startedAt;
    return {
      usedTokens: context.usedTokens,
      maxTokens: context.windowTokens,
      ...(usage
        ? {
            inputTokens: usage.inputTokens,
            cachedInputTokens: usage.cacheReadTokens,
            outputTokens: usage.outputTokens,
          }
        : {}),
      updatedAt: DateTime.formatIso(stampTime(at)),
    };
  }
  return null;
}

/** The context meter: the harness's live context when it reports one, else the latest turn's stats. */
export function paddockTokenUsage(
  turns: ReadonlyArray<TurnHead>,
  live: LiveContext | null = null,
): OrchestrationV2ProviderTurnTokenUsage | null {
  const reported = turnTokenUsage(turns);
  if (live === null || live.usedTokens === null) return reported;
  const latest = turns.at(-1);
  return {
    ...reported,
    usedTokens: live.usedTokens,
    maxTokens: live.windowTokens,
    updatedAt:
      reported?.updatedAt ??
      DateTime.formatIso(latest ? stampTime(latest.endedAt ?? latest.startedAt) : EPOCH),
  };
}

const TURN_RUN_STATUS: Record<TurnHead["state"], OrchestrationV2RunStatus> = {
  running: "running",
  completed: "completed",
  stopped: "interrupted",
  failed: "failed",
  interrupted: "interrupted",
  killed: "interrupted",
  unknown: "interrupted",
};

/** A turn's T3 run status: its thread's open turn is running. */
export function paddockTurnRunStatus(
  turn: TurnHead,
  openTurnId: string | null,
): OrchestrationV2RunStatus {
  return turn.id === openTurnId ? "running" : TURN_RUN_STATUS[turn.state];
}

/** A turn as T3's run: its thread's open turn is running. */
export function paddockTurnRun(
  turn: TurnHead,
  openTurnId: string | null,
): {
  readonly runId: RunId;
  readonly status: OrchestrationV2RunStatus;
  readonly startedAt: DateTime.Utc;
  readonly completedAt: DateTime.Utc | null;
} {
  return {
    runId: RunId.make(turn.id),
    status: paddockTurnRunStatus(turn, openTurnId),
    startedAt: stampTime(turn.startedAt),
    completedAt: turn.endedAt ? stampTime(turn.endedAt) : null,
  };
}

/** The timeline's thread at work: its open turn, and its latest turn as the timeline's run. */
export interface PaddockTimelineRun {
  readonly isWorking: boolean;
  readonly runningRunId: RunId | null;
  readonly activeTurnStartedAt: string | null;
  readonly latestRun: {
    readonly runId: RunId;
    readonly status: OrchestrationV2RunStatus;
    readonly startedAt: string | null;
    readonly completedAt: string | null;
  } | null;
}

export function paddockTimelineRun(
  openTurnId: string | null,
  latest: TurnHead | undefined,
): PaddockTimelineRun {
  const run = latest === undefined ? null : paddockTurnRun(latest, openTurnId);
  const startedAt = run === null ? null : DateTime.formatIso(run.startedAt);
  return {
    isWorking: openTurnId !== null,
    runningRunId: openTurnId === null ? null : RunId.make(openTurnId),
    activeTurnStartedAt: latest !== undefined && latest.id === openTurnId ? startedAt : null,
    latestRun:
      run === null
        ? null
        : {
            runId: run.runId,
            status: run.status,
            startedAt,
            completedAt: run.completedAt === null ? null : DateTime.formatIso(run.completedAt),
          },
  };
}

export const BACKGROUND_TASK_KIND = {
  shell: "command",
  monitor: "monitor",
  other: "background_task",
} as const satisfies Record<Task["kind"], OrchestrationV2PendingBackgroundTask["kind"]>;

/**
 * What the scope's SDK hooks read of its session and one of its threads in one render: the
 * thread's entry order with its paging, the session's tasks and the thread's open turn.
 */
export interface PaddockTimelineView {
  readonly session: Session | null;
  /** "main", or the harness's id of the child thread the scope shows. */
  readonly threadId: string;
  readonly entries: readonly Entry[];
  readonly threads: ReadonlyMap<string, Thread>;
  readonly tasks: ReadonlyArray<Task>;
  readonly openTurnId: string | null;
  readonly loading: boolean;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly error: string | null;
  readonly loadMore: () => Promise<void>;
  /** The messages of `locale`; a new language rebuilds every row. */
  readonly resolve: M;
  readonly locale: string;
}

/**
 * One reading of an open thread's timeline: its rows and everything they were built from, all of
 * one render of the SDK hooks, so no part of it is newer than another.
 */
export interface PaddockTimelineSnapshot {
  readonly session: Session | null;
  readonly threadId: string;
  readonly nodes: ReadonlyArray<PaddockTimelineNode>;
  readonly visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  /** `visibleTurnItems` by turn, each segment the same object while its rows are. */
  readonly segments: ReadonlyArray<PaddockTimelineSegment>;
  readonly threads: ReadonlyMap<string, Thread>;
  readonly subagents: ReadonlyMap<string, PaddockSubagentFacts>;
  readonly tasks: ReadonlyArray<Task>;
  readonly openTurnId: string | null;
  readonly loading: boolean;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly error: string | null;
  readonly loadMore: () => Promise<void>;
  readonly resolve: M;
  readonly locale: string;
}

const NO_ROWS: ReadonlyArray<OrchestrationV2ProjectedTurnItem> = Object.freeze([]);
const NO_SEGMENTS: ReadonlyArray<PaddockTimelineSegment> = Object.freeze([]);
const NO_TASKS: ReadonlyArray<Task> = Object.freeze([]);
const NO_THREADS: ReadonlyMap<string, Thread> = new Map();
const NO_SUBAGENT_FACTS: ReadonlyMap<string, PaddockSubagentFacts> = new Map();
const noPage = async () => {};

function sameView(left: PaddockTimelineView, right: PaddockTimelineView): boolean {
  return (Object.keys(right) as Array<keyof PaddockTimelineView>).every(
    (key) => key === "resolve" || Object.is(left[key], right[key]),
  );
}

interface ThreadLookup {
  users: number;
  launches: number;
  label: string | undefined;
  thread: Thread | undefined;
  controller: AbortController | null;
}

/**
 * The open thread's timeline, the one source its views and its thread projection read. A snapshot
 * is built once per batch of changes, rebuilding only the turns whose head, items or markers
 * changed; `itemText` alone reads an item as it streams.
 */
export class PaddockTimelineSink {
  #listeners = new Set<() => void>();
  #view: PaddockTimelineView | null = null;
  #turns = new Map<string, { turn: TurnHead | undefined; entries: readonly Entry[] }>();
  #items = new Map<string, Item>();
  #markers = new Map<string, Marker>();
  #threadLookups = new Map<string, ThreadLookup>();
  #turnNodes = new Map<string, PaddockTimelineNode>();
  #entryTurns = new Map<string, string>();
  #looseNodes = new WeakMap<Item | Marker, PaddockTimelineEntry>();
  #cache = paddockTimelineCache();
  #nodes: ReadonlyArray<PaddockTimelineNode> | null = null;
  #built: ReadonlyArray<PaddockTimelineNode> = [];
  #threadMap: ReadonlyMap<string, Thread> | null = null;
  #taskMap: { readonly from: ReadonlyArray<Task>; readonly map: ReadonlyMap<string, Task> } | null =
    null;
  #snapshot: PaddockTimelineSnapshot | null = null;
  #scheduled = false;

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  readonly snapshot = (): PaddockTimelineSnapshot => {
    this.#snapshot ??= this.#build();
    return this.#snapshot;
  };

  itemText(id: string): string | null {
    const item = this.#items.get(id);
    return item?.kind === "text" || item?.kind === "reasoning" ? item.text : null;
  }

  setView(view: PaddockTimelineView) {
    if (this.#view !== null && sameView(this.#view, view)) return;
    if (this.#view?.entries !== view.entries) this.#nodes = null;
    if (this.#view?.threads !== view.threads) {
      this.#threadMap = null;
      for (const [id, lookup] of this.#threadLookups) {
        if (!view.threads.has(id)) continue;
        lookup.controller?.abort();
        this.#threadLookups.delete(id);
      }
    }
    if (this.#view !== null && this.#view.locale !== view.locale)
      this.#cache = paddockTimelineCache();
    this.#view = view;
    this.#changed();
  }

  setTurn(id: string, turn: TurnHead | undefined, entries: readonly Entry[]) {
    this.#turns.set(id, { turn, entries });
    this.#turnNodes.delete(id);
    this.#sourceChanged();
  }

  setItem(id: string, item: Item | undefined) {
    if (item === undefined) this.#items.delete(id);
    else this.#items.set(id, item);
    this.#entryChanged(id);
  }

  setMarker(id: string, marker: Marker | undefined) {
    if (marker === undefined) this.#markers.delete(id);
    else this.#markers.set(id, marker);
    this.#entryChanged(id);
  }

  /** A launch needs the header; a completion owns only its label. Neither acquires a timeline. */
  acquireThreadLookup(
    id: string,
    kind: "launch" | "trigger",
    read: (sessionId: string, signal: AbortSignal) => Promise<Thread>,
  ) {
    const existing = this.#threadLookups.get(id);
    const lookup: ThreadLookup = existing ?? {
      users: 0,
      launches: 0,
      label: undefined,
      thread: undefined,
      controller: null,
    };
    lookup.users++;
    if (kind === "launch") lookup.launches++;
    if (!existing || (kind === "launch" && lookup.launches === 1 && !lookup.controller)) {
      this.#threadLookups.set(id, lookup);
      lookup.controller = new AbortController();
      const { signal } = lookup.controller;
      queueMicrotask(() => {
        const session = this.#view?.session;
        if (!session || signal.aborted || this.#view?.threads.has(id)) return;
        void read(session.id, signal).then(
          (thread) => {
            lookup.controller = null;
            if (signal.aborted || thread.id !== id) return;
            lookup.label = threadLabel(thread);
            // Only the watch can put a thread in the active roster or make it a Stop target.
            if (
              lookup.launches > 0 &&
              !isOrchestrationV2WorkActive(paddockThreadStatus(thread.state))
            ) {
              lookup.thread = thread;
              this.#threadMap = null;
            }
            if (lookup.thread || lookup.label !== undefined) this.#changed();
          },
          () => {
            lookup.controller = null;
          },
        );
      });
    }
    return () => {
      if (this.#threadLookups.get(id) !== lookup) return;
      if (kind === "launch" && --lookup.launches === 0 && lookup.thread) {
        lookup.thread = undefined;
        this.#threadMap = null;
        this.#changed();
      }
      if (--lookup.users !== 0) return;
      lookup.controller?.abort();
      this.#threadLookups.delete(id);
      if (lookup.label !== undefined && !this.#view?.threads.has(id)) this.#changed();
    };
  }

  dropTurn(id: string) {
    this.#turns.delete(id);
    this.#turnNodes.delete(id);
    this.#sourceChanged();
  }

  #entry(entry: Entry): PaddockTimelineEntry | null {
    if (entry.kind === "item") {
      const item = this.#items.get(entry.id);
      return item === undefined ? null : { kind: "item", item };
    }
    if (entry.kind === "marker") {
      const marker = this.#markers.get(entry.id);
      return marker === undefined ? null : { kind: "marker", marker };
    }
    return null;
  }

  #looseNode(entry: Entry): PaddockTimelineEntry | null {
    const source = entry.kind === "item" ? this.#items.get(entry.id) : this.#markers.get(entry.id);
    if (source === undefined) return null;
    let node = this.#looseNodes.get(source);
    if (node === undefined) {
      node = this.#entry(entry)!;
      this.#looseNodes.set(source, node);
    }
    return node;
  }

  #turnNode(id: string): PaddockTimelineNode | null {
    const source = this.#turns.get(id);
    if (source?.turn === undefined) return null;
    let node = this.#turnNodes.get(id);
    if (node === undefined) {
      const entries: PaddockTimelineEntry[] = [];
      for (const child of source.entries) {
        this.#entryTurns.set(child.id, id);
        const entry = this.#entry(child);
        if (entry !== null) entries.push(entry);
      }
      node = { kind: "turn", turn: source.turn, entries };
      this.#turnNodes.set(id, node);
    }
    return node;
  }

  #buildNodes(): ReadonlyArray<PaddockTimelineNode> {
    const nodes: PaddockTimelineNode[] = [];
    for (const entry of this.#view?.entries ?? []) {
      const node = entry.kind === "turn" ? this.#turnNode(entry.id) : this.#looseNode(entry);
      if (node !== null) nodes.push(node);
    }
    if (sameDeps(this.#built, nodes)) return this.#built;
    this.#built = nodes;
    return nodes;
  }

  #tasks(tasks: ReadonlyArray<Task>): ReadonlyMap<string, Task> {
    if (this.#taskMap?.from !== tasks) {
      this.#taskMap = { from: tasks, map: new Map(tasks.map((task) => [task.id, task])) };
    }
    return this.#taskMap.map;
  }

  #threads(): ReadonlyMap<string, Thread> {
    const known = this.#view?.threads ?? NO_THREADS;
    let withLaunches: Map<string, Thread> | undefined;
    for (const [id, lookup] of this.#threadLookups) {
      if (lookup.thread && !known.has(id)) (withLaunches ??= new Map(known)).set(id, lookup.thread);
    }
    return withLaunches ?? known;
  }

  #build(): PaddockTimelineSnapshot {
    this.#nodes ??= this.#buildNodes();
    this.#threadMap ??= this.#threads();
    const nodes = this.#nodes;
    const threads = this.#threadMap;
    const view = this.#view;
    const session = view?.session ?? null;
    const shared = {
      threadId: view?.threadId ?? "main",
      nodes,
      threads,
      tasks: view?.tasks ?? NO_TASKS,
      openTurnId: view?.openTurnId ?? null,
      hasMore: view?.hasMore ?? false,
      loadingMore: view?.loadingMore ?? false,
      error: view?.error ?? null,
      loadMore: view?.loadMore ?? noPage,
      resolve: view?.resolve ?? mFallback,
      locale: view?.locale ?? "",
    };
    if (view === null || session === null) {
      return {
        ...shared,
        session: null,
        visibleTurnItems: NO_ROWS,
        segments: NO_SEGMENTS,
        subagents: NO_SUBAGENT_FACTS,
        loading: true,
      };
    }
    const input: PaddockTimelineInput = {
      sessionId: session.id,
      nodes,
      threads,
      tasks: this.#tasks(view.tasks),
      cwd: agentFolderPath(session.cwd),
      harness: session.harness,
      resolve: view.resolve,
    };
    const { rows, segments } = paddockTimelineRows(input, this.#cache, this.#threadLookups);
    return {
      ...shared,
      session,
      visibleTurnItems: rows,
      segments,
      subagents: paddockSubagentFacts(input, rows),
      loading: view.loading,
    };
  }

  #entryChanged(id: string) {
    const turnId = this.#entryTurns.get(id);
    if (turnId !== undefined) this.#turnNodes.delete(turnId);
    this.#sourceChanged();
  }

  #sourceChanged() {
    this.#nodes = null;
    this.#changed();
  }

  #changed() {
    this.#snapshot = null;
    if (this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      for (const listener of this.#listeners) listener();
    });
  }
}
