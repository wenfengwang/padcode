/**
 * Pure mappings between Paddock 0.1 records and T3 orchestration shapes (plan §2.3, §2.4).
 * No I/O here, so every rule is unit-testable.
 */
import type {
  OrchestrationV2PlanStep,
  OrchestrationV2UserInputQuestion,
  RuntimeMode,
} from "@t3tools/contracts";

/** Paddock's `Question` (264 §6.1), as it arrives in `session.question.asked`. */
export interface PaddockQuestion {
  readonly id: string;
  readonly header: string | null;
  readonly prompt: string;
  readonly options: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly description: string | null;
  }>;
  readonly multiSelect: boolean;
  readonly freeText: boolean;
  readonly default?: {
    readonly optionIds: ReadonlyArray<string>;
    readonly text: string | null;
  } | null;
}

export interface PaddockQuestionAnswer {
  optionIds: Array<string>;
  text: string | null;
}

const nonEmpty = (value: string | null | undefined, fallback: string) => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : fallback;
};

/** A Paddock question as T3's `UserInputQuestion`; option `value` carries the Paddock option id. */
export function toT3Question(question: PaddockQuestion): OrchestrationV2UserInputQuestion {
  const defaultOption = question.default?.optionIds[0];
  const initialAnswer = defaultOption ?? question.default?.text ?? undefined;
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
    ...(initialAnswer ? { initialAnswer } : {}),
  };
}

/**
 * T3 answers (`Record<questionId, string | string[]>`, keyed by option `value`) as Paddock answers:
 * a string equal to an option id selects it, an array selects its option ids, any other string is
 * typed text. Labels are accepted too, since some clients answer by label.
 */
export function toPaddockAnswers(
  questions: ReadonlyArray<PaddockQuestion>,
  answers: Readonly<Record<string, unknown>> | undefined,
): Record<string, PaddockQuestionAnswer> {
  const out: Record<string, PaddockQuestionAnswer> = {};
  for (const question of questions) {
    const raw = answers?.[question.id];
    if (raw === undefined || raw === null) continue;
    const values = (Array.isArray(raw) ? raw : [raw]).filter(
      (value): value is string => typeof value === "string" && value.trim() !== "",
    );
    const optionIds: Array<string> = [];
    const text: Array<string> = [];
    for (const value of values) {
      const option =
        question.options.find((candidate) => candidate.id === value) ??
        question.options.find((candidate) => candidate.label === value);
      if (option) {
        if (!optionIds.includes(option.id)) optionIds.push(option.id);
      } else text.push(value);
    }
    out[question.id] = {
      optionIds: question.multiSelect ? optionIds : optionIds.slice(0, 1),
      text: text.length && question.freeText ? text.join("\n") : null,
    };
    // A typed answer to a question without free text cannot be sent; keep it as text anyway when
    // no option matched, so Paddock's validation explains the refusal instead of a silent drop.
    if (!question.freeText && text.length && optionIds.length === 0)
      out[question.id] = { optionIds: [], text: text.join("\n") };
  }
  return out;
}

/**
 * Paddock's permission modes, each carried by one T3 runtime mode: full-access = bypass,
 * auto = auto, auto-accept-edits = workspace. Pi has no permission system and runs only in bypass.
 */
export function paddockRuntimeModes(harness: string): ReadonlyArray<RuntimeMode> {
  return harness === "pi" ? ["full-access"] : ["full-access", "auto", "auto-accept-edits"];
}

export type PaddockPermissionMode = "bypass" | "auto" | "workspace";

export function toPermissionMode(mode: RuntimeMode, harness: string): PaddockPermissionMode {
  if (harness === "pi") return "bypass";
  switch (mode) {
    case "auto":
      return "auto";
    case "auto-accept-edits":
    case "approval-required":
      return "workspace";
    case "full-access":
      return "bypass";
  }
}

export type PaddockPlanItem = { readonly text: string; readonly status: string };

export function toPlanSteps(
  planMessageId: string,
  items: ReadonlyArray<PaddockPlanItem>,
): Array<OrchestrationV2PlanStep> {
  return items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.text.trim() !== "")
    .map(({ item, index }) => ({
      id: `${planMessageId}:${index}`,
      text: item.text.trim(),
      status:
        item.status === "completed"
          ? ("completed" as const)
          : item.status === "in_progress"
            ? ("running" as const)
            : ("pending" as const),
    }));
}

export type ToolPresentation =
  | { readonly type: "command_execution"; readonly input: string }
  | {
      readonly type: "file_change";
      readonly fileName: string;
      readonly oldStr?: string;
      readonly newStr?: string;
      readonly diffStr?: string;
    }
  | { readonly type: "file_search"; readonly pattern?: string }
  | { readonly type: "web_search"; readonly patterns?: ReadonlyArray<string> }
  | { readonly type: "dynamic_tool"; readonly toolName: string; readonly input: unknown };

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

/** How a Paddock tool call shows in T3 (plan §2.3): the `tool` name is Paddock's normalized one. */
export function toolPresentation(tool: string, rawName: string, input: unknown): ToolPresentation {
  const args = record(input);
  switch (tool) {
    case "shell": {
      const command = args.command;
      const text = Array.isArray(command)
        ? command.filter((part) => typeof part === "string").join(" ")
        : (str(command) ?? str(args.cmd) ?? rawName);
      return { type: "command_execution", input: text };
    }
    case "file_edit":
    case "file_write":
    case "file_patch": {
      const fileName =
        str(args.file_path) ??
        str(args.path) ??
        str(args.notebook_path) ??
        str(args.file) ??
        rawName;
      const oldStr = str(args.old_string);
      const newStr =
        str(args.new_string) ?? (tool === "file_write" ? str(args.content) : undefined);
      const diffStr =
        str(args.patch) ?? str(args.diff) ?? (tool === "file_patch" ? str(args.input) : undefined);
      return {
        type: "file_change",
        fileName,
        ...(oldStr === undefined ? {} : { oldStr }),
        ...(newStr === undefined ? {} : { newStr }),
        ...(diffStr === undefined ? {} : { diffStr }),
      };
    }
    case "glob":
    case "grep": {
      const pattern = str(args.pattern) ?? str(args.query);
      return { type: "file_search", ...(pattern === undefined ? {} : { pattern }) };
    }
    case "web_search": {
      const query = str(args.query) ?? str(args.q);
      return { type: "web_search", ...(query === undefined ? {} : { patterns: [query] }) };
    }
    default:
      return { type: "dynamic_tool", toolName: rawName || tool, input };
  }
}

/** Tool output as text for command rows: Paddock carries the harness's own output value. */
export function outputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (output === null || output === undefined) return "";
  if (Array.isArray(output))
    return output
      .map((part) => {
        const value = record(part);
        return typeof value.text === "string" ? value.text : JSON.stringify(part);
      })
      .join("");
  const value = record(output);
  if (typeof value.stdout === "string" || typeof value.stderr === "string")
    return [value.stdout, value.stderr]
      .filter((part) => typeof part === "string" && part)
      .join("\n");
  if (typeof value.output === "string") return value.output;
  if (typeof value.text === "string") return value.text;
  return JSON.stringify(output);
}

/** The new part of a snapshot over the previous one, or the whole text when it does not extend it. */
export function snapshotDelta(previous: string | undefined, next: string): string {
  if (previous !== undefined && next.startsWith(previous)) return next.slice(previous.length);
  return next;
}

interface OutputTail {
  readonly text: string;
  readonly totalBytes: number;
  readonly truncated: boolean;
}

export function outputChunk(
  previous: OutputTail | null,
  next: OutputTail,
): { readonly text: string; readonly gap: boolean } {
  if (previous === null) return { text: next.text, gap: next.truncated };
  const written = next.totalBytes - previous.totalBytes;
  if (written <= 0) return { text: "", gap: false };
  const bytes = new TextEncoder().encode(next.text);
  if (written >= bytes.length) return { text: next.text, gap: written > bytes.length };
  return { text: new TextDecoder().decode(bytes.subarray(bytes.length - written)), gap: false };
}
