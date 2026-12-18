import { type ExecResult, type FileContent, type FileEntry, PaddockError } from "@paddockai/client";
import type {
  FilesystemEntryMetadata,
  ProjectContentMatch,
  ProjectEntry,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { isProjectFaviconPath } from "@t3tools/shared/projectFavicon";
import {
  insertRankedSearchResult,
  normalizeSearchQuery,
  PATH_QUERY_PREFIX_PATTERN,
  type RankedSearchResult,
  scoreQueryMatch,
} from "@t3tools/shared/searchRanking";

export const AGENT_WORKSPACE_PATH = "/home/user/workspace";
const AGENT_HOME_PATH = AGENT_WORKSPACE_PATH.slice(0, AGENT_WORKSPACE_PATH.lastIndexOf("/"));
export const AGENT_FILE_READ_MAX_BYTES = 1024 * 1024;
const AGENT_FILE_CHUNK_BYTES = 4 * 1024 * 1024;
const CONTENT_MATCHES_PER_FILE = 100;
const CONTENT_LINE_MAX_LENGTH = 1000;

export function agentSandboxPath(cwd: string, relativePath: string): string {
  if (relativePath.startsWith("/")) return relativePath;
  const root = cwd.replace(/\/+$/, "");
  const relative = relativePath.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  return relative === "" || relative === "." ? root || "/" : `${root}/${relative}`;
}

export function agentRelativePath(cwd: string, path: string): string {
  const root = cwd.replace(/\/+$/, "");
  if (path === root) return "";
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

/**
 * A session's folder as an absolute sandbox path. `Session.cwd` is relative to the agent's
 * workspace, or absolute; null is the workspace itself.
 */
export function agentFolderPath(cwd: string | null | undefined): string {
  const path = cwd?.trim() ?? "";
  const parts: string[] = [];
  for (const part of (path.startsWith("/") ? path : `${AGENT_WORKSPACE_PATH}/${path}`).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

export function expandAgentHome(path: string): string {
  return path.replace(/^~(?=\/|$)/, AGENT_HOME_PATH);
}

export function agentAbsolutePath(path: string): string {
  return agentFolderPath(expandAgentHome(path.trim()));
}

export function agentParentPath(path: string): string {
  return path.slice(0, path.lastIndexOf("/")) || "/";
}

export function agentEntryMetadata(entry: FileEntry): FilesystemEntryMetadata {
  const type = entry.type === "symlink" ? entry.targetType : entry.type;
  if (type === "directory") return { kind: "directory" };
  if (type === "file") return { kind: "file", byteLength: entry.size };
  return { kind: "other" };
}

/** `Session.cwd` for a new session in `folder`: none for the workspace, relative inside it, else absolute. */
export function agentSessionCwd(folder: string): string | undefined {
  const path = agentFolderPath(folder);
  if (path === AGENT_WORKSPACE_PATH) return undefined;
  return path.startsWith(`${AGENT_WORKSPACE_PATH}/`)
    ? path.slice(AGENT_WORKSPACE_PATH.length + 1)
    : path;
}

export function agentProjectEntries(
  cwd: string,
  entries: ReadonlyArray<FileEntry>,
): ProjectEntry[] {
  const result: ProjectEntry[] = [];
  for (const entry of entries) {
    const { kind } = agentEntryMetadata(entry);
    const path = agentRelativePath(cwd, entry.path);
    if (kind !== "other" && path !== "") result.push({ path, kind });
  }
  return result.sort((left, right) =>
    left.kind === right.kind
      ? left.path.localeCompare(right.path)
      : left.kind === "directory"
        ? -1
        : 1,
  );
}

export function isBinaryContent(data: Uint8Array): boolean {
  return data.subarray(0, 8192).includes(0);
}

export const AGENT_FILE_LIST_COMMAND = ["rg", "--files", "--hidden", "--glob=!.git", "."];

const RG_NO_MATCHES = 1;
const RG_ERROR = 2;

export function execFailureMessage(result: ExecResult): string {
  const detail = result.stderr.trim().split("\n")[0];
  return detail
    ? detail
    : result.signal !== null
      ? `rg was stopped by ${result.signal}`
      : `rg exited with ${result.exitCode ?? "no code"}`;
}

function outputLines(result: ExecResult): string[] {
  const lines = result.stdout.split("\n");
  if (result.truncated) lines.pop();
  return lines.filter((line) => line !== "");
}

function rgOutput(
  result: ExecResult,
): { readonly lines: string[]; readonly partial: boolean } | null {
  if (result.exitCode === 0 || result.exitCode === RG_NO_MATCHES)
    return { lines: outputLines(result), partial: result.truncated };
  if (result.exitCode !== RG_ERROR) return null;
  const lines = outputLines(result);
  return lines.length === 0 ? null : { lines, partial: true };
}

export function isRgPatternError(result: ExecResult): boolean {
  return result.exitCode === RG_ERROR && result.stderr.trimStart().startsWith("regex parse error");
}

export function agentFileListPaths(
  result: ExecResult,
): { readonly paths: ReadonlyArray<string>; readonly truncated: boolean } | null {
  const output = rgOutput(result);
  if (output === null) return null;
  return {
    paths: output.lines.map((line) => line.replace(/^\.\//, "")),
    truncated: output.partial,
  };
}

function parentPaths(path: string): string[] {
  const parents: string[] = [];
  for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1))
    parents.push(path.slice(0, slash));
  return parents;
}

function scoreEntryPath(path: string, query: string): number | null {
  const lowerPath = path.toLowerCase();
  const name = lowerPath.slice(lowerPath.lastIndexOf("/") + 1);
  const nameScore = scoreQueryMatch({
    value: name,
    query,
    exactBase: 0,
    prefixBase: 100,
    boundaryBase: 200,
    includesBase: 300,
    fuzzyBase: 1000,
    boundaryMarkers: [" ", "-", "_", "."],
  });
  const pathScore = scoreQueryMatch({
    value: lowerPath,
    query,
    exactBase: 50,
    prefixBase: 400,
    boundaryBase: 500,
    includesBase: 600,
    fuzzyBase: 2000,
    boundaryMarkers: ["/", " ", "-", "_", "."],
  });
  if (nameScore === null) return pathScore;
  return pathScore === null ? nameScore : Math.min(nameScore, pathScore);
}

export function searchAgentFilePaths(
  paths: ReadonlyArray<string>,
  input: Pick<ProjectSearchEntriesInput, "query" | "limit" | "kind" | "imageOnly">,
  listTruncated: boolean,
): ProjectSearchEntriesResult {
  const candidates: ProjectEntry[] = [];
  if (input.kind !== "file" && !input.imageOnly) {
    const directories = new Set<string>();
    for (const path of paths) for (const parent of parentPaths(path)) directories.add(parent);
    for (const path of directories) candidates.push({ path, kind: "directory" });
  }
  if (input.kind !== "directory")
    for (const path of paths)
      if (!input.imageOnly || isProjectFaviconPath(path)) candidates.push({ path, kind: "file" });

  const query = normalizeSearchQuery(input.query, {
    trimLeadingPattern: PATH_QUERY_PREFIX_PATTERN,
  });
  const ranked: RankedSearchResult<ProjectEntry>[] = [];
  let matched = 0;
  for (const entry of candidates) {
    const score =
      query === "" ? entry.path.split("/").length * 100 : scoreEntryPath(entry.path, query);
    if (score === null) continue;
    matched += 1;
    insertRankedSearchResult(ranked, { item: entry, score, tieBreaker: entry.path }, input.limit);
  }
  return {
    entries: ranked.map((result) => result.item),
    truncated: listTruncated || matched > input.limit,
  };
}

export function agentContentSearchCommand(
  input: Pick<ProjectSearchContentsInput, "query" | "caseSensitive" | "wholeWord" | "useRegex">,
): string[] {
  return [
    "rg",
    "--json",
    "--hidden",
    "--glob=!.git",
    `--max-count=${CONTENT_MATCHES_PER_FILE}`,
    input.caseSensitive ? "--case-sensitive" : "--ignore-case",
    ...(input.wholeWord ? ["--word-regexp"] : []),
    ...(input.useRegex ? [] : ["--fixed-strings"]),
    "-e",
    input.query,
    ".",
  ];
}

interface RipgrepMatch {
  readonly type: string;
  readonly data?: {
    readonly path?: { readonly text?: string };
    readonly lines?: { readonly text?: string };
    readonly line_number?: number;
    readonly submatches?: ReadonlyArray<{ readonly start: number; readonly end: number }>;
  };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function charIndex(bytes: Uint8Array, byteOffset: number): number {
  return decoder.decode(bytes.subarray(0, byteOffset)).length;
}

export function agentContentSearchResult(
  result: ExecResult,
  limit: number,
): ProjectSearchContentsResult | null {
  const output = rgOutput(result);
  if (output === null) return null;
  const matches: ProjectContentMatch[] = [];
  let more = false;
  for (const line of output.lines) {
    if (!line.startsWith('{"type":"match"')) continue;
    if (matches.length >= limit) {
      more = true;
      break;
    }
    let record: RipgrepMatch;
    try {
      record = JSON.parse(line) as RipgrepMatch;
    } catch {
      continue;
    }
    const path = record.data?.path?.text;
    const text = record.data?.lines?.text;
    const lineNumber = record.data?.line_number;
    if (path === undefined || text === undefined || lineNumber === undefined) continue;
    const lineContent = text.replace(/\r?\n$/, "");
    const bytes = encoder.encode(lineContent);
    matches.push({
      path: path.replace(/^\.\//, ""),
      lineNumber,
      lineContent: lineContent.slice(0, CONTENT_LINE_MAX_LENGTH),
      matchRanges: (record.data?.submatches ?? [])
        .map((submatch) => ({
          start: charIndex(bytes, submatch.start),
          end: charIndex(bytes, submatch.end),
        }))
        .filter((range) => range.end <= CONTENT_LINE_MAX_LENGTH),
    });
  }
  return { matches, truncated: more || output.partial };
}

export class AgentFileTooLargeError extends Schema.TaggedError<AgentFileTooLargeError>()(
  "AgentFileTooLargeError",
  { size: Schema.Number, maxBytes: Schema.Number },
) {}

/** A read whose bytes are not the ones the server said it sent. */
export class AgentFileReadMismatchError extends Schema.TaggedError<AgentFileReadMismatchError>()(
  "AgentFileReadMismatchError",
  { start: Schema.Number, expected: Schema.Number, received: Schema.Number },
) {}

/**
 * Throws AgentFileReadMismatchError unless `content`, a read from `start`, holds the bytes the
 * server declared for it: a range that begins at `start`, ends inside the file and is as long as
 * its data, or a whole file read from its first byte.
 */
export function checkFileContent(content: FileContent, start = 0): void {
  const expected =
    content.range === null ? content.size - start : content.range.end - content.range.start + 1;
  const received = content.data.length;
  if (
    (content.range !== null && content.range.start !== start) ||
    received !== expected ||
    start + received > content.size
  ) {
    throw new AgentFileReadMismatchError({ start, expected, received });
  }
}

/**
 * Reads a whole sandbox file in byte ranges, so no single response holds a large file, and
 * refuses one over `maxBytes` after its first range. A range that fails {@link checkFileContent}
 * stops the read.
 */
export async function* agentFileChunks(
  read: (range: { readonly start: number; readonly end: number }) => Promise<FileContent>,
  options: { readonly maxBytes: number; readonly chunkBytes?: number },
): AsyncGenerator<Uint8Array> {
  const chunkBytes = options.chunkBytes ?? AGENT_FILE_CHUNK_BYTES;
  let start = 0;
  let size = Infinity;
  while (start < size) {
    let content: FileContent;
    try {
      content = await read({ start, end: start + chunkBytes - 1 });
    } catch (cause) {
      if (start === 0 && PaddockError.is(cause) && cause.status === 416) return;
      throw cause;
    }
    if (content.size > options.maxBytes) {
      throw new AgentFileTooLargeError({ size: content.size, maxBytes: options.maxBytes });
    }
    size = content.size;
    checkFileContent(content, start);
    if (content.data.length === 0) return;
    yield content.data;
    start += content.data.length;
  }
}

export async function readAgentFileChunks(
  read: (range: { readonly start: number; readonly end: number }) => Promise<FileContent>,
  options: { readonly maxBytes: number; readonly chunkBytes?: number },
): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of agentFileChunks(read, options)) chunks.push(chunk);
  return chunks;
}
