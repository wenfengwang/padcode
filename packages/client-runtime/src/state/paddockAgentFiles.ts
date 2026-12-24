// @effect-diagnostics globalTimers:off - The file watch throttle runs in an atom, outside an Effect runtime.
import { scopedResult, type AgentScopeAtom } from "../agents/directory.ts";
import {
  type ExecRequest,
  type ExecResult,
  type FileEntry,
  type FileWatch,
  type FileWatchEvent,
  type PaddockClient,
  PaddockError,
} from "@paddockai/client";
import {
  type EnvironmentId,
  type FilesystemBrowseInput,
  type FilesystemEntryMetadata,
  type FilesystemBrowseResult,
  ProjectListEntriesError,
  type ProjectListEntriesInput,
  type ProjectListEntriesResult,
  ProjectReadFileError,
  type ProjectReadFileInput,
  type ProjectReadFileResult,
  ProjectSearchContentsError,
  type ProjectSearchContentsInput,
  type ProjectSearchContentsResult,
  type ProjectSearchEntriesInput,
  type ProjectSearchEntriesResult,
  ProjectWriteFileError,
  type ProjectWriteFileInput,
  type ProjectWriteFileResult,
  type WorkspaceListFoldersInput,
  type WorkspaceListFoldersResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { isAbsolutePath, isNetworkPath } from "@t3tools/shared/path";
import { needsWorkspaceBasenameLookup } from "../workspaceBasenameLookup.ts";

import {
  AGENT_FILE_LIST_COMMAND,
  AGENT_WORKSPACE_PATH,
  AGENT_FILE_READ_MAX_BYTES,
  agentAbsolutePath,
  agentContentSearchCommand,
  agentContentSearchResult,
  agentEntryMetadata,
  agentFolderPath,
  expandAgentHome,
  agentParentPath,
  agentFileListPaths,
  agentProjectEntries,
  agentSandboxPath,
  checkFileContent,
  execFailureMessage,
  isBinaryContent,
  isRgPatternError,
  searchAgentFilePaths,
} from "../agentFiles.ts";
import { backgroundRead, inAwakeSandbox, type PaddockSandboxActivity } from "./paddockSandbox.ts";
import type { OptimisticProjectFile } from "./projectCommands.ts";
import {
  type AtomCommand,
  createAtomCommandScheduler,
  executeAtomQuery,
  revalidateOnMount,
} from "./runtime.ts";

function safeLinkPath(path: string): boolean {
  return (
    path.length > 0 &&
    !isAbsolutePath(path) &&
    !isNetworkPath(path) &&
    !/^(?:~|\.\.?)(?:\/|$)/.test(path) &&
    !path.endsWith("/") &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    !path.split("/").includes("..")
  );
}

export interface AgentFilesTarget<I> {
  readonly environmentId: EnvironmentId;
  readonly input: I;
}

const EXEC_TIMEOUT_SECONDS = 30;
const LIST_MAX_ENTRIES = 5000;
const WATCH_THROTTLE_MS = 250;
const REPOSITORY_SCAN_DEPTH = 3;
const REPOSITORY_SCAN_MAX = 200;
const REPOSITORY_SCAN_SCRIPT = `find . -mindepth 2 -maxdepth ${REPOSITORY_SCAN_DEPTH + 1} -name node_modules -prune -o -name .git -print 2>/dev/null | head -n ${REPOSITORY_SCAN_MAX}`;
const WATCH_RETRY_MS = 5000;
const READ_IDLE_TTL_MS = 5 * 60_000;
const CONFIG_STALE_MS = 60_000;
const METADATA_STALE_MS = 60_000;
const METADATA_LOOKUP_MAX_ENTRIES = 20_000;

interface FolderMetadata {
  readonly entries: ReadonlyMap<string, FilesystemEntryMetadata>;
  readonly truncated: boolean;
}
const ROOT_METADATA = Atom.make(
  AsyncResult.success<FilesystemEntryMetadata | null, ProjectListEntriesError>({
    kind: "directory",
  }),
).pipe(Atom.withLabel("agent-files:metadata:root"));

const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

const targetKey = (target: AgentFilesTarget<unknown>) =>
  JSON.stringify({ environmentId: target.environmentId, input: target.input });

function scopedFileRead<A, E>(
  access: AgentScopeAtom | undefined,
  environmentId: EnvironmentId,
  read: (get: Atom.AtomContext) => Effect.Effect<A, E>,
) {
  if (access === undefined) return Atom.make(read);
  return scopedResult(
    (get) => get(access(environmentId))?.signal,
    (refresh) =>
      Atom.make((get) => {
        get(refresh);
        return read(get);
      }),
  );
}

function queryFamily<I, A, E>(options: {
  readonly sandbox: PaddockSandboxActivity;
  readonly access: AgentScopeAtom | undefined;
  readonly label: string;
  readonly staleTimeMs: number;
  readonly idleTtlMs: number;
  readonly run: (target: AgentFilesTarget<I>, signal: AbortSignal) => Promise<A>;
  readonly error: (target: AgentFilesTarget<I>, cause: unknown) => E;
}) {
  const family = Atom.family((key: string) => {
    const target = JSON.parse(key) as AgentFilesTarget<I>;
    return scopedFileRead(options.access, target.environmentId, (get) =>
      backgroundRead(
        options.sandbox,
        get,
        target.environmentId,
        `${options.label}:${key}`,
        Effect.tryPromise({
          try: (signal) => options.run(target, signal),
          catch: (cause) => options.error(target, cause),
        }),
      ),
    ).pipe(Atom.setIdleTTL(options.idleTtlMs), Atom.withLabel(`${options.label}:${key}`));
  });
  const members = Atom.family((key: string) =>
    family(key).pipe(revalidateOnMount(options.staleTimeMs)),
  );
  return (target: AgentFilesTarget<I>) => members(targetKey(target));
}

const isProjectReadFileError = Schema.is(ProjectReadFileError);

function readFileError(input: ProjectReadFileInput, cause: unknown): ProjectReadFileError {
  if (isProjectReadFileError(cause)) return cause;
  return new ProjectReadFileError({
    cwd: input.cwd,
    relativePath: input.relativePath,
    failure:
      PaddockError.is(cause) && cause.status === 409 && cause.reason === "file_type"
        ? "path_not_file"
        : "operation_failed",
    cause,
  });
}

/**
 * An agent's sandbox files on Paddock (`agt.files.*`) in the shapes of the T3 project file
 * queries; path and content search run `rg` in the sandbox. Paths are relative to `cwd`, the
 * session's working folder.
 */
/** The Git repositories inside `folder`, from the `.git` paths the scan printed relative to it. */
export function agentRepositoryFolders(
  folder: string,
  stdout: string,
): WorkspaceListFoldersResult["folders"] {
  const root = agentFolderPath(folder);
  const relatives = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("./") && line.endsWith("/.git"))
    .map((line) => line.slice(2, -"/.git".length));
  return [...relatives]
    .sort((left, right) => left.localeCompare(right))
    .map((relative) => ({
      name: relative,
      path: root === "/" ? `/${relative}` : `${root}/${relative}`,
      state: "git" as const,
      discovered: true,
    }));
}

export function createPaddockAgentFileAtoms(
  client: () => PaddockClient,
  /** Runs `rg` in the agent's sandbox (the Padcode API exec route). */
  exec: (
    environmentId: EnvironmentId,
    request: ExecRequest,
    signal: AbortSignal,
  ) => Promise<ExecResult>,
  sandbox: PaddockSandboxActivity,
  access?: AgentScopeAtom,
) {
  const agent = (environmentId: EnvironmentId) => client().agent(environmentId);

  const runRg = (environmentId: EnvironmentId, request: ExecRequest, signal: AbortSignal) =>
    exec(environmentId, { timeoutSeconds: EXEC_TIMEOUT_SECONDS, ...request }, signal);

  const optimisticFileFamily = Atom.family((key: string) => {
    const [id] = JSON.parse(key) as [EnvironmentId, string, string];
    return Atom.writable<OptimisticProjectFile | null, OptimisticProjectFile | null>(
      (get) => {
        if (access) get(access(id));
        return null;
      },
      (ctx, value) => ctx.setSelf(value),
    ).pipe(Atom.withLabel(`agent-files:optimistic-file:${key}`));
  });

  const optimisticAgentFile = (target: {
    readonly environmentId: EnvironmentId;
    readonly cwd: string;
    readonly relativePath: string;
  }) =>
    optimisticFileFamily(JSON.stringify([target.environmentId, target.cwd, target.relativePath]));

  const listAgentEntries = queryFamily<
    ProjectListEntriesInput,
    ProjectListEntriesResult,
    ProjectListEntriesError
  >({
    sandbox,
    access,
    label: "agent-files:list",
    staleTimeMs: 30_000,
    idleTtlMs: 5 * 60_000,
    run: async ({ environmentId, input }, signal) => {
      const page = agent(environmentId).files.list(
        { path: agentSandboxPath(input.cwd, input.directoryPath ?? ""), limit: 200 },
        { signal },
      );
      const entries: FileEntry[] = [];
      let truncated = false;
      for await (const entry of page) {
        if (entries.length === LIST_MAX_ENTRIES) {
          truncated = true;
          break;
        }
        entries.push(entry);
      }
      return { entries: agentProjectEntries(input.cwd, entries), truncated };
    },
    error: ({ input }, cause) =>
      new ProjectListEntriesError({
        cwd: input.cwd,
        failure: "directory_list_failed",
        detail: errorMessage(cause),
        cause,
      }),
  });

  const browseAgentFolders = queryFamily<FilesystemBrowseInput, FilesystemBrowseResult, Error>({
    sandbox,
    access,
    label: "agent-files:browse-folders",
    staleTimeMs: 0,
    idleTtlMs: 30_000,
    run: async ({ environmentId, input }, signal) => {
      const typed = expandAgentHome(input.partialPath);
      const partial = typed.startsWith("/")
        ? typed
        : `${input.cwd ?? AGENT_WORKSPACE_PATH}/${typed}`;
      const parentPath = agentFolderPath(partial.slice(0, partial.lastIndexOf("/") + 1));
      const entries: FilesystemBrowseResult["entries"][number][] = [];
      for await (const entry of agent(environmentId).files.list(
        { path: parentPath, limit: 200 },
        { signal },
      )) {
        const isFolder = agentEntryMetadata(entry).kind === "directory";
        const name = entry.path.split("/").at(-1) ?? "";
        if (isFolder && name !== "") entries.push({ name, fullPath: agentFolderPath(entry.path) });
        if (entries.length === LIST_MAX_ENTRIES) break;
      }
      return {
        parentPath: parentPath === "/" ? "/" : `${parentPath}/`,
        entries: entries.sort((left, right) => left.name.localeCompare(right.name)),
      };
    },
    error: (_target, cause) => (cause instanceof Error ? cause : new Error(errorMessage(cause))),
  });

  async function* folderEntries(
    environmentId: EnvironmentId,
    folder: string,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<FileEntry> {
    try {
      yield* agent(environmentId).files.list(
        { path: folder, limit: 200 },
        signal ? { signal } : undefined,
      );
    } catch (cause) {
      if (
        PaddockError.is(cause) &&
        (cause.status === 404 || (cause.status === 409 && cause.reason === "file_type"))
      )
        return;
      throw cause;
    }
  }

  async function readFolderMetadata(
    environmentId: EnvironmentId,
    folder: string,
    signal: AbortSignal | undefined,
  ): Promise<FolderMetadata> {
    const entries = new Map<string, FilesystemEntryMetadata>();
    for await (const entry of folderEntries(environmentId, folder, signal)) {
      if (entries.size === LIST_MAX_ENTRIES) return { entries, truncated: true };
      entries.set(agentFolderPath(entry.path), agentEntryMetadata(entry));
    }
    return { entries, truncated: false };
  }

  async function readAgentFileMetadata(
    environmentId: EnvironmentId,
    path: string,
    signal?: AbortSignal,
  ): Promise<FilesystemEntryMetadata | null> {
    const target = agentAbsolutePath(path);
    if (target === "/") return { kind: "directory" };
    try {
      let read = 0;
      for await (const entry of folderEntries(environmentId, agentParentPath(target), signal)) {
        if (agentFolderPath(entry.path) === target) return agentEntryMetadata(entry);
        read += 1;
        if (read === METADATA_LOOKUP_MAX_ENTRIES)
          throw new ProjectListEntriesError({
            cwd: agentParentPath(target),
            failure: "directory_list_failed",
          });
      }
      return null;
    } catch (cause) {
      sandbox.reportFailure(environmentId, cause);
      throw cause;
    }
  }

  const folderMetadata = queryFamily<
    { readonly folder: string },
    FolderMetadata,
    ProjectListEntriesError
  >({
    sandbox,
    access,
    label: "agent-files:folder-metadata",
    staleTimeMs: METADATA_STALE_MS,
    idleTtlMs: 60_000,
    run: ({ environmentId, input }, signal) =>
      readFolderMetadata(environmentId, input.folder, signal),
    error: ({ input }, cause) =>
      new ProjectListEntriesError({
        cwd: input.folder,
        failure: "directory_list_failed",
        detail: errorMessage(cause),
        cause,
      }),
  });

  const metadataFamily = Atom.family((key: string) => {
    const [environmentId, path] = JSON.parse(key) as [EnvironmentId, string];
    if (path === "/") return ROOT_METADATA;
    const folder = folderMetadata({ environmentId, input: { folder: agentParentPath(path) } });
    return Atom.readable(
      (get): AsyncResult.AsyncResult<FilesystemEntryMetadata | null, ProjectListEntriesError> =>
        AsyncResult.flatMap(get(folder), ({ entries, truncated }, listed) => {
          const entry = entries.get(path);
          if (entry !== undefined || !truncated)
            return AsyncResult.success(entry ?? null, {
              waiting: listed.waiting,
              timestamp: listed.timestamp,
            });
          return AsyncResult.fail(
            new ProjectListEntriesError({
              cwd: agentParentPath(path),
              failure: "directory_list_failed",
            }),
            { waiting: listed.waiting },
          );
        }),
      (refresh) => refresh(folder),
    ).pipe(Atom.withLabel(`agent-files:metadata:${key}`));
  });

  const agentFileMetadata = (target: AgentFilesTarget<{ readonly path: string }>) =>
    metadataFamily(JSON.stringify([target.environmentId, agentAbsolutePath(target.input.path)]));

  const listAgentRepositories = queryFamily<
    WorkspaceListFoldersInput,
    WorkspaceListFoldersResult,
    Error
  >({
    sandbox,
    access,
    label: "agent-files:repositories",
    staleTimeMs: 0,
    idleTtlMs: 30_000,
    run: async ({ environmentId, input }, signal) => {
      const result = await exec(
        environmentId,
        {
          command: ["sh", "-c", REPOSITORY_SCAN_SCRIPT],
          cwd: input.projectId,
          timeoutSeconds: EXEC_TIMEOUT_SECONDS,
        },
        signal,
      );
      if (result.exitCode !== 0)
        throw new Error(result.stderr.trim() || `find exited with ${result.exitCode ?? "no code"}`);
      return { folders: agentRepositoryFolders(input.projectId, result.stdout) };
    },
    error: (_target, cause) => (cause instanceof Error ? cause : new Error(errorMessage(cause))),
  });

  async function readAgentFile(
    environmentId: EnvironmentId,
    input: ProjectReadFileInput,
    signal: AbortSignal,
  ): Promise<ProjectReadFileResult> {
    const path = agentSandboxPath(input.cwd, input.relativePath);
    const content = await inAwakeSandbox(sandbox, environmentId, () =>
      agent(environmentId).files.read(
        path,
        { range: { start: 0, end: AGENT_FILE_READ_MAX_BYTES - 1 } },
        { signal },
      ),
    ).catch((cause: unknown) => {
      if (PaddockError.is(cause) && cause.status === 416)
        return { data: new Uint8Array(), size: 0, range: null };
      if (PaddockError.is(cause) && cause.status === 404 && input.allowMissing) return null;
      throw cause;
    });
    if (content === null)
      return {
        relativePath: input.relativePath,
        contents: "",
        byteLength: 0,
        truncated: false,
        exists: false,
      };
    checkFileContent(content);
    if (isBinaryContent(content.data))
      throw new ProjectReadFileError({
        cwd: input.cwd,
        relativePath: input.relativePath,
        failure: "binary_file",
      });
    const truncated = content.size > content.data.byteLength;
    return {
      relativePath: input.relativePath,
      contents: new TextDecoder().decode(content.data, { stream: truncated }),
      byteLength: content.size,
      truncated,
      exists: true,
    };
  }

  const readFileFamily = Atom.family((key: string) => {
    const { environmentId, input } = JSON.parse(key) as AgentFilesTarget<ProjectReadFileInput>;
    const overlay = optimisticAgentFile({ environmentId, ...input });
    const atom: Atom.Atom<AsyncResult.AsyncResult<ProjectReadFileResult, ProjectReadFileError>> =
      scopedFileRead(access, environmentId, (get) =>
        backgroundRead(
          sandbox,
          get,
          environmentId,
          `agent-files:read:${key}`,
          Effect.tryPromise({
            try: (signal) => readAgentFile(environmentId, input, signal),
            catch: (cause) => readFileError(input, cause),
          }),
        ).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              const current = get.registry.get(overlay);
              if (current?.saved && current.confirmingQuery === member)
                get.registry.set(overlay, null);
            }),
          ),
        ),
      ).pipe(Atom.setIdleTTL(READ_IDLE_TTL_MS), Atom.withLabel(`agent-files:read:${key}`));
    const member = atom.pipe(revalidateOnMount(input.allowMissing ? CONFIG_STALE_MS : 0));
    return member;
  });

  const readAgentFileQuery = (target: AgentFilesTarget<ProjectReadFileInput>) =>
    readFileFamily(targetKey(target));

  const fileListFamily = Atom.family((key: string) => {
    const [environmentId, cwd] = JSON.parse(key) as [EnvironmentId, string];
    return scopedFileRead(access, environmentId, (get) =>
      backgroundRead(
        sandbox,
        get,
        environmentId,
        `agent-files:file-list:${key}`,
        Effect.tryPromise({
          try: async (signal) => {
            const result = await runRg(
              environmentId,
              { command: AGENT_FILE_LIST_COMMAND, cwd },
              signal,
            );
            const list = agentFileListPaths(result);
            if (list === null) throw new Error(execFailureMessage(result));
            return list;
          },
          catch: (cause) =>
            new ProjectListEntriesError({
              cwd,
              failure: "search_index_search_failed",
              detail: errorMessage(cause),
              cause,
            }),
        }),
      ),
    ).pipe(
      Atom.setIdleTTL(60_000),
      revalidateOnMount(15_000),
      Atom.withLabel(`agent-files:file-list:${key}`),
    );
  });

  /** null means the lookup was incomplete; only an empty result proves the link missing. */
  async function lookupAgentFileLink(
    registry: AtomRegistry.AtomRegistry,
    input: {
      readonly environmentId: EnvironmentId;
      readonly cwd: string;
      readonly path: string;
      readonly projects: () => ReadonlyArray<{
        readonly environmentId: EnvironmentId;
        readonly workspaceRoot: string;
      }>;
      readonly canRead: () => boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<readonly string[] | null> {
    const { environmentId, cwd, path, signal } = input;
    const relative = path.replace(/^(?:\.\/)+/, "");
    if (!safeLinkPath(relative) || !cwd.startsWith("/") || isNetworkPath(cwd)) return [path];
    const active = () => !signal?.aborted && input.canRead();
    if (!active()) return null;
    try {
      const current = agentFolderPath(cwd);
      const metadata = await readAgentFileMetadata(
        environmentId,
        agentSandboxPath(current, relative),
        signal,
      );
      if (!active()) return null;
      if (metadata !== null) return [relative];

      if (needsWorkspaceBasenameLookup(path)) {
        const files = await executeAtomQuery(
          registry,
          fileListFamily(JSON.stringify([environmentId, cwd])),
          {
            signal,
            reportFailure: false,
            reportDefect: false,
          },
        );
        if (!active() || files._tag !== "Success") return null;
        const folded = path.toLowerCase();
        const matches = files.value.paths.filter(
          (entry) =>
            entry.split("/").at(-1)?.toLowerCase() === folded &&
            safeLinkPath(entry) &&
            entry !== path,
        );
        const exact = matches.filter((entry) => entry.endsWith(`/${path}`));
        const local = [...new Set(exact.length ? exact : matches)];
        if (files.value.truncated && local.length < 2) return null;
        if (local.length) return local;
      }

      const candidates = new Set<string>();
      for (const project of input.projects()) {
        if (
          project.environmentId !== environmentId ||
          !project.workspaceRoot.startsWith("/") ||
          isNetworkPath(project.workspaceRoot)
        )
          continue;
        const root = agentFolderPath(project.workspaceRoot);
        if (root !== current) candidates.add(agentSandboxPath(root, relative));
      }
      const paths = [...candidates];
      const matches: string[] = [];
      for (let i = 0; i < paths.length; i += 4) {
        const batch = paths.slice(i, i + 4);
        const entries = await Promise.all(
          batch.map((target) => readAgentFileMetadata(environmentId, target, signal)),
        );
        if (!active()) return null;
        matches.push(...batch.filter((_, index) => entries[index]?.kind === "file"));
      }
      return matches;
    } catch {
      return null;
    }
  }

  const searchEntriesFamily = Atom.family((key: string) => {
    const { environmentId, input } = JSON.parse(key) as AgentFilesTarget<ProjectSearchEntriesInput>;
    const files = fileListFamily(JSON.stringify([environmentId, input.cwd]));
    return Atom.readable(
      (get): AsyncResult.AsyncResult<ProjectSearchEntriesResult, ProjectListEntriesError> =>
        AsyncResult.map(get(files), (list) =>
          searchAgentFilePaths(list.paths, input, list.truncated),
        ),
      (refresh) => refresh(files),
    ).pipe(Atom.withLabel(`agent-files:search-entries:${key}`));
  });

  const searchAgentEntries = (target: AgentFilesTarget<ProjectSearchEntriesInput>) =>
    searchEntriesFamily(targetKey(target));

  const searchAgentContents = queryFamily<
    ProjectSearchContentsInput,
    ProjectSearchContentsResult,
    ProjectSearchContentsError
  >({
    sandbox,
    access,
    label: "agent-files:search-contents",
    staleTimeMs: 5_000,
    idleTtlMs: 60_000,
    run: async ({ environmentId, input }, signal) => {
      const result = await runRg(
        environmentId,
        { command: agentContentSearchCommand(input), cwd: input.cwd },
        signal,
      );
      const matches = agentContentSearchResult(result, input.limit);
      if (matches !== null) return matches;
      if (input.useRegex && isRgPatternError(result))
        return { matches: [], truncated: false, regexFallbackError: execFailureMessage(result) };
      throw new Error(execFailureMessage(result));
    },
    error: ({ input }, cause) =>
      new ProjectSearchContentsError({
        cwd: input.cwd,
        queryLength: input.query.length,
        limit: input.limit,
        failure: "search_index_search_failed",
        detail: errorMessage(cause),
        cause,
      }),
  });

  const writeScheduler = createAtomCommandScheduler();

  const writeAgentFile: AtomCommand<
    AgentFilesTarget<ProjectWriteFileInput>,
    ProjectWriteFileResult,
    ProjectWriteFileError
  > = {
    label: "agent-files:write",
    run: (registry, { environmentId, input }) => {
      const scope = access && registry.get(access(environmentId));
      return writeScheduler.schedule(
        registry,
        {
          mode: "serial",
          key: (target: AgentFilesTarget<ProjectWriteFileInput>) =>
            JSON.stringify([target.environmentId, target.input.cwd, target.input.relativePath]),
        },
        { environmentId, input },
        Effect.tryPromise({
          try: (signal) => {
            if (scope === null || scope?.signal.aborted)
              throw new Error("This agent is not available.");
            return inAwakeSandbox(sandbox, environmentId, () =>
              agent(environmentId).files.write(
                agentSandboxPath(input.cwd, input.relativePath),
                input.contents,
                { signal },
              ),
            );
          },
          catch: (cause) =>
            new ProjectWriteFileError({
              cwd: input.cwd,
              relativePath: input.relativePath,
              failure: "operation_failed",
              operation: "write-file",
              cause,
            }),
        }).pipe(Effect.map(() => ({ relativePath: input.relativePath }))),
      );
    },
  };

  let filesRevision = 0;

  // Paddock watches directories recursively. Filter both ends of each move before throttling,
  // so a later sibling write cannot hide the event that replaced an open file.
  const directoryWatch = Atom.family((key: string) => {
    const [environmentId, path] = JSON.parse(key) as [EnvironmentId, string];
    return Atom.make((get) => {
      if (access && get(access(environmentId)) === null) return null;
      const listeners = new Set<(event: FileWatchEvent) => void>();
      let watch: FileWatch | undefined;
      let retry: ReturnType<typeof setTimeout> | undefined;
      let stopped = false;
      let synced = false;
      const connect = async () => {
        watch = agent(environmentId).files.watch({ path });
        for await (const event of watch) {
          if (stopped) return;
          if (event.kind === "resync" && !synced) {
            synced = true;
            continue;
          }
          for (const listener of listeners) listener(event);
        }
      };
      const restart = () => {
        if (stopped) return;
        watch?.close();
        watch = undefined;
        synced = true;
        retry = setTimeout(start, WATCH_RETRY_MS);
      };
      const start = () => void connect().then(restart, restart);
      start();
      get.addFinalizer(() => {
        stopped = true;
        clearTimeout(retry);
        watch?.close();
      });
      return listeners;
    }).pipe(Atom.withLabel(`agent-files:watch:${key}`));
  });

  const filesRevisionFamily = Atom.family((key: string) => {
    const [environmentId, directory, target] = JSON.parse(key) as [
      EnvironmentId,
      string,
      string | null,
    ];
    const watch = directoryWatch(JSON.stringify([environmentId, directory]));
    return Atom.make((get): string | null => {
      const listeners = get(watch);
      if (listeners === null) return null;
      let pending: ReturnType<typeof setTimeout> | undefined;
      const matches = (path: string) =>
        target === null
          ? !`/${path}/`.includes("/.git/")
          : path === target || target.startsWith(`${path}/`);
      const onEvent = (event: FileWatchEvent) => {
        if (event.kind === "change" && !matches(event.path) && !(event.to && matches(event.to)))
          return;
        pending ??= setTimeout(() => {
          pending = undefined;
          get.setSelf(`files:${++filesRevision}`);
        }, WATCH_THROTTLE_MS);
      };
      listeners.add(onEvent);
      get.addFinalizer(() => {
        listeners.delete(onEvent);
        clearTimeout(pending);
      });
      // A file can change while no one watches it, before its last cached URL expires.
      return target === null ? null : `files:${++filesRevision}`;
    }).pipe(Atom.withLabel(`agent-files:revision:${key}`));
  });

  const noRevision = Atom.make<string | null>(null);
  /** Watch the whole workspace, or just one path served by its watch or an outside directory. */
  const filesRevisionAtom = (environmentId: EnvironmentId, cwd: string, path?: string) => {
    const root = agentFolderPath(cwd);
    const target = path === undefined ? null : agentFolderPath(agentSandboxPath(root, path));
    const directory =
      target === null || root === "/" || target.startsWith(`${root}/`)
        ? root
        : agentParentPath(target);
    if (directory === "/" && root !== "/") return noRevision;
    return filesRevisionFamily(JSON.stringify([environmentId, directory, target]));
  };

  return {
    optimisticAgentFile,
    listAgentEntries,
    browseAgentFolders,
    listAgentRepositories,
    agentFileMetadata,
    readAgentFileMetadata,
    lookupAgentFileLink,
    readAgentFile,
    readAgentFileQuery,
    searchAgentEntries,
    searchAgentContents,
    writeAgentFile,
    filesRevisionAtom,
  };
}
