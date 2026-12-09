import { useAtomValue } from "@effect/atom-react";
import { type ExecRequest, type FileEntry, PaddockError } from "@paddockai/client";
import {
  AGENT_FILE_LIST_COMMAND,
  AGENT_FILE_READ_MAX_BYTES,
  agentContentSearchCommand,
  agentContentSearchResult,
  agentFileListPaths,
  agentProjectEntries,
  agentSandboxPath,
  execFailureMessage,
  isBinaryContent,
  isRgPatternError,
  searchAgentFilePaths,
} from "@t3tools/client-runtime/agent-files";
import type { OptimisticProjectFile } from "@t3tools/client-runtime/state/projects";
import {
  type AtomCommand,
  createAtomCommandScheduler,
  revalidateOnMount,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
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
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import { execInAgent, isPadcodeApiError } from "../padcodeApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentEnvironmentsAtom } from "./agents";
import { readPaddockClient } from "./paddockClient";

interface AgentFilesTarget<I> {
  readonly environmentId: EnvironmentId;
  readonly input: I;
}

const EXEC_TIMEOUT_SECONDS = 30;
const LIST_MAX_ENTRIES = 5000;
const WATCH_THROTTLE_MS = 250;
const WATCH_RETRY_MS = 5000;

const agent = (environmentId: EnvironmentId) => readPaddockClient().agent(environmentId);

const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

const targetKey = (target: AgentFilesTarget<unknown>) =>
  JSON.stringify({ environmentId: target.environmentId, input: target.input });

function queryFamily<I, A, E>(options: {
  readonly label: string;
  readonly staleTimeMs: number;
  readonly idleTtlMs: number;
  readonly run: (target: AgentFilesTarget<I>, signal: AbortSignal) => Promise<A>;
  readonly error: (target: AgentFilesTarget<I>, cause: unknown) => E;
}) {
  const family = Atom.family((key: string) => {
    const target = JSON.parse(key) as AgentFilesTarget<I>;
    return Atom.make(
      Effect.tryPromise({
        try: (signal) => options.run(target, signal),
        catch: (cause) => options.error(target, cause),
      }),
    ).pipe(Atom.setIdleTTL(options.idleTtlMs), Atom.withLabel(`${options.label}:${key}`));
  });
  const members = Atom.family((key: string) =>
    family(key).pipe(revalidateOnMount(options.staleTimeMs)),
  );
  return (target: AgentFilesTarget<I>) => members(targetKey(target));
}

async function runRg(environmentId: EnvironmentId, request: ExecRequest, signal: AbortSignal) {
  return execInAgent(
    environmentId,
    { timeoutSeconds: EXEC_TIMEOUT_SECONDS, ...request },
    signal,
  ).catch((cause: unknown) => {
    if (isPadcodeApiError(cause) && cause.code === "command_not_found")
      throw new Error(
        m(
          msg("ripgrep is not installed in this agent's sandbox. Upgrade the agent to install it."),
        ),
        { cause },
      );
    throw cause;
  });
}

const optimisticFileFamily = Atom.family((key: string) =>
  Atom.make<OptimisticProjectFile | null>(null).pipe(
    Atom.withLabel(`agent-files:optimistic-file:${key}`),
  ),
);

export function optimisticAgentFile(target: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
}) {
  return optimisticFileFamily(
    JSON.stringify([target.environmentId, target.cwd, target.relativePath]),
  );
}

export const listAgentEntries = queryFamily<
  ProjectListEntriesInput,
  ProjectListEntriesResult,
  ProjectListEntriesError
>({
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

const readFileFamily = Atom.family((key: string) => {
  const { environmentId, input } = JSON.parse(key) as AgentFilesTarget<ProjectReadFileInput>;
  const overlay = optimisticAgentFile({ environmentId, ...input });
  const atom: Atom.Atom<AsyncResult.AsyncResult<ProjectReadFileResult, ProjectReadFileError>> =
    Atom.make((get) =>
      Effect.tryPromise({
        try: (signal) => readAgentFile(environmentId, input, signal),
        catch: (cause) => readFileError(input, cause),
      }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            const current = get.registry.get(overlay);
            if (current?.saved && current.confirmingQuery === member)
              get.registry.set(overlay, null);
          }),
        ),
      ),
    ).pipe(Atom.setIdleTTL(5 * 60_000), Atom.withLabel(`agent-files:read:${key}`));
  const member = atom.pipe(revalidateOnMount(0));
  return member;
});

export const readAgentFileQuery = (target: AgentFilesTarget<ProjectReadFileInput>) =>
  readFileFamily(targetKey(target));

export async function readAgentFile(
  environmentId: EnvironmentId,
  input: ProjectReadFileInput,
  signal: AbortSignal,
): Promise<ProjectReadFileResult> {
  const path = agentSandboxPath(input.cwd, input.relativePath);
  const content = await agent(environmentId)
    .files.read(path, { range: { start: 0, end: AGENT_FILE_READ_MAX_BYTES - 1 } }, { signal })
    .catch((cause: unknown) => {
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

const fileListFamily = Atom.family((key: string) => {
  const [environmentId, cwd] = JSON.parse(key) as [EnvironmentId, string];
  return Atom.make(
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
  ).pipe(
    Atom.setIdleTTL(60_000),
    revalidateOnMount(15_000),
    Atom.withLabel(`agent-files:file-list:${key}`),
  );
});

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

export const searchAgentEntries = (target: AgentFilesTarget<ProjectSearchEntriesInput>) =>
  searchEntriesFamily(targetKey(target));

export const searchAgentContents = queryFamily<
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchContentsError
>({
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

export const writeAgentFile: AtomCommand<
  AgentFilesTarget<ProjectWriteFileInput>,
  ProjectWriteFileResult,
  ProjectWriteFileError
> = {
  label: "agent-files:write",
  run: (registry, { environmentId, input }) =>
    writeScheduler.schedule(
      registry,
      {
        mode: "serial",
        key: (target: AgentFilesTarget<ProjectWriteFileInput>) =>
          JSON.stringify([target.environmentId, target.input.cwd, target.input.relativePath]),
      },
      { environmentId, input },
      Effect.tryPromise({
        try: (signal) =>
          agent(environmentId).files.write(
            agentSandboxPath(input.cwd, input.relativePath),
            input.contents,
            { signal },
          ),
        catch: (cause) =>
          new ProjectWriteFileError({
            cwd: input.cwd,
            relativePath: input.relativePath,
            failure: "operation_failed",
            operation: "write-file",
            cause,
          }),
      }).pipe(Effect.map(() => ({ relativePath: input.relativePath }))),
    ),
};

let filesRevision = 0;

const filesRevisionFamily = Atom.family((key: string) => {
  const [environmentId, cwd] = JSON.parse(key) as [EnvironmentId, string];
  return Atom.make((get): string | null => {
    const watch = agent(environmentId).files.watch({ path: agentSandboxPath(cwd, "") });
    let synced = false;
    let pending: ReturnType<typeof setTimeout> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const bump = () => {
      pending ??= setTimeout(() => {
        pending = undefined;
        get.setSelf(`files:${++filesRevision}`);
      }, WATCH_THROTTLE_MS);
    };
    get.addFinalizer(() => {
      clearTimeout(pending);
      clearTimeout(retry);
      watch.close();
    });
    void (async () => {
      for await (const event of watch) {
        if (event.kind === "resync") {
          if (synced) bump();
          synced = true;
        } else if (!`/${event.path}/`.includes("/.git/")) {
          bump();
        }
      }
    })().catch(() => {
      bump();
      retry = setTimeout(() => get.refreshSelf(), WATCH_RETRY_MS);
    });
    return null;
  }).pipe(Atom.withLabel(`agent-files:revision:${key}`));
});

const NO_REVISION_ATOM = Atom.make<string | null>(null);

export function useAgentFilesRevision(environmentId: EnvironmentId, cwd: string): string | null {
  return useAtomValue(
    cwd === "" ? NO_REVISION_ATOM : filesRevisionFamily(JSON.stringify([environmentId, cwd])),
  );
}

export interface AgentFilesAccess {
  readonly canReadFiles: boolean;
  readonly canWriteFiles: boolean;
  readonly isPending: boolean;
  readonly error: string | null;
}

export const agentFilesAccessAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get): AgentFilesAccess => {
    const agents = get(agentEnvironmentsAtom);
    const denied = (error: string | null, isPending = false): AgentFilesAccess => ({
      canReadFiles: false,
      canWriteFiles: false,
      isPending,
      error,
    });
    if (environmentId === null) return denied(null);
    if (agents._tag === "Initial") return denied(null, true);
    if (agents._tag === "Failure") return denied(m(msg("The agents could not be loaded.")));
    if (!agents.value.some((entry) => entry.environmentId === environmentId))
      return denied(m(msg("This agent is not available.")));
    return { canReadFiles: true, canWriteFiles: true, isPending: false, error: null };
  }),
);

export function useAgentFilesAccess(environmentId: EnvironmentId | null): AgentFilesAccess {
  return useAtomValue(agentFilesAccessAtom(environmentId));
}

export function readAgentFilesAccess(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(agentFilesAccessAtom(environmentId)).canWriteFiles;
}
