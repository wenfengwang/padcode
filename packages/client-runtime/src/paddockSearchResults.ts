import type {
  OrchestrationV2FileSearchResult,
  OrchestrationV2WebSearchResult,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

interface SearchCall {
  readonly tool: string;
  readonly rawName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly isError: boolean;
}

const PREVIEW_MAX_CHARS = 8_000;
const SUMMARY_LINE =
  /^(?:Found \d+ files?(?: limit: \d+)?(?:,? offset: \d+)?|No files found(?: matching pattern)?|No entries at this offset\..*)$/;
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

const listsFiles = (call: SearchCall) =>
  call.tool === "glob" ||
  (call.rawName === "Grep" &&
    (call.args.output_mode === undefined || call.args.output_mode === "files_with_matches"));

export function paddockFileSearchResults(
  call: SearchCall,
  output: string,
): OrchestrationV2FileSearchResult[] {
  const text = output.trim();
  if (text === "") return [];
  const root = nonEmpty(call.args.path) ?? ".";
  if (call.isError || !listsFiles(call)) return [{ fileName: root, preview: preview(text) }];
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
  if (isRecord(output) && output.type === "web_search_tool_result_error") {
    const code = nonEmpty(output.error_code);
    return code === undefined ? [] : [{ snippet: code }];
  }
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
