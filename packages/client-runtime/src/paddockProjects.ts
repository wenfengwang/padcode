// @effect-diagnostics globalTimers:off - Repository identities are read again on a timer, in atoms, outside an Effect runtime.
import type { Session } from "@paddockai/client";
import { type EnvironmentId, ProjectId, type RepositoryIdentity } from "@t3tools/contracts";
import { repositoryPathFromRemoteUrl } from "@t3tools/source-control-core/server/SourceControlProvider";
import { withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { AGENT_WORKSPACE_PATH, agentFolderPath } from "./agentFiles.ts";
import { type GitExec, type GitRepositoryRemote, readGitRepositoryRemote } from "./paddockGit.ts";
import { sourceControlClients } from "./sourceControlClients.ts";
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
  sessions: ReadonlyArray<Pick<Session, "cwd" | "createdAt" | "deleted">> | null,
): ReadonlyArray<AgentFolder> {
  const folders = new Map<string, string>([[AGENT_WORKSPACE_PATH, agent.createdAt]]);
  for (const folder of agent.folders) folders.set(agentFolderPath(folder), agent.createdAt);
  for (const session of sessions ?? []) {
    if (session.deleted) continue;
    const path = agentFolderPath(session.cwd);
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
): EnvironmentProject {
  return {
    environmentId: agent.environmentId,
    id: ProjectId.make(folder.path),
    title: folder.path === AGENT_WORKSPACE_PATH ? agent.title : folderTitle(folder.path),
    workspaceRoot: folder.path,
    repositoryIdentity,
    defaultModelSelection: null,
    scripts: [],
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
      sameIdentity(project.repositoryIdentity ?? null, other.repositoryIdentity ?? null)
    );
  });

export function createAgentProjectAtoms(options: {
  readonly label: string;
  readonly agentsAtom: Atom.Atom<ReadonlyArray<AgentProjectOwner>>;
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

  const projectsAtom = Atom.make((get): ReadonlyArray<EnvironmentProject> =>
    get(options.agentsAtom).flatMap((agent) =>
      get(foldersAtom(JSON.stringify([agent.environmentId, agent.createdAt, agent.folders]))).map(
        (folder) =>
          agentFolderProject(
            agent,
            folder,
            AsyncResult.getOrElse(
              get(repositoryAtom(JSON.stringify([agent.environmentId, folder.path]))),
              () => null,
            ),
          ),
      ),
    ),
  ).pipe(Atom.withEquality(sameProjects), Atom.withLabel(`${options.label}:projects`));

  const projectAtom = Atom.family((key: string) => {
    const [environmentId, projectId] = JSON.parse(key) as [EnvironmentId, ProjectId];
    return Atom.make(
      (get) =>
        get(projectsAtom).find(
          (project) => project.environmentId === environmentId && project.id === projectId,
        ) ?? null,
    ).pipe(Atom.withLabel(`${options.label}:project:${key}`));
  });

  const projectsReadyAtom = Atom.make((get) =>
    get(options.agentsAtom).every(
      (agent) => get(options.sessionsAtom(agent.environmentId)) !== null,
    ),
  ).pipe(Atom.withLabel(`${options.label}:projects-ready`));

  return {
    projectsAtom,
    projectsReadyAtom,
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

/**
 * Adds a folder to the projects an agent keeps without threads, then reads the agents again so
 * every project list sees it. Succeeds with the folder's project id.
 */
export function createAgentProjectCommands(options: {
  readonly update: (environmentId: EnvironmentId, change: AgentProjectsChange) => Promise<unknown>;
  readonly refreshAgents: (registry: AtomRegistry.AtomRegistry) => void;
}): {
  readonly addFolder: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly folder: string },
    ProjectId,
    AgentProjectsUpdateError
  >;
} {
  return {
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
