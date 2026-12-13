import type {
  CompactionItem,
  ErrorItem,
  InputItem,
  Item,
  PendingQuestion,
  PlanSnapshotItem,
  Question,
  QuestionAnswer,
  QuestionItem,
  ReasoningItem,
  Task,
  TextItem,
  Thread,
  ThreadRefItem,
  ToolCallItem,
  TurnHead,
  FileChange,
} from "@paddockai/client";
import {
  ChatAttachmentId,
  MessageId,
  OrchestrationMessageContext,
  NodeId,
  PlanId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type ChatAttachment,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2TurnItem,
  type OrchestrationV2TurnItemStatus,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import type { Entry } from "@paddockai/react";
import { restoreAssistantCitationsFromProvider } from "@t3tools/shared/assistantCitations";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { PendingUserInputDraftAnswer } from "./state/pendingUserInput.ts";
import type { ThreadPendingUserInput, ThreadUserInputQuestion } from "./state/threadRequests.ts";

/**
 * One entry of a Paddock thread timeline as the React SDK lists it: a turn with its items by
 * position, or an item outside any turn (queued input, task start, error).
 */
export type PaddockTimelineNode =
  | {
      readonly kind: "turn";
      readonly turn: TurnHead;
      readonly entries: ReadonlyArray<PaddockTimelineEntry>;
    }
  | PaddockTimelineEntry;

export type PaddockTimelineEntry = { readonly kind: "item"; readonly item: Item };

/** A Paddock session timeline and the threads and tasks its items refer to. */
export interface PaddockTimelineInput {
  readonly sessionId: string;
  readonly nodes: ReadonlyArray<PaddockTimelineNode>;
  readonly threads: ReadonlyMap<string, Thread>;
  readonly tasks: ReadonlyMap<string, Task>;
}

const PADDOCK_DRIVER = ProviderDriverKind.make("paddock");
const PADDOCK_INSTANCE = ProviderInstanceId.make("paddock");
const EPOCH = DateTime.makeUnsafe(0);

// Paddock reports the question itself as a question item.
const QUESTION_TOOL_NAME = "AskUserQuestion";

const FILE_OPERATIONS = {
  added: "add",
  modified: "update",
  deleted: "delete",
  renamed: "update",
} as const satisfies Record<FileChange["change"], string>;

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

export function paddockAttachmentRefs(item: InputItem): PaddockAttachmentRef[] {
  return item.attachments.map((attachment, index) => ({
    id: `${item.id}-${index}`,
    messageId: item.id,
    name: attachment.name,
    mediaType: attachment.mediaType,
  }));
}

/** The main timeline's queued inputs, in queue order. */
export function paddockQueuedInputs(
  nodes: ReadonlyArray<PaddockTimelineNode>,
): ReadonlyArray<InputItem> {
  return nodes.flatMap((node) =>
    node.kind === "item" && node.item.kind === "input" && node.item.state === "queued"
      ? [node.item as InputItem]
      : [],
  );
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

function threadStatus(state: Thread["state"]): OrchestrationV2TurnItemStatus {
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

function taskStatus(state: Task["state"]): OrchestrationV2TurnItemStatus {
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

function failureOf(error: {
  readonly errorType: ErrorItem["errorType"];
  readonly message: string;
  readonly retrying: boolean;
}): OrchestrationV2ProviderFailure {
  return {
    class:
      error.errorType === "rate_limited"
        ? "usage_limit"
        : error.errorType === "auth_failed"
          ? "permission_error"
          : error.errorType === "context_too_long"
            ? "validation_error"
            : "provider_error",
    message: nonEmpty(error.message, error.errorType.replaceAll("_", " ")).slice(0, 4_096),
    code: error.errorType,
    retryable: error.retrying,
  };
}

function attachmentOf(
  ref: PaddockAttachmentRef,
  attachment: InputItem["attachments"][number],
): ChatAttachment {
  const id = ChatAttachmentId.make(ref.id);
  return attachment.mediaType.toLowerCase().startsWith("image/")
    ? {
        type: "image",
        id,
        name: attachment.name,
        mimeType: attachment.mediaType,
        sizeBytes: attachment.size,
      }
    : {
        type: "file",
        id,
        name: attachment.name,
        mimeType: attachment.mediaType,
        sizeBytes: Math.max(attachment.size, 1),
      };
}

interface Context {
  readonly sessionId: ThreadId;
  readonly runId: RunId | null;
  readonly ordinal: number;
  readonly threads: PaddockTimelineInput["threads"];
  readonly tasks: PaddockTimelineInput["tasks"];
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
 * What a user message shows: the text and chips of its metadata when they are what the agent read
 * (they project to the message's text), else the message's text with its assistant quotes read
 * back into quote links.
 */
export function paddockMessageView(
  text: string,
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): { readonly text: string; readonly context?: OrchestrationMessageContext } {
  const written = metadata?.text;
  if (typeof written === "string") {
    const context = Option.getOrUndefined(decodeMessageContext(metadata?.context));
    const records = context?.records ?? [];
    const sent = projectComposerContextForProvider({ text: written, records });
    if (sent.trim() === text.trim()) {
      return context && records.length > 0 ? { text: written, context } : { text: written };
    }
  }
  return { text: restoreAssistantCitationsFromProvider(text) };
}

function inputItem(item: InputItem, ctx: Context): OrchestrationV2TurnItem | null {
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
    createdBy:
      item.actor.kind === "agent" ? "agent" : item.actor.kind === "system" ? "system" : "user",
    creationSource: item.actor.kind === "agent" ? "provider" : "web",
    messageId: MessageId.make(item.id),
    inputIntent:
      item.state === "queued" || item.state === "cancelled"
        ? "queued_turn"
        : item.turnId !== null && item.turnId === item.queuedDuringTurn
          ? "steer"
          : "turn_start",
    ...paddockMessageView(item.message.text ?? "", item.message.metadata),
    attachments: paddockAttachmentRefs(item).map((ref, index) =>
      attachmentOf(ref, item.attachments[index]!),
    ),
  };
}

function textItem(item: TextItem, ctx: Context): OrchestrationV2TurnItem | null {
  if (item.state === "superseded") return null;
  const streaming = item.state === "streaming";
  return {
    ...base(item, ctx, streaming ? "running" : "completed", streaming ? null : stampTime(item.at)),
    type: "assistant_message",
    messageId: MessageId.make(item.id),
    text: item.text,
    streaming,
  };
}

function reasoningItem(item: ReasoningItem, ctx: Context): OrchestrationV2TurnItem | null {
  if (item.state === "superseded") return null;
  const streaming = item.state === "streaming";
  if (!streaming && item.text.trim() === "") return null;
  return {
    ...base(item, ctx, streaming ? "running" : "completed", streaming ? null : stampTime(item.at)),
    type: "reasoning",
    text: item.text,
    streaming,
  };
}

function subagentItem(
  item: { readonly id: string; readonly at: Item["at"] },
  thread: Thread | undefined,
  spawn: { readonly status: OrchestrationV2TurnItemStatus; readonly progress: string | null },
  ctx: Context,
): OrchestrationV2TurnItem {
  const status = thread ? threadStatus(thread.state) : spawn.status;
  const done = status !== "running" && status !== "waiting" && status !== "pending";
  return {
    ...base(
      item,
      ctx,
      status,
      done ? (thread?.endedAt ? stampTime(thread.endedAt) : stampTime(item.at)) : null,
      thread?.description ?? null,
    ),
    type: "subagent",
    subagentId: NodeId.make(thread?.id ?? item.id),
    origin: "provider_native",
    driver: PADDOCK_DRIVER,
    providerInstanceId: PADDOCK_INSTANCE,
    childThreadId: null,
    prompt: thread?.prompt ?? thread?.description ?? "",
    ...(spawn.progress ? { progress: spawn.progress } : {}),
    result: thread?.result ?? thread?.error ?? null,
  };
}

function toolCallItem(item: ToolCallItem, ctx: Context): OrchestrationV2TurnItem | null {
  if (PLAN_TOOL_NAMES.has(item.rawName) || item.rawName === QUESTION_TOOL_NAME) return null;
  const status = toolStatus(item);
  const completedAt = item.result ? stampTime(item.result.at) : null;
  const common = base(item, ctx, status, status === "running" ? null : completedAt);
  const args = record(item.input);
  const output = item.result ? paddockToolOutputText(item.result.output) : undefined;
  switch (item.tool) {
    case "shell":
      return {
        ...common,
        type: "command_execution",
        input: shellCommand(item.input, item.rawName),
        ...(output === undefined ? {} : { output }),
        ...(item.result?.isError ? { outputIndicatesFailure: true } : {}),
      };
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
      const files = item.result?.files ?? [];
      return {
        ...common,
        type: "file_change",
        fileName:
          files[0]?.path ??
          text(args.file_path) ??
          text(args.path) ??
          text(args.notebook_path) ??
          text(args.file) ??
          item.rawName,
        ...(oldStr === undefined ? {} : { oldStr }),
        ...(newStr === undefined ? {} : { newStr }),
        ...(diffStr === undefined ? {} : { diffStr }),
        ...(files.length === 0
          ? {}
          : {
              changes: files.map((file) => ({
                operation: FILE_OPERATIONS[file.change],
                path: file.path,
                ...(file.from ? { oldPath: file.from } : {}),
              })),
            }),
      };
    }
    case "glob":
    case "grep": {
      const pattern = text(args.pattern) ?? text(args.query);
      return { ...common, type: "file_search", ...(pattern === undefined ? {} : { pattern }) };
    }
    case "web_search": {
      const query = text(args.query) ?? text(args.q);
      return {
        ...common,
        type: "web_search",
        ...(query === undefined ? {} : { patterns: [query] }),
      };
    }
    case "subagent":
      return subagentItem(
        item,
        item.spawnedThreadId ? ctx.threads.get(item.spawnedThreadId) : undefined,
        { status, progress: item.progress },
        ctx,
      );
    default:
      return {
        ...common,
        type: "dynamic_tool",
        toolName: nonEmpty(item.rawName, item.tool),
        input: item.input ?? null,
        ...(item.result ? { output: item.result.output } : {}),
      };
  }
}

function planItem(item: PlanSnapshotItem, ctx: Context): OrchestrationV2TurnItem | null {
  const steps = item.entries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entry.text.trim() !== "")
    .map(({ entry, index }) => ({
      id: `${item.id}:${index}`,
      text: entry.text.trim(),
      status: entry.status === "in_progress" ? ("running" as const) : entry.status,
    }));
  if (steps.length === 0) return null;
  return {
    ...base(item, ctx, "completed", stampTime(item.at)),
    type: "todo_list",
    planId: PlanId.make(item.id),
    steps,
  };
}

function threadRefItem(
  item: ThreadRefItem,
  ctx: Context,
  spawnedByToolCall: ReadonlySet<string>,
): OrchestrationV2TurnItem | null {
  if (spawnedByToolCall.has(item.spawnedThreadId)) return null;
  const thread = ctx.threads.get(item.spawnedThreadId);
  return subagentItem(item, thread, { status: "running", progress: null }, ctx);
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
  return {
    ...base(
      item,
      ctx,
      item.retrying ? "running" : "failed",
      item.retrying ? null : stampTime(item.at),
    ),
    type: "error",
    failure: failureOf(item),
    ...(item.retrying && item.attempt !== null && item.attempt > 0
      ? { retry: { attempt: item.attempt, maxAttempts: null, retryDelayMs: null } }
      : {}),
  };
}

function taskItem(
  item: { readonly id: string; readonly at: Item["at"]; readonly taskId: string },
  ctx: Context,
): OrchestrationV2TurnItem | null {
  const task = ctx.tasks.get(item.taskId);
  if (task === undefined) return null;
  const status = taskStatus(task.state);
  return {
    ...base(item, ctx, status, task.endedAt ? stampTime(task.endedAt) : null, task.description),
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
  spawnedByToolCall: ReadonlySet<string>,
): OrchestrationV2TurnItem | null {
  switch (item.kind) {
    case "input":
      return inputItem(item, ctx);
    case "text":
      return textItem(item, ctx);
    case "reasoning":
      return reasoningItem(item, ctx);
    case "tool_call":
      return toolCallItem(item, ctx);
    case "plan":
      return planItem(item, ctx);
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

/**
 * Rows already built, by the Paddock item they came from: the React SDK keeps an
 * unchanged item's object, so a timeline update rebuilds only the rows whose items changed and
 * the renderers see the same row objects for the rest.
 */
export type PaddockTimelineCache = WeakMap<Item, OrchestrationV2ProjectedTurnItem>;

function cacheable(source: Item): boolean {
  return (
    source.kind !== "task" &&
    source.kind !== "thread" &&
    !(source.kind === "tool_call" && (source as ToolCallItem).tool === "subagent")
  );
}

/**
 * A Paddock thread timeline as T3 turn items, oldest first, for the timeline renderers
 * (web deriveTimelineEntriesFromVisibleTurnItems, mobile buildThreadFeed). A turn is a T3 run;
 * the session is the T3 thread. Items with no T3 row (harness facts, plan-keeping tool calls,
 * superseded text) and markers are left out.
 */
export function paddockVisibleTurnItems(
  input: PaddockTimelineInput,
  cache?: PaddockTimelineCache,
): OrchestrationV2ProjectedTurnItem[] {
  const sessionId = ThreadId.make(input.sessionId);
  const spawnedByToolCall = new Set<string>();
  const visit = (entry: PaddockTimelineEntry) => {
    if (entry.item.kind !== "tool_call") return;
    const call = entry.item as ToolCallItem;
    if (call.tool === "subagent" && call.spawnedThreadId)
      spawnedByToolCall.add(call.spawnedThreadId);
  };
  for (const node of input.nodes) {
    if (node.kind === "turn") node.entries.forEach(visit);
    else visit(node);
  }

  const out: OrchestrationV2ProjectedTurnItem[] = [];
  const push = (entry: PaddockTimelineEntry, runId: RunId | null) => {
    const ctx: Context = {
      sessionId,
      runId,
      ordinal: out.length,
      threads: input.threads,
      tasks: input.tasks,
    };
    const source = entry.item;
    const cached = cache?.get(source);
    if (cached !== undefined && cached.position === out.length && cached.item.runId === runId) {
      out.push(cached);
      return;
    }
    const item = itemOf(source, ctx, spawnedByToolCall);
    if (item === null) return;
    const row: OrchestrationV2ProjectedTurnItem = {
      position: out.length,
      visibility: "local",
      sourceThreadId: sessionId,
      sourceItemId: item.id,
      item,
    };
    if (cache !== undefined && cacheable(source)) cache.set(source, row);
    out.push(row);
  };
  for (const node of input.nodes) {
    if (node.kind !== "turn") {
      push(node, null);
      continue;
    }
    const runId = RunId.make(node.turn.id);
    for (const entry of node.entries) push(entry, runId);
    const turnError = node.turn.error;
    if (
      turnError !== null &&
      !node.entries.some((entry) => entry.kind === "item" && entry.item.id === turnError.id)
    ) {
      push({ kind: "item", item: turnError }, runId);
    }
  }
  return out;
}

/** The context meter's reading: the latest turn's context use and token counts. */
export function paddockTokenUsage(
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

const BACKGROUND_TASK_KIND = {
  shell: "command",
  monitor: "monitor",
  other: "background_task",
} as const satisfies Record<Task["kind"], OrchestrationV2PendingBackgroundTask["kind"]>;

/** The running tasks of the main thread as the background work a thread waits on. */
export function paddockPendingBackgroundTasks(
  tasks: ReadonlyArray<Task>,
): ReadonlyArray<OrchestrationV2PendingBackgroundTask> {
  return tasks.flatMap((task) =>
    task.threadId === "main" && (task.state === "running" || task.state === "unknown")
      ? [
          {
            taskId: task.id,
            kind: BACKGROUND_TASK_KIND[task.kind],
            ...(task.description ? { description: task.description } : {}),
            ...(task.command ? { command: task.command } : {}),
          },
        ]
      : [],
  );
}

/**
 * The timeline the SDK hooks publish piece by piece (entry order, turns, items, threads), read as
 * one list of nodes for the flat renderers; listeners hear about a batch of changes once.
 */
export class PaddockTimelineSink {
  #listeners = new Set<() => void>();
  #order: readonly Entry[] = [];
  #turns = new Map<string, { turn: TurnHead | undefined; entries: readonly Entry[] }>();
  #items = new Map<string, Item>();
  #threads = new Map<string, Thread>();
  #nodes: ReadonlyArray<PaddockTimelineNode> | null = null;
  #threadMap: ReadonlyMap<string, Thread> | null = null;
  #scheduled = false;

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  readonly nodes = (): ReadonlyArray<PaddockTimelineNode> => {
    this.#nodes ??= this.#build();
    return this.#nodes;
  };

  itemText(id: string): string | null {
    const item = this.#items.get(id);
    return item?.kind === "text" || item?.kind === "reasoning" ? item.text : null;
  }

  readonly threads = (): ReadonlyMap<string, Thread> => {
    this.#threadMap ??= new Map(this.#threads);
    return this.#threadMap;
  };

  setOrder(order: readonly Entry[]) {
    this.#order = order;
    this.#changed();
  }

  setTurn(id: string, turn: TurnHead | undefined, entries: readonly Entry[]) {
    this.#turns.set(id, { turn, entries });
    this.#changed();
  }

  setItem(id: string, item: Item | undefined) {
    if (item === undefined) this.#items.delete(id);
    else this.#items.set(id, item);
    this.#changed();
  }

  setThread(id: string, thread: Thread | undefined) {
    if (thread === undefined) this.#threads.delete(id);
    else this.#threads.set(id, thread);
    this.#threadMap = null;
    this.#changed();
  }

  dropTurn(id: string) {
    this.#turns.delete(id);
    this.#changed();
  }

  #entry(entry: Entry): PaddockTimelineEntry | null {
    if (entry.kind === "item") {
      const item = this.#items.get(entry.id);
      return item === undefined ? null : { kind: "item", item };
    }
    return null;
  }

  #build(): ReadonlyArray<PaddockTimelineNode> {
    const nodes: PaddockTimelineNode[] = [];
    for (const entry of this.#order) {
      if (entry.kind !== "turn") {
        const node = this.#entry(entry);
        if (node !== null) nodes.push(node);
        continue;
      }
      const turn = this.#turns.get(entry.id);
      if (turn?.turn === undefined) continue;
      nodes.push({
        kind: "turn",
        turn: turn.turn,
        entries: turn.entries.flatMap((child) => {
          const node = this.#entry(child);
          return node === null ? [] : [node];
        }),
      });
    }
    return nodes;
  }

  #changed() {
    this.#nodes = null;
    if (this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      for (const listener of this.#listeners) listener();
    });
  }
}
