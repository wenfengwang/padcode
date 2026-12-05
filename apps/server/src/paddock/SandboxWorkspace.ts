// @effect-diagnostics nodeBuiltinImport:off -- POSIX path math for sandbox paths, no I/O.
// @effect-diagnostics globalDateInEffect:off -- the file-list cache's age, kept in Promise code.
import * as NodePath from "node:path";

/**
 * `WorkspaceEntries` and `WorkspaceFileSystem` for sandbox projects (plan §3.2): T3's versions read
 * the host disk with node:fs and fff, so a `/sandboxes/...` project is served here instead (files
 * API, `rg`, `git`), with T3's checks; everything else goes to T3's own services.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type {
  FilesystemBrowseInput,
  FilesystemEntryMetadata,
  ProjectContentMatch,
  ProjectEntry,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
} from "@t3tools/contracts";
import { isProjectFaviconPath } from "@t3tools/shared/projectFavicon";
import { isExplicitRelativePath } from "@t3tools/shared/path";
import {
  insertRankedSearchResult,
  normalizeSearchQuery,
  PATH_QUERY_PREFIX_PATTERN,
  scoreQueryMatch,
  type RankedSearchResult,
} from "@t3tools/shared/searchRanking";

import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as ServerConfig from "../config.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as WorkspaceSearchIndex from "../workspace/WorkspaceSearchIndex.ts";
import {
  acquireExecSlot,
  execCollect,
  paddockApi,
  parseSandboxPath,
  toSandboxVirtualPath,
  type SandboxLocation,
} from "./sandboxRemote.ts";

const posix = NodePath.posix;

const PROJECT_READ_FILE_MAX_BYTES = 1024 * 1024;
const WORKSPACE_INDEX_MAX_ENTRIES = 25_000;
const CONTENT_SEARCH_MAX_MATCHES_PER_FILE = 100;
const CONTENT_LINE_MAX_LENGTH = 512;
const IGNORED_FILES_LIMIT = 200;
const IGNORE_CHECK_CHUNK_SIZE = 1000;
const FILE_LIST_TTL_MS = 15_000;
const UTF8_BOM = "﻿";

const MODULE = "WorkspaceEntries";

const statusOf = (cause: unknown) => (cause as { status?: unknown } | undefined)?.status;

// NTFS spellings included, as T3 checks them.
const isGitMetadataName = (segment: string) => {
  const name = (segment.split(":")[0] ?? "").replace(/[. ]+$/, "").toUpperCase();
  return name === ".GIT" || name === "GIT~1";
};

const isWithin = (root: string, path: string) =>
  root === "/" ? true : path === root || path.startsWith(`${root}/`);

const stripDotSlash = (path: string) => (path.startsWith("./") ? path.slice(2) : path);

/** Every file `rg` lists, and each folder above one, sorted. */
export function entriesFromFiles(files: ReadonlyArray<string>): Array<ProjectEntry> {
  const directories = new Set<string>();
  const entries: Array<ProjectEntry> = [];
  for (const file of files) {
    if (!file) continue;
    entries.push({ path: file, kind: "file" });
    for (let index = file.indexOf("/"); index !== -1; index = file.indexOf("/", index + 1)) {
      directories.add(file.slice(0, index));
    }
  }
  for (const directory of directories) entries.push({ path: directory, kind: "directory" });
  return entries.toSorted((left, right) => left.path.localeCompare(right.path));
}

/** T3's quick-open ranking over paths: name matches first, then path matches; lower is better. */
export function rankEntries(
  entries: ReadonlyArray<ProjectEntry>,
  query: string,
  limit: number,
): { readonly entries: Array<ProjectEntry>; readonly truncated: boolean } {
  if (query === "") {
    return { entries: entries.slice(0, limit), truncated: entries.length > limit };
  }
  const ranked: Array<RankedSearchResult<ProjectEntry>> = [];
  let matched = 0;
  for (const entry of entries) {
    const lowerPath = entry.path.toLowerCase();
    const name = lowerPath.slice(lowerPath.lastIndexOf("/") + 1);
    const byName = scoreQueryMatch({
      value: name,
      query,
      exactBase: 0,
      prefixBase: 10,
      boundaryBase: 20,
      includesBase: 30,
      fuzzyBase: 100,
    });
    const byPath = scoreQueryMatch({
      value: lowerPath,
      query,
      exactBase: 5,
      prefixBase: 40,
      boundaryBase: 50,
      includesBase: 60,
      fuzzyBase: 200,
      boundaryMarkers: ["/", "-", "_", " ", "."],
    });
    const score = byName === null ? byPath : byPath === null ? byName : Math.min(byName, byPath);
    if (score === null) continue;
    matched += 1;
    insertRankedSearchResult(ranked, { item: entry, score, tieBreaker: entry.path }, limit);
  }
  return { entries: ranked.map((result) => result.item), truncated: matched > limit };
}

/** One `rg --json` match as T3's content match; undefined for a line that is not text. */
export function contentMatchFromRg(line: string): ProjectContentMatch | undefined {
  let message: {
    type?: string;
    data?: {
      path?: { text?: string };
      lines?: { text?: string };
      line_number?: number;
      submatches?: Array<{ start: number; end: number }>;
    };
  };
  try {
    message = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (message.type !== "match" || !message.data) return undefined;
  const path = message.data.path?.text;
  const rawLine = message.data.lines?.text;
  const lineNumber = message.data.line_number;
  if (!path || rawLine === undefined || !lineNumber) return undefined;
  const text = rawLine.replace(/\r?\n$/, "");
  let lineContent = text.slice(0, CONTENT_LINE_MAX_LENGTH);
  // Keep a surrogate pair whole.
  const last = lineContent.charCodeAt(lineContent.length - 1);
  if (lineContent.length === CONTENT_LINE_MAX_LENGTH && last >= 0xd800 && last <= 0xdbff) {
    lineContent = lineContent.slice(0, -1);
  }
  const bytes = Buffer.from(rawLine, "utf8");
  // rg reports byte offsets; T3 wants string offsets.
  const toIndex = (offset: number) => bytes.subarray(0, offset).toString("utf8").length;
  const matchRanges = (message.data.submatches ?? [])
    .map((submatch) => ({ start: toIndex(submatch.start), end: toIndex(submatch.end) }))
    .filter((range) => range.end > range.start && range.end <= lineContent.length);
  return { path: stripDotSlash(path), lineNumber, lineContent, matchRanges };
}

const RG_COMMON = ["rg", "--no-config", "--hidden", "--glob", "!.git"];

const projectLocation = (cwd: string): SandboxLocation | undefined => parseSandboxPath(cwd);

/** The browse target of a sandbox browse, or undefined for a local one. */
const browseTarget = (input: FilesystemBrowseInput): string | undefined => {
  if (input.partialPath.startsWith("/sandboxes/")) return input.partialPath;
  if (
    input.cwd !== undefined &&
    parseSandboxPath(input.cwd) &&
    isExplicitRelativePath(input.partialPath)
  ) {
    return posix.resolve(input.cwd, input.partialPath);
  }
  return undefined;
};

// == WorkspaceEntries

/**
 * Under the Padcode router a user's server touches no local workspace: these stand in for the
 * local services, so every non-sandbox cwd or path (absolute, `~/`, another home) is refused.
 */
const refusedRoot = Effect.fn("SandboxWorkspace.refusedRoot")(function* (input: {
  readonly cwd: string;
}) {
  return yield* new WorkspacePaths.WorkspaceRootNotExistsError({
    workspaceRoot: input.cwd,
    normalizedWorkspaceRoot: input.cwd,
  });
});

const refusedPath = Effect.fn("SandboxWorkspace.refusedPath")(function* (input: {
  readonly cwd: string;
  readonly relativePath: string;
}) {
  return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
    workspaceRoot: input.cwd,
    relativePath: input.relativePath,
  });
});

const refusedBrowse = Effect.fn("SandboxWorkspace.refusedBrowse")(function* (input: {
  readonly cwd?: string | undefined;
  readonly partialPath: string;
}) {
  return yield* new WorkspaceEntries.WorkspaceEntriesReadDirectoryError({
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    partialPath: input.partialPath,
    parentPath: input.partialPath,
    cause: new Error("Only sandbox paths are available here."),
  });
});

const localEntriesRefused = WorkspaceEntries.WorkspaceEntries.of({
  browse: refusedBrowse,
  list: refusedRoot,
  search: refusedRoot,
  listIgnoredFiles: refusedRoot,
  searchContents: refusedRoot,
  refresh: Effect.fn("SandboxWorkspace.refusedRefresh")(function* () {}),
});

const localFileSystemRefused = WorkspaceFileSystem.WorkspaceFileSystem.of({
  getMetadata: Effect.fn("SandboxWorkspace.refusedMetadata")(function* (input) {
    return yield* Effect.succeed({ entries: input.paths.map(() => null) });
  }),
  readFile: refusedPath,
  writeFile: refusedPath,
});

const routerManaged = Effect.map(
  ServerConfig.ServerConfig,
  (config) => config.routerSecret !== undefined,
);

const makeEntries = Effect.gen(function* () {
  const inner = (yield* routerManaged)
    ? localEntriesRefused
    : yield* WorkspaceEntries.WorkspaceEntries;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const fileLists = new Map<
    string,
    { readonly at: number; readonly files: Promise<Array<string>> }
  >();

  const readDirectoryError =
    (input: {
      readonly cwd?: string | undefined;
      readonly partialPath: string;
      readonly parentPath: string;
    }) =>
    (cause: unknown) =>
      new WorkspaceEntries.WorkspaceEntriesReadDirectoryError({
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        partialPath: input.partialPath,
        parentPath: input.parentPath,
        cause:
          statusOf(cause) === 404
            ? Object.assign(new Error("ENOENT"), { code: "ENOENT", cause })
            : cause,
      });

  const listDirectory = async (location: SandboxLocation) => {
    const entries = [];
    for await (const entry of paddockApi().files.list(location.agentId, { path: location.path })) {
      entries.push(entry);
    }
    return entries;
  };

  /** The project's files, relative to its root, from `rg --files`; cached until a refresh. */
  const projectFiles = (cwd: string, location: SandboxLocation) =>
    Effect.tryPromise({
      try: () => {
        const cached = fileLists.get(cwd);
        if (cached && Date.now() - cached.at < FILE_LIST_TTL_MS) return cached.files;
        const files = (async () => {
          const release = await acquireExecSlot(location.agentId);
          try {
            const result = await paddockApi().sandbox.exec(location.agentId, {
              command: [...RG_COMMON, "--files", "."],
              cwd: location.path,
              timeoutSeconds: 60,
            });
            // 1: no files. 2 with output: some folder could not be read.
            if (result.exitCode !== 0 && result.stdout === "") {
              if (result.exitCode === 1) return [];
              throw new Error(result.stderr.trim() || `rg exited with ${result.exitCode}`);
            }
            return result.stdout.split("\n").filter(Boolean).map(stripDotSlash);
          } finally {
            release();
          }
        })();
        fileLists.set(cwd, { at: Date.now(), files });
        files.catch(() => fileLists.delete(cwd));
        return files;
      },
      catch: (cause) =>
        new WorkspaceSearchIndex.WorkspaceSearchIndexSearchFailed({
          cwd,
          queryLength: 0,
          pageSize: WORKSPACE_INDEX_MAX_ENTRIES,
          reason: "Listing the sandbox's files failed.",
          cause,
        }),
    });

  const browse: WorkspaceEntries.WorkspaceEntries["Service"]["browse"] = Effect.fn(
    "SandboxWorkspace.browse",
  )(function* (input) {
    const target = browseTarget(input);
    const targetLocation = target === undefined ? undefined : parseSandboxPath(target);
    if (target === undefined || targetLocation === undefined) return yield* inner.browse(input);
    const endsWithSeparator = /[\\/]$/.test(input.partialPath);
    const parentPath = endsWithSeparator
      ? posix.resolve(target)
      : posix.dirname(posix.resolve(target));
    const prefix = endsWithSeparator ? "" : posix.basename(target);
    const parent = parseSandboxPath(parentPath);
    if (parent === undefined) return yield* inner.browse(input);
    return yield* Effect.tryPromise({
      try: () => listDirectory(parent),
      catch: readDirectoryError({ cwd: input.cwd, partialPath: input.partialPath, parentPath }),
    }).pipe(
      Effect.map((listed) => {
        const showHidden = endsWithSeparator || prefix.startsWith(".");
        const lowerPrefix = prefix.toLowerCase();
        const entries = listed.flatMap((entry) => {
          const name = posix.basename(entry.path);
          const isDirectory =
            entry.type === "directory" ||
            (entry.type === "symlink" && entry.targetType === "directory");
          if (
            !isDirectory ||
            !name.toLowerCase().startsWith(lowerPrefix) ||
            (!showHidden && name.startsWith(".")) ||
            name.trimEnd() !== name
          ) {
            return [];
          }
          return [
            { name, fullPath: toSandboxVirtualPath(parent.agentId, posix.join(parent.path, name)) },
          ];
        });
        return {
          parentPath: toSandboxVirtualPath(parent.agentId, parent.path),
          entries: entries.toSorted((left, right) =>
            left.name.localeCompare(right.name, undefined, { numeric: true }),
          ),
        };
      }),
    );
  });

  /** Labels the paths git ignores, relative to the project root. */
  const ignoredPaths = Effect.fnUntraced(function* (
    location: SandboxLocation,
    paths: ReadonlyArray<string>,
  ) {
    const ignored = new Set<string>();
    for (let offset = 0; offset < paths.length; offset += IGNORE_CHECK_CHUNK_SIZE) {
      const chunk = paths.slice(offset, offset + IGNORE_CHECK_CHUNK_SIZE);
      const result = yield* execCollect(
        location.agentId,
        {
          command: ["git", "-c", "core.fsmonitor=false", "check-ignore", "-z", "--stdin"],
          cwd: location.path,
          stdin: `${chunk.map((path) => `./${path}`).join("\0")}\0`,
          timeoutSeconds: 10,
        },
        { module: MODULE, method: "list" },
      ).pipe(Effect.option);
      if (Option.isNone(result) || (result.value.exitCode !== 0 && result.value.exitCode !== 1)) {
        break;
      }
      for (const path of result.value.stdout.split("\0")) {
        if (path) ignored.add(stripDotSlash(path));
      }
    }
    return ignored;
  });

  const list: WorkspaceEntries.WorkspaceEntries["Service"]["list"] = (input) => {
    const root = projectLocation(input.cwd);
    if (root === undefined) return inner.list(input);
    return Effect.gen(function* () {
      const normalizedCwd = yield* workspacePaths.normalizeWorkspaceRoot(input.cwd);
      const normalizedRoot = parseSandboxPath(normalizedCwd) ?? root;
      if (input.directoryPath === undefined) {
        const files = yield* projectFiles(normalizedCwd, normalizedRoot);
        const entries = entriesFromFiles(files);
        return {
          entries: entries.slice(0, WORKSPACE_INDEX_MAX_ENTRIES),
          truncated: entries.length > WORKSPACE_INDEX_MAX_ENTRIES,
        };
      }
      const directoryPath = input.directoryPath;
      const absolutePath = posix.resolve(normalizedRoot.path, directoryPath);
      const toError = readDirectoryError({
        cwd: normalizedCwd,
        partialPath: directoryPath,
        parentPath: toSandboxVirtualPath(normalizedRoot.agentId, absolutePath),
      });
      const relativePath = posix.relative(normalizedRoot.path, absolutePath);
      if (
        relativePath.startsWith("..") ||
        posix.isAbsolute(relativePath) ||
        relativePath.split("/").some(isGitMetadataName)
      ) {
        return yield* toError(new Error("Directory must be inside the project and not .git."));
      }
      const listed = yield* Effect.tryPromise({
        try: () => listDirectory({ agentId: normalizedRoot.agentId, path: absolutePath }),
        catch: toError,
      });
      const entries: Array<ProjectEntry> = listed.flatMap((entry): Array<ProjectEntry> => {
        const name = posix.basename(entry.path);
        if (name === ".git") return [];
        const kind =
          entry.type === "file" || (entry.type === "symlink" && entry.targetType === "file")
            ? "file"
            : entry.type === "directory" ||
                (entry.type === "symlink" && entry.targetType === "directory")
              ? "directory"
              : undefined;
        if (kind === undefined) return [];
        return [{ path: relativePath ? `${relativePath}/${name}` : name, kind }];
      });
      const ignored = yield* ignoredPaths(
        normalizedRoot,
        entries.map((entry) => entry.path),
      );
      return {
        entries: entries.map((entry) =>
          ignored.has(entry.path) ? { ...entry, ignored: true } : entry,
        ),
        truncated: false,
      };
    });
  };

  const search: WorkspaceEntries.WorkspaceEntries["Service"]["search"] = (input) => {
    const root = projectLocation(input.cwd);
    if (root === undefined) return inner.search(input);
    return Effect.gen(function* () {
      const normalizedCwd = yield* workspacePaths.normalizeWorkspaceRoot(input.cwd);
      const files = yield* projectFiles(normalizedCwd, parseSandboxPath(normalizedCwd) ?? root);
      const query = normalizeSearchQuery(input.query, {
        trimLeadingPattern: PATH_QUERY_PREFIX_PATTERN,
      });
      const candidates = entriesFromFiles(files).filter((entry) =>
        input.imageOnly
          ? entry.kind === "file" && isProjectFaviconPath(entry.path)
          : input.kind === undefined || entry.kind === input.kind,
      );
      return rankEntries(candidates, query, input.limit);
    });
  };

  const runContentSearch = (
    location: SandboxLocation,
    input: Omit<ProjectSearchContentsInput, "cwd">,
    regex: boolean,
  ) =>
    Effect.tryPromise({
      try: async (signal) => {
        const release = await acquireExecSlot(location.agentId);
        const stream = paddockApi().sandbox.execStream(
          location.agentId,
          {
            command: [
              ...RG_COMMON,
              "--json",
              "-m",
              String(CONTENT_SEARCH_MAX_MATCHES_PER_FILE),
              input.caseSensitive ? "-s" : "-i",
              ...(input.wholeWord ? ["-w"] : []),
              ...(regex ? [] : ["-F"]),
              "-e",
              input.query,
              ".",
            ],
            cwd: location.path,
            timeoutSeconds: 30,
          },
          { signal },
        );
        const matches: Array<ProjectContentMatch> = [];
        let pending = "";
        let stderr = "";
        let exitCode: number | null | undefined;
        let truncated = false;
        try {
          read: for await (const frame of stream) {
            if (frame.type === "stderr") {
              stderr += frame.data;
            } else if (frame.type === "exit") {
              exitCode = frame.exitCode;
            } else {
              pending += frame.data;
              const lines = pending.split("\n");
              pending = lines.pop() ?? "";
              for (const line of lines) {
                const match = contentMatchFromRg(line);
                if (match === undefined) continue;
                matches.push(match);
                if (matches.length > input.limit) {
                  truncated = true;
                  break read;
                }
              }
            }
          }
        } finally {
          stream.close();
          release();
        }
        return { matches: matches.slice(0, input.limit), truncated, stderr, exitCode };
      },
      catch: (cause) =>
        new WorkspaceSearchIndex.WorkspaceSearchIndexSearchFailed({
          cwd: toSandboxVirtualPath(location.agentId, location.path),
          queryLength: input.query.length,
          pageSize: input.limit,
          reason: "rg in the sandbox failed.",
          cause,
        }),
    });

  const searchContents: WorkspaceEntries.WorkspaceEntries["Service"]["searchContents"] = (
    input,
  ) => {
    const root = projectLocation(input.cwd);
    if (root === undefined) return inner.searchContents(input);
    return Effect.gen(function* () {
      const normalizedCwd = yield* workspacePaths.normalizeWorkspaceRoot(input.cwd);
      const location = parseSandboxPath(normalizedCwd) ?? root;
      let result = yield* runContentSearch(location, input, input.useRegex);
      let regexFallbackError: string | undefined;
      // An invalid pattern is searched as text, and the reason is reported, as T3 does.
      if (input.useRegex && result.exitCode === 2 && result.matches.length === 0) {
        regexFallbackError =
          result.stderr
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
            .at(-1) ?? "Invalid regex";
        result = yield* runContentSearch(location, input, false);
      }
      if (
        !result.truncated &&
        result.exitCode !== 0 &&
        result.exitCode !== 1 &&
        result.matches.length === 0
      ) {
        return yield* new WorkspaceSearchIndex.WorkspaceSearchIndexSearchFailed({
          cwd: normalizedCwd,
          queryLength: input.query.length,
          pageSize: input.limit,
          reason: result.stderr.trim().split("\n")[0] || "rg in the sandbox failed.",
        });
      }
      return {
        matches: result.matches,
        truncated: result.truncated,
        ...(regexFallbackError === undefined ? {} : { regexFallbackError }),
      } satisfies ProjectSearchContentsResult;
    });
  };

  const listIgnoredFiles: WorkspaceEntries.WorkspaceEntries["Service"]["listIgnoredFiles"] = (
    input,
  ) => {
    const root = projectLocation(input.cwd);
    if (root === undefined) return inner.listIgnoredFiles(input);
    return Effect.gen(function* () {
      const normalizedCwd = yield* workspacePaths.normalizeWorkspaceRoot(input.cwd);
      const location = parseSandboxPath(normalizedCwd) ?? root;
      const none = { files: [], truncated: false };
      const listed = yield* execCollect(
        location.agentId,
        {
          command: [
            "git",
            "-c",
            "core.fsmonitor=false",
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "--no-empty-directory",
            "-z",
          ],
          cwd: location.path,
          timeoutSeconds: 10,
        },
        { module: MODULE, method: "listIgnoredFiles" },
      ).pipe(Effect.option);
      if (Option.isNone(listed) || listed.value.exitCode !== 0) return none;
      const query = input.query?.toLowerCase() ?? "";
      const candidates = listed.value.stdout
        .split("\0")
        .filter((entry) => entry && !entry.endsWith("/") && entry.toLowerCase().includes(query))
        .toSorted();
      const truncated = candidates.length > IGNORED_FILES_LIMIT || listed.value.truncated;
      const paths = candidates.slice(0, IGNORED_FILES_LIMIT);
      if (paths.length === 0) return { files: [], truncated };
      // lstat: a link is not a file to copy.
      const stats = yield* execCollect(
        location.agentId,
        {
          command: [
            "sh",
            "-c",
            'for p; do stat --printf="%F|%s" -- "$p" 2>/dev/null || printf -- "-"; printf "\\n"; done',
            "stat",
            ...paths,
          ],
          cwd: location.path,
        },
        { module: MODULE, method: "listIgnoredFiles" },
      ).pipe(Effect.option);
      if (Option.isNone(stats)) return none;
      const lines = stats.value.stdout.split("\n");
      return {
        files: paths.flatMap((path, index) => {
          const [type, size] = (lines[index] ?? "").split("|");
          return type === "regular file" || type === "regular empty file"
            ? [{ path, byteLength: Number(size ?? 0) }]
            : [];
        }),
        truncated,
      };
    });
  };

  const refresh: WorkspaceEntries.WorkspaceEntries["Service"]["refresh"] = (cwd, mode) => {
    if (projectLocation(cwd) === undefined) return inner.refresh(cwd, mode);
    return Effect.sync(() => {
      for (const key of fileLists.keys()) {
        if (key === cwd || isWithin(key, cwd) || isWithin(cwd, key)) fileLists.delete(key);
      }
    });
  };

  return WorkspaceEntries.WorkspaceEntries.of({
    browse,
    list,
    listIgnoredFiles,
    refresh,
    search,
    searchContents,
  });
});

/** Wraps the provided `WorkspaceEntries`: sandbox projects are served from their sandbox. */
export const layerEntries = Layer.effect(WorkspaceEntries.WorkspaceEntries, makeEntries);

// == WorkspaceFileSystem

const makeFileSystem = Effect.gen(function* () {
  const inner = (yield* routerManaged)
    ? localFileSystemRefused
    : yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;

  const getMetadata: WorkspaceFileSystem.WorkspaceFileSystem["Service"]["getMetadata"] = Effect.fn(
    "SandboxWorkspace.getMetadata",
  )(function* (input) {
    const remote = input.paths.filter((path) => parseSandboxPath(path) !== undefined);
    if (remote.length === 0) return yield* inner.getMetadata(input);
    const local = input.paths.filter((path) => parseSandboxPath(path) === undefined);
    const byPath = new Map<string, FilesystemEntryMetadata | null>();
    if (local.length > 0) {
      const result = yield* inner.getMetadata({ paths: local });
      local.forEach((path, index) => byPath.set(path, result.entries[index] ?? null));
    }
    const byAgent = new Map<string, Array<string>>();
    for (const path of new Set(remote)) {
      const location = parseSandboxPath(path);
      if (!location) continue;
      byAgent.set(location.agentId, [...(byAgent.get(location.agentId) ?? []), path]);
    }
    yield* Effect.forEach(
      [...byAgent],
      ([agentId, paths]) =>
        execCollect(
          agentId,
          {
            command: [
              "sh",
              "-c",
              'for p; do stat -L --printf="%f|%s" -- "$p" 2>/dev/null || printf -- "-"; printf "\\n"; done',
              "stat",
              ...paths.map((path) => parseSandboxPath(path)?.path ?? path),
            ],
          },
          { module: "WorkspaceFileSystem", method: "getMetadata" },
        ).pipe(
          Effect.map((result) => {
            const lines = result.stdout.split("\n");
            paths.forEach((path, index) => {
              const [mode, size] = (lines[index] ?? "-").split("|");
              if (mode === undefined || mode === "-" || mode === "") {
                byPath.set(path, null);
                return;
              }
              const type = Number.parseInt(mode, 16) & 0o170000;
              byPath.set(
                path,
                type === 0o040000
                  ? { kind: "directory" }
                  : type === 0o100000
                    ? { kind: "file", byteLength: Number(size ?? 0) }
                    : { kind: "other" },
              );
            });
          }),
          Effect.ignore,
        ),
      { concurrency: 4, discard: true },
    );
    return { entries: input.paths.map((path) => byPath.get(path) ?? null) };
  });

  const operationError =
    (
      input: { readonly cwd: string; readonly relativePath: string },
      path: string,
      operation: WorkspaceFileSystem.WorkspaceFileSystemOperationError["operation"],
    ) =>
    (cause: unknown) =>
      new WorkspaceFileSystem.WorkspaceFileSystemOperationError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedPath: path,
        operationPath: path,
        operation,
        cause:
          statusOf(cause) === 404
            ? Object.assign(new Error("ENOENT"), { code: "ENOENT", cause })
            : cause,
      });

  /** Where a read goes: a file in a sandbox, or undefined for T3's own read. */
  const readTarget = (input: { readonly cwd: string; readonly relativePath: string }) => {
    const root = parseSandboxPath(input.cwd);
    const requested = input.relativePath;
    if (requested.startsWith("/sandboxes/")) {
      const location = parseSandboxPath(requested);
      if (!location) return undefined;
      return {
        location,
        relativePath: requested,
        outsideRoot: !(
          root &&
          root.agentId === location.agentId &&
          isWithin(root.path, location.path)
        ),
      };
    }
    if (root && posix.isAbsolute(requested)) {
      // An agent's message names files by their sandbox path.
      const path = posix.resolve(requested);
      return {
        location: { agentId: root.agentId, path },
        relativePath: requested,
        outsideRoot: !isWithin(root.path, path),
      };
    }
    return undefined;
  };

  type ReadOutcome =
    | { readonly _tag: "read"; readonly data: Uint8Array; readonly size: number }
    | { readonly _tag: "missing" }
    | { readonly _tag: "not-file" };

  const readSandboxFile = (location: SandboxLocation): Promise<ReadOutcome> =>
    paddockApi()
      .files.read(location.agentId, location.path, {
        range: { start: 0, end: PROJECT_READ_FILE_MAX_BYTES - 1 },
      })
      .then(
        (content): ReadOutcome => ({ _tag: "read", data: content.data, size: content.size }),
        (cause: unknown): ReadOutcome => {
          // An empty file has no range to serve.
          if (statusOf(cause) === 416) return { _tag: "read", data: new Uint8Array(), size: 0 };
          if (statusOf(cause) === 404) return { _tag: "missing" };
          if ((cause as { details?: { reason?: unknown } }).details?.reason === "file_type") {
            return { _tag: "not-file" };
          }
          throw cause;
        },
      );

  const readFile: WorkspaceFileSystem.WorkspaceFileSystem["Service"]["readFile"] = Effect.fn(
    "SandboxWorkspace.readFile",
  )(function* (input) {
    const root = parseSandboxPath(input.cwd);
    const requested = input.relativePath;
    let target = readTarget(input);
    if (target === undefined) {
      if (!root || requested.startsWith("~/") || requested.startsWith("~\\")) {
        return yield* inner.readFile(input);
      }
      const within = yield* workspacePaths.resolveRelativePathWithinRoot({
        workspaceRoot: input.cwd,
        relativePath: requested,
      });
      const location = parseSandboxPath(within.absolutePath);
      if (!location) {
        return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
          workspaceRoot: input.cwd,
          relativePath: requested,
        });
      }
      target = { location, relativePath: within.relativePath, outsideRoot: false };
    }
    const { location, relativePath, outsideRoot } = target;
    const virtualPath = toSandboxVirtualPath(location.agentId, location.path);
    const outcome = yield* Effect.tryPromise({
      try: () => readSandboxFile(location),
      catch: operationError(input, virtualPath, "open"),
    });
    if (outcome._tag === "missing") {
      if (input.allowMissing === true) {
        return { relativePath, contents: "", byteLength: 0, truncated: false, exists: false };
      }
      return yield* operationError(input, virtualPath, "open")({ status: 404 });
    }
    if (outcome._tag === "not-file") {
      return yield* new WorkspaceFileSystem.WorkspacePathNotFileError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedPath: virtualPath,
      });
    }
    const binary = () =>
      new WorkspaceFileSystem.WorkspaceBinaryFileError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedPath: virtualPath,
      });
    if (outcome.data.includes(0)) return yield* binary();
    const truncated = outcome.size > PROJECT_READ_FILE_MAX_BYTES;
    // Fatal decoding rejects invalid UTF-8, since U+FFFD contents would corrupt the file on save.
    const contents = yield* Effect.try({
      try: () =>
        new TextDecoder("utf-8", { fatal: true }).decode(outcome.data, { stream: truncated }),
      catch: binary,
    });
    return {
      relativePath,
      contents,
      byteLength: outcome.size,
      truncated,
      ...(outsideRoot ? { readOnly: true } : {}),
    };
  });

  const writeFile: WorkspaceFileSystem.WorkspaceFileSystem["Service"]["writeFile"] = Effect.fn(
    "SandboxWorkspace.writeFile",
  )(function* (input) {
    if (parseSandboxPath(input.cwd) === undefined) return yield* inner.writeFile(input);
    {
      yield* knownWorkspaces.assertContains(input.cwd);
      const target = yield* workspacePaths.resolveRelativePathWithinRoot({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
      });
      const location = parseSandboxPath(target.absolutePath);
      if (!location || target.relativePath.split("/").some(isGitMetadataName)) {
        return yield* new WorkspaceFileSystem.WorkspaceFilePathEscapeError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedWorkspaceRoot: input.cwd,
          resolvedPath: target.absolutePath,
        });
      }
      // readFile decodes the BOM away, so an editor save would otherwise drop it from the file.
      const head = yield* Effect.promise(() =>
        paddockApi()
          .files.read(location.agentId, location.path, { range: { start: 0, end: 2 } })
          .then(
            (content) => ({ exists: true, data: content.data }),
            // 416: an empty file. Anything else, a missing file included, keeps no BOM.
            (cause: unknown) => ({ exists: statusOf(cause) === 416, data: new Uint8Array() }),
          ),
      );
      const keepsBom =
        !input.contents.startsWith(UTF8_BOM) &&
        head.data.length === 3 &&
        head.data[0] === 0xef &&
        head.data[1] === 0xbb &&
        head.data[2] === 0xbf;
      yield* Effect.tryPromise({
        try: () =>
          paddockApi().files.write(
            location.agentId,
            location.path,
            keepsBom ? UTF8_BOM + input.contents : input.contents,
          ),
        catch: operationError(input, target.absolutePath, "write-file"),
      });
      if (!head.exists) yield* workspaceEntries.refresh(input.cwd);
      return { relativePath: target.relativePath };
    }
  });

  return WorkspaceFileSystem.WorkspaceFileSystem.of({ getMetadata, readFile, writeFile });
});

/** Wraps the provided `WorkspaceFileSystem`: sandbox projects are served from their sandbox. */
export const layerFileSystem = Layer.effect(
  WorkspaceFileSystem.WorkspaceFileSystem,
  makeFileSystem,
);
