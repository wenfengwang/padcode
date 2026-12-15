import type {
  OrchestrationV2FileSearchResult,
  OrchestrationV2WebSearchResult,
} from "@t3tools/contracts";

interface SearchCall {
  readonly tool: string;
  readonly rawName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly isError: boolean;
}

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const SEARCH_NOTE =
  /^(?:Found \d+ (?:files?|total occurrences?)\b.*|No (?:files|matches) found\.?|\(Results are truncated\..*\)|\[.*\b(?:Showing|limit|truncated|results)\b.*\])$/i;

const MATCH_LINE = /^(.+?):(\d+):\s?(.*)$/;
const LINE_IN_FILE = /^(\d+)[:-]\s?(.*)$/;

type FileSearchMode = "list" | "content" | "raw";

function fileSearchMode(call: SearchCall): FileSearchMode {
  if (call.tool === "glob") return "list";
  if (call.rawName !== "Grep") return "content";
  const mode = call.args.output_mode;
  return mode === "content" ? "content" : mode === "count" ? "raw" : "list";
}

function singleFileResults(
  lines: ReadonlyArray<string>,
  path: string,
): OrchestrationV2FileSearchResult[] | null {
  const results: OrchestrationV2FileSearchResult[] = [];
  for (const line of lines) {
    if (line === "--") continue;
    const match = LINE_IN_FILE.exec(line);
    if (!match || Number(match[1]) <= 0) return null;
    results.push({ fileName: path, line: Number(match[1]), preview: match[2]! });
  }
  return results;
}

function contentResults(lines: ReadonlyArray<string>): OrchestrationV2FileSearchResult[] | null {
  const files = new Set(lines.flatMap((line) => MATCH_LINE.exec(line)?.[1] ?? []));
  const results: OrchestrationV2FileSearchResult[] = [];
  for (const line of lines) {
    if (line === "--") continue;
    const match = MATCH_LINE.exec(line);
    if (match && Number(match[2]) > 0) {
      results.push({ fileName: match[1]!, line: Number(match[2]), preview: match[3]! });
      continue;
    }
    const file = [...files].find((candidate) => line.startsWith(`${candidate}-`));
    const context = file === undefined ? null : LINE_IN_FILE.exec(line.slice(file.length + 1));
    if (file === undefined || !context || Number(context[1]) <= 0) return null;
    results.push({ fileName: file, line: Number(context[1]), preview: context[2]! });
  }
  return results;
}

export function paddockFileSearchResults(
  call: SearchCall,
  output: string,
): OrchestrationV2FileSearchResult[] {
  const raw = output.trim();
  if (raw === "") return [];
  const root = nonEmpty(call.args.path) ?? ".";
  const whole = [{ fileName: root, preview: raw }];
  if (call.isError) return whole;
  const lines = output
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "" && !SEARCH_NOTE.test(line.trim()));
  if (lines.length === 0) return [];
  switch (fileSearchMode(call)) {
    case "list":
      return lines.map((line) => ({ fileName: line.trim() }));
    case "content": {
      const path = nonEmpty(call.args.path);
      return (
        (path === undefined ? null : singleFileResults(lines, path)) ??
        contentResults(lines) ??
        whole
      );
    }
    case "raw":
      return whole;
  }
}

function webResult(value: unknown): OrchestrationV2WebSearchResult | null {
  if (typeof value === "string") {
    const text = nonEmpty(value);
    return text === undefined
      ? null
      : /^https?:\/\//.test(text)
        ? { url: text }
        : { snippet: text };
  }
  if (!isRecord(value)) return null;
  const title = nonEmpty(value.title) ?? nonEmpty(value.name);
  const url = nonEmpty(value.url) ?? nonEmpty(value.link) ?? nonEmpty(value.href);
  const snippet =
    nonEmpty(value.snippet) ??
    nonEmpty(value.description) ??
    (typeof value.text === "string" ? nonEmpty(value.text) : undefined);
  if (title === undefined && url === undefined && snippet === undefined) return null;
  return {
    ...(title === undefined ? {} : { title }),
    ...(url === undefined ? {} : { url }),
    ...(snippet === undefined ? {} : { snippet }),
  };
}

function claudeLinks(output: string): OrchestrationV2WebSearchResult[] {
  return output.split("\n").flatMap((line) => {
    if (!line.startsWith("Links: ")) return [];
    try {
      const links: unknown = JSON.parse(line.slice("Links: ".length));
      return Array.isArray(links) ? links.flatMap((link) => webResult(link) ?? []) : [];
    } catch {
      return [];
    }
  });
}

export function paddockWebSearchResults(
  output: unknown,
  outputText: string,
  isError: boolean,
): OrchestrationV2WebSearchResult[] {
  const raw = outputText.trim();
  const whole = raw === "" ? [] : [{ snippet: raw }];
  if (isError) return whole;
  const list = Array.isArray(output)
    ? output
    : isRecord(output) && Array.isArray(output.results)
      ? output.results
      : isRecord(output) && output.results === null
        ? []
        : null;
  const results =
    list !== null
      ? list.flatMap((entry) => webResult(entry) ?? [])
      : typeof output === "string"
        ? claudeLinks(output)
        : [];
  const seen = new Set<string>();
  const unique = results.filter((result) => {
    const key = result.url ?? JSON.stringify(result);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return unique.length > 0 || list !== null ? unique : whole;
}
