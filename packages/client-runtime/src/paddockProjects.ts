// @effect-diagnostics globalTimers:off - Repository identities are read again on a timer, in atoms, outside an Effect runtime.
import type { Session } from "@paddockai/client";
import {
  type EnvironmentId,
  ModelSelection,
  ProjectIconOverride,
  ProjectId,
  ProjectScript,
  type RepositoryIdentity,
  ThreadEnvMode,
} from "@t3tools/contracts";
import type { WorkspaceRecordPatch, WorkspacesPatch } from "@t3tools/padcode-api/contract/settings";
import { repositoryPathFromRemoteUrl } from "@t3tools/source-control-core/server/SourceControlProvider";
import { withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { AGENT_WORKSPACE_PATH, agentFolderPath } from "./agentFiles.ts";
import { type GitExec, type GitRepositoryRemote, readGitRepositoryRemote } from "./paddockGit.ts";
import { paddockSessionFolder } from "./paddockSessions.ts";
import { sourceControlClients } from "./sourceControlClients.ts";
import type { DeleteProjectInput, UpdateProjectInput } from "./operations/commands.ts";
import type { EnvironmentProject } from "./state/models.ts";
import { backgroundRead, type PaddockSandboxActivity } from "./state/paddockSandbox.ts";
import { gitEffect } from "./state/paddockVcs.ts";
import type { AtomCommand } from "./state/runtime.ts";

const REPOSITORY_FOUND_TTL_MS = 15 * 60_000;
const REPOSITORY_MISSING_TTL_MS = 60_000;

function hostedRemote(url: string | null): string | null {
  if (url === null) return null;
  const remote = withoutRemoteUrlCredentials(url);
  return parseGitRemoteRepository(remote) === null ? null : remote;
}

function repositoryPath(remoteUrl: string, canonicalKey: string): string {
  return repositoryPathFromRemoteUrl(remoteUrl) ?? canonicalKey.split("/").slice(1).join("/");
}

export function repositoryIdentityOf(
  repository: GitRepositoryRemote | null,
): RepositoryIdentity | null {
  const remoteUrl = hostedRemote(repository?.remote?.url ?? null);
  if (repository?.remote == null || remoteUrl === null) return null;
  const canonicalKey = sourceControlClients.repositoryKeyFromRemote(remoteUrl);
  const path = repositoryPath(remoteUrl, canonicalKey);
  const segments = path.split("/").filter((segment) => segment.length > 0);
  const owner = segments.length > 1 ? segments[0] : undefined;
  const name = segments.at(-1);
  const provider = sourceControlClients.recognizeRemote(remoteUrl);
  const originUrl = hostedRemote(repository.originUrl);
  const originKey =
    originUrl === null ? null : sourceControlClients.repositoryKeyFromRemote(originUrl);
  return {
    canonicalKey,
    locator: { source: "git-remote", remoteName: repository.remote.name, remoteUrl },
    ...(repository.root ? { rootPath: repository.root } : {}),
    ...(path ? { displayName: path } : {}),
    ...(provider ? { provider: provider.kind } : {}),
    ...(owner ? { owner } : {}),
    ...(name ? { name } : {}),
    ...(originUrl !== null && originKey !== null && originKey !== canonicalKey
      ? {
          origin: {
            canonicalKey: originKey,
            remoteUrl: originUrl,
            displayName: repositoryPath(originUrl, originKey),
          },
        }
      : {}),
  };
}

const AGENT_PROJECTS_METADATA_KEY = "projects";

/** The folders an agent keeps as projects without threads: `metadata.projects`, a JSON array of absolute paths. */
export function agentAddedFolders(metadata: Readonly<Record<string, unknown>>): string[] {
  const value = metadata[AGENT_PROJECTS_METADATA_KEY];
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((path) =>
      typeof path === "string" && path.startsWith("/") ? [agentFolderPath(path)] : [],
    );
  } catch {
    return [];
  }
}

/** What Padcode keeps about one workspace for the user (settings `workspaces`). */
export interface AgentWorkspace {
  readonly title?: string;
  readonly projectIcon?: ProjectIconOverride;
  readonly faviconPath?: string;
  readonly pinnedAt?: string;
  readonly archivedAt?: string;
  readonly scripts?: ReadonlyArray<ProjectScript>;
  readonly defaultModelSelection?: ModelSelection;
  readonly defaultThreadEnvMode?: ThreadEnvMode;
}

export type AgentWorkspaces = Readonly<Record<string, AgentWorkspace>>;

export const agentWorkspaceKey = (environmentId: EnvironmentId, folder: string): string =>
  `${environmentId}:${folder}`;

const decodeString = Schema.decodeUnknownOption(Schema.String);
const decodeIcon = Schema.decodeUnknownOption(ProjectIconOverride);
const decodeScripts = Schema.decodeUnknownOption(Schema.Array(ProjectScript));
const decodeModelSelection = Schema.decodeUnknownOption(ModelSelection);
const decodeEnvMode = Schema.decodeUnknownOption(ThreadEnvMode);

function decodedField<K extends keyof AgentWorkspace>(
  key: K,
  value: Option.Option<AgentWorkspace[K]>,
): Partial<AgentWorkspace> {
  return Option.isSome(value) ? { [key]: value.value } : {};
}

/** The user's stored workspace records as clients read them; a field that does not decode is left out. */
export function decodeAgentWorkspaces(
  raw: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): AgentWorkspaces {
  return Object.fromEntries(
    Object.entries(raw).map(([key, record]) => [
      key,
      {
        ...decodedField("title", decodeString(record.title)),
        ...decodedField("projectIcon", decodeIcon(record.projectIcon)),
        ...decodedField("faviconPath", decodeString(record.faviconPath)),
        ...decodedField("pinnedAt", decodeString(record.pinnedAt)),
        ...decodedField("archivedAt", decodeString(record.archivedAt)),
        ...decodedField("scripts", decodeScripts(record.scripts)),
        ...decodedField(
          "defaultModelSelection",
          decodeModelSelection(record.defaultModelSelection),
        ),
        ...decodedField("defaultThreadEnvMode", decodeEnvMode(record.defaultThreadEnvMode)),
      } satisfies AgentWorkspace,
    ]),
  );
}

export interface AgentProjectOwner {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly createdAt: string;
  readonly folders: ReadonlyArray<string>;
}

export const sameAgentProjectOwners = (
  left: ReadonlyArray<AgentProjectOwner>,
  right: ReadonlyArray<AgentProjectOwner>,
) =>
  left.length === right.length &&
  left.every(
    (owner, index) =>
      owner.environmentId === right[index]!.environmentId &&
      owner.title === right[index]!.title &&
      owner.createdAt === right[index]!.createdAt &&
      owner.folders.join("\n") === right[index]!.folders.join("\n"),
  );

interface AgentFolder {
  readonly path: string;
  readonly createdAt: string;
}

export function agentFolders(
  agent: Pick<AgentProjectOwner, "createdAt" | "folders">,
  sessions: ReadonlyArray<Pick<Session, "cwd" | "metadata" | "createdAt" | "deleted">> | null,
): ReadonlyArray<AgentFolder> {
  const folders = new Map<string, string>([[AGENT_WORKSPACE_PATH, agent.createdAt]]);
  for (const folder of agent.folders) folders.set(agentFolderPath(folder), agent.createdAt);
  for (const session of sessions ?? []) {
    if (session.deleted) continue;
    const path = paddockSessionFolder(session);
    const known = folders.get(path);
    if (known === undefined || (path !== AGENT_WORKSPACE_PATH && session.createdAt < known)) {
      folders.set(path, session.createdAt);
    }
  }
  return Array.from(folders, ([path, createdAt]) => ({ path, createdAt })).sort(
    (left, right) =>
      Number(right.path === AGENT_WORKSPACE_PATH) - Number(left.path === AGENT_WORKSPACE_PATH) ||
      left.path.localeCompare(right.path),
  );
}

function folderTitle(path: string): string {
  return path.split("/").findLast((segment) => segment.length > 0) ?? path;
}

function agentFolderProject(
  agent: AgentProjectOwner,
  folder: AgentFolder,
  repositoryIdentity: RepositoryIdentity | null,
  workspace: AgentWorkspace | undefined,
): EnvironmentProject {
  return {
    environmentId: agent.environmentId,
    id: ProjectId.make(folder.path),
    title:
      workspace?.title ??
      (folder.path === AGENT_WORKSPACE_PATH ? agent.title : folderTitle(folder.path)),
    ...(workspace?.title === undefined ? {} : { hasCustomTitle: true }),
    workspaceRoot: folder.path,
    repositoryIdentity,
    defaultModelSelection: workspace?.defaultModelSelection ?? null,
    defaultThreadEnvMode: workspace?.defaultThreadEnvMode ?? null,
    projectIcon: workspace?.projectIcon ?? null,
    faviconPath: workspace?.faviconPath ?? null,
    scripts: workspace?.scripts ?? [],
    pinnedAt: workspace?.pinnedAt ?? null,
    archivedAt: workspace?.archivedAt ?? null,
    createdAt: folder.createdAt,
    updatedAt: folder.createdAt,
  };
}

const sameFolders = (left: ReadonlyArray<AgentFolder>, right: ReadonlyArray<AgentFolder>) =>
  left.length === right.length &&
  left.every(
    (folder, index) =>
      folder.path === right[index]!.path && folder.createdAt === right[index]!.createdAt,
  );

const sameIdentity = (left: RepositoryIdentity | null, right: RepositoryIdentity | null) =>
  left === right ||
  (left !== null && right !== null && JSON.stringify(left) === JSON.stringify(right));

const workspaceFields = (project: EnvironmentProject) =>
  JSON.stringify([
    project.hasCustomTitle,
    project.projectIcon,
    project.faviconPath,
    project.pinnedAt,
    project.archivedAt,
    project.scripts,
    project.defaultModelSelection,
    project.defaultThreadEnvMode,
  ]);

const sameProjects = (
  left: ReadonlyArray<EnvironmentProject>,
  right: ReadonlyArray<EnvironmentProject>,
) =>
  left.length === right.length &&
  left.every((project, index) => {
    const other = right[index]!;
    return (
      project.environmentId === other.environmentId &&
      project.id === other.id &&
      project.title === other.title &&
      project.createdAt === other.createdAt &&
      sameIdentity(project.repositoryIdentity ?? null, other.repositoryIdentity ?? null) &&
      workspaceFields(project) === workspaceFields(other)
    );
  });

export function createAgentProjectAtoms(options: {
  readonly label: string;
  readonly agentsAtom: Atom.Atom<ReadonlyArray<AgentProjectOwner>>;
  readonly workspacesAtom: Atom.Atom<AgentWorkspaces>;
  readonly sessionsAtom: (environmentId: EnvironmentId) => Atom.Atom<ReadonlyArray<Session> | null>;
  readonly exec: (environmentId: EnvironmentId) => GitExec;
  readonly sandbox: PaddockSandboxActivity;
}) {
  const foldersAtom = Atom.family((key: string) => {
    const [environmentId, createdAt, folders] = JSON.parse(key) as [
      EnvironmentId,
      string,
      ReadonlyArray<string>,
    ];
    return Atom.make((get) =>
      agentFolders({ createdAt, folders }, get(options.sessionsAtom(environmentId))),
    ).pipe(Atom.withEquality(sameFolders), Atom.withLabel(`${options.label}:folders:${key}`));
  });

  const repositoryAtom = Atom.family((key: string) => {
    const [environmentId, folder] = JSON.parse(key) as [EnvironmentId, string];
    return Atom.make((get) => {
      const previous = Option.flatMap(
        get.self<AsyncResult.AsyncResult<RepositoryIdentity | null, unknown>>(),
        AsyncResult.value,
      );
      const found = Option.isSome(previous) && previous.value !== null;
      const again = setTimeout(
        () => get.refreshSelf(),
        found ? REPOSITORY_FOUND_TTL_MS : REPOSITORY_MISSING_TTL_MS,
      );
      get.addFinalizer(() => clearTimeout(again));
      return backgroundRead(
        options.sandbox,
        get,
        environmentId,
        `${options.label}:repository:${key}`,
        gitEffect("repository", folder, () =>
          readGitRepositoryRemote(options.exec(environmentId), folder),
        ).pipe(Effect.map(repositoryIdentityOf)),
      );
    }).pipe(
      Atom.setIdleTTL(REPOSITORY_FOUND_TTL_MS),
      Atom.withLabel(`${options.label}:repository:${key}`),
    );
  });

  const projectsAtom = Atom.make((get): ReadonlyArray<EnvironmentProject> => {
    const workspaces = get(options.workspacesAtom);
    return get(options.agentsAtom).flatMap((agent) =>
      get(foldersAtom(JSON.stringify([agent.environmentId, agent.createdAt, agent.folders]))).map(
        (folder) =>
          agentFolderProject(
            agent,
            folder,
            AsyncResult.getOrElse(
              get(repositoryAtom(JSON.stringify([agent.environmentId, folder.path]))),
              () => null,
            ),
            workspaces[agentWorkspaceKey(agent.environmentId, folder.path)],
          ),
      ),
    );
  }).pipe(Atom.withEquality(sameProjects), Atom.withLabel(`${options.label}:projects`));

  const projectAtom = Atom.family((key: string) => {
    const [environmentId, projectId] = JSON.parse(key) as [EnvironmentId, ProjectId];
    return Atom.make(
      (get) =>
        get(projectsAtom).find(
          (project) => project.environmentId === environmentId && project.id === projectId,
        ) ?? null,
    ).pipe(Atom.withLabel(`${options.label}:project:${key}`));
  });

  return {
    projectsAtom,
    projectAtom: (ref: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId }) =>
      projectAtom(JSON.stringify([ref.environmentId, ref.projectId])),
  };
}

export interface AgentProjectsChange {
  readonly add?: ReadonlyArray<string>;
  readonly remove?: ReadonlyArray<string>;
}

export class AgentProjectsUpdateError extends Schema.TaggedError<AgentProjectsUpdateError>()(
  "AgentProjectsUpdateError",
  { folder: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

type WorkspaceUpdate = Omit<UpdateProjectInput, "commandId" | "projectId">;

const UNSUPPORTED_UPDATES = [
  "workspaceRoot",
  "autoPull",
  "trackedFolders",
  "trackFolders",
  "untrackFolders",
] as const;

function agentWorkspacePatch(
  current: AgentWorkspace | undefined,
  update: WorkspaceUpdate,
  now: string,
): WorkspaceRecordPatch {
  return {
    ...(update.title === undefined ? {} : { title: update.title.trim() || null }),
    ...(update.projectIcon === undefined ? {} : { projectIcon: update.projectIcon }),
    ...(update.faviconPath === undefined ? {} : { faviconPath: update.faviconPath }),
    ...(update.pinned === undefined || update.pinned === (current?.pinnedAt !== undefined)
      ? {}
      : { pinnedAt: update.pinned ? now : null }),
    ...(update.archived === undefined || update.archived === (current?.archivedAt !== undefined)
      ? {}
      : { archivedAt: update.archived ? now : null }),
    ...(update.scripts === undefined
      ? {}
      : { scripts: update.scripts.length > 0 ? update.scripts : null }),
    ...(update.defaultModelSelection === undefined
      ? {}
      : { defaultModelSelection: update.defaultModelSelection }),
    ...(update.defaultThreadEnvMode === undefined
      ? {}
      : { defaultThreadEnvMode: update.defaultThreadEnvMode }),
  };
}

export function createAgentProjectCommands(options: {
  readonly update: (environmentId: EnvironmentId, change: AgentProjectsChange) => Promise<unknown>;
  readonly refreshAgents: (registry: AtomRegistry.AtomRegistry) => void;
  readonly workspacesAtom: Atom.Atom<AgentWorkspaces>;
  readonly saveWorkspaces: (patch: WorkspacesPatch) => Promise<unknown>;
  readonly sessionsAtom: (environmentId: EnvironmentId) => Atom.Atom<ReadonlyArray<Session> | null>;
  readonly deleteSession: (sessionId: string) => Promise<unknown>;
}): {
  readonly addFolder: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly folder: string },
    ProjectId,
    AgentProjectsUpdateError
  >;
  readonly updateWorkspace: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: UpdateProjectInput },
    void,
    AgentProjectsUpdateError
  >;
  readonly removeWorkspace: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: DeleteProjectInput },
    void,
    AgentProjectsUpdateError
  >;
} {
  const failure = (folder: string) => (cause: unknown) =>
    new AgentProjectsUpdateError({
      folder,
      detail: cause instanceof Error ? cause.message : String(cause),
    });
  let saving: Promise<unknown> = Promise.resolve();
  const save = (patch: WorkspacesPatch) => {
    const saved = saving.then(() => options.saveWorkspaces(patch));
    saving = saved.catch(() => undefined);
    return saved;
  };
  const folderSessions = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    folder: string,
  ) =>
    (registry.get(options.sessionsAtom(environmentId)) ?? []).filter(
      (session) => !session.deleted && paddockSessionFolder(session) === folder,
    );
  return {
    updateWorkspace: {
      label: "agent-projects:update",
      run: (registry, { environmentId, input }) => {
        const folder = agentFolderPath(input.projectId);
        const unsupported = UNSUPPORTED_UPDATES.find((key) => input[key] !== undefined);
        if (unsupported !== undefined) {
          return Effect.fail(
            new AgentProjectsUpdateError({
              folder,
              detail: `An agent workspace cannot change ${unsupported}.`,
            }),
          );
        }
        const key = agentWorkspaceKey(environmentId, folder);
        return DateTime.now.pipe(
          Effect.flatMap((now) => {
            const patch = agentWorkspacePatch(
              registry.get(options.workspacesAtom)[key],
              input,
              DateTime.formatIso(now),
            );
            return Object.keys(patch).length === 0
              ? Effect.void
              : Effect.tryPromise({ try: () => save({ [key]: patch }), catch: failure(folder) });
          }),
          Effect.asVoid,
        );
      },
    },
    removeWorkspace: {
      label: "agent-projects:remove",
      run: (registry, { environmentId, input }) => {
        const folder = agentFolderPath(input.projectId);
        if (folder === AGENT_WORKSPACE_PATH) {
          return Effect.fail(
            new AgentProjectsUpdateError({
              folder,
              detail: "The agent's own workspace cannot be removed.",
            }),
          );
        }
        const sessions = folderSessions(registry, environmentId, folder);
        if (sessions.length > 0 && input.force !== true) {
          return Effect.fail(
            new AgentProjectsUpdateError({
              folder,
              detail: "The workspace still has threads.",
            }),
          );
        }
        return Effect.tryPromise({
          try: async () => {
            for (const session of sessions) await options.deleteSession(session.id);
            await options.update(environmentId, { remove: [folder] });
            await save({ [agentWorkspaceKey(environmentId, folder)]: null });
          },
          catch: failure(folder),
        }).pipe(Effect.ensuring(Effect.sync(() => options.refreshAgents(registry))));
      },
    },
    addFolder: {
      label: "agent-projects:add",
      run: (registry, { environmentId, folder }) => {
        const path = agentFolderPath(folder);
        return Effect.tryPromise({
          try: () => options.update(environmentId, { add: [path] }),
          catch: (cause) =>
            new AgentProjectsUpdateError({
              folder: path,
              detail: cause instanceof Error ? cause.message : String(cause),
            }),
        }).pipe(
          Effect.tap(() => Effect.sync(() => options.refreshAgents(registry))),
          Effect.as(ProjectId.make(path)),
        );
      },
    },
  };
}
