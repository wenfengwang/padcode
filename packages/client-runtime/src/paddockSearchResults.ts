import type {
  OrchestrationV2FileSearchResult,
  OrchestrationV2WebSearchResult,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { parseGrepOutput } from "@t3tools/shared/grepOutput";

interface SearchCall {
  readonly tool: string;
  readonly rawName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly isError: boolean;
}

const PREVIEW_MAX_CHARS = 8_000;
const SUMMARY_LINE =
  /^(?:Found \d+ (?:files?|total occurrences?)\b|No (?:files|matches|entries)\b)/i;
const NOTE_LINE = /^(?:\(.*\)|\[.*\])$/;

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const preview = (text: string) =>
  text.slice(
    0,
    splitsSurrogatePair(text, PREVIEW_MAX_CHARS) ? PREVIEW_MAX_CHARS - 1 : PREVIEW_MAX_CHARS,
  );

function claudeGrepMode(args: SearchCall["args"]): "list" | "content" | "count" {
  const mode =
    args.output_mode ??
    (args["-c"] === true ? "count" : args["-l"] === true ? "files_with_matches" : undefined);
  return mode === "content" ? "content" : mode === "count" ? "count" : "list";
}

const CONTEXT_ARGS = ["-A", "-B", "-C", "context"] as const;

const showsContext = (args: SearchCall["args"]) =>
  CONTEXT_ARGS.some((name) => typeof args[name] === "number" && args[name] > 0);

function fileList(output: string, root: string): OrchestrationV2FileSearchResult[] {
  const files: OrchestrationV2FileSearchResult[] = [];
  const notes: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || SUMMARY_LINE.test(trimmed)) continue;
    if (NOTE_LINE.test(trimmed)) notes.push(trimmed);
    else files.push({ fileName: trimmed });
  }
  return notes.length === 0
    ? files
    : [...files, { fileName: root, preview: preview(notes.join("\n")) }];
}

export function paddockFileSearchResults(
  call: SearchCall,
  output: string,
): OrchestrationV2FileSearchResult[] {
  const text = output.trim();
  if (text === "") return [];
  const root = nonEmpty(call.args.path) ?? nonEmpty(call.args.file_path) ?? ".";
  const whole = [{ fileName: root, preview: preview(text) }];
  if (call.isError) return whole;
  const mode =
    call.tool === "glob" ? "list" : call.rawName === "Grep" ? claudeGrepMode(call.args) : "content";
  switch (mode) {
    case "list":
      return fileList(output, root);
    case "content":
      return showsContext(call.args) ? whole : [...(parseGrepOutput(output, root) ?? whole)];
    case "count":
      return whole;
  }
}

function webResult(value: unknown): OrchestrationV2WebSearchResult | null {
  if (!isRecord(value)) return null;
  const title = nonEmpty(value.title);
  const url = nonEmpty(value.url) ?? nonEmpty(value.source);
  const snippet = nonEmpty(value.snippet);
  if (title === undefined && url === undefined && snippet === undefined) return null;
  return {
    ...(title === undefined ? {} : { title }),
    ...(url === undefined ? {} : { url }),
    ...(snippet === undefined ? {} : { snippet }),
  };
}

function claudeLinks(output: string): unknown[] {
  return output.split(/\r?\n/).flatMap((line) => {
    if (!line.startsWith("Links: ")) return [];
    try {
      const links: unknown = JSON.parse(line.slice("Links: ".length));
      return Array.isArray(links) ? links : [];
    } catch {
      return [];
    }
  });
}

export function paddockWebSearchResults(
  output: unknown,
  isError: boolean,
): OrchestrationV2WebSearchResult[] {
  const text = typeof output === "string" ? output.trim() : "";
  const whole = text === "" ? [] : [{ snippet: preview(text) }];
  if (isError) return whole;
  const entries =
    typeof output === "string"
      ? claudeLinks(output)
      : Array.isArray(output)
        ? output
        : isRecord(output) && Array.isArray(output.results)
          ? output.results
          : [];
  const seen = new Set<string>();
  const results = entries.flatMap((entry) => {
    const result = webResult(entry);
    if (result === null) return [];
    const key = result.url ?? JSON.stringify(result);
    if (seen.has(key)) return [];
    seen.add(key);
    return [result];
  });
  return results.length === 0 && typeof output === "string" ? whole : results;
}
