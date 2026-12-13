import type { Session } from "@paddockai/client";
import { type EnvironmentId, ProjectId, type RepositoryIdentity } from "@t3tools/contracts";
import { withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import { normalizeGitRemoteUrl, parseGitRemoteRepository } from "@t3tools/shared/git";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";

import { AGENT_WORKSPACE_PATH, agentFolderPath } from "./agentFiles.ts";
import { type GitExec, type GitRepositoryRemote, readGitRepositoryRemote } from "./paddockGit.ts";
import type { EnvironmentProject } from "./state/models.ts";
import { backgroundRead, type PaddockSandboxActivity } from "./state/paddockSandbox.ts";
import { gitEffect } from "./state/paddockVcs.ts";

/** The identity T3 groups projects by: the repository's primary remote, keyed by host and path. */
export function repositoryIdentityOf(
  repository: GitRepositoryRemote | null,
): RepositoryIdentity | null {
  if (repository?.remote == null) return null;
  const remoteUrl = withoutRemoteUrlCredentials(repository.remote.url);
  const path = parseGitRemoteRepository(remoteUrl)?.path ?? null;
  const segments = path?.split("/").filter((segment) => segment.length > 0) ?? [];
  const owner = segments.length > 1 ? segments[0] : undefined;
  const name = segments.at(-1);
  return {
    canonicalKey: normalizeGitRemoteUrl(remoteUrl),
    locator: { source: "git-remote", remoteName: repository.remote.name, remoteUrl },
    ...(repository.root ? { rootPath: repository.root } : {}),
    ...(path ? { displayName: path } : {}),
    ...(owner ? { owner } : {}),
    ...(name ? { name } : {}),
  };
}

export interface AgentProjectOwner {
  readonly environmentId: EnvironmentId;
  /** The agent's name, the title of its workspace project. */
  readonly title: string;
  readonly createdAt: string;
}

interface AgentFolder {
  readonly path: string;
  readonly createdAt: string;
}

/**
 * The agent's project folders: its workspace, then each folder a session that is not deleted works
 * in, dated by its first session.
 */
export function agentFolders(
  agent: Pick<AgentProjectOwner, "createdAt">,
  sessions: ReadonlyArray<Pick<Session, "cwd" | "createdAt" | "deleted">> | null,
): ReadonlyArray<AgentFolder> {
  const folders = new Map<string, string>([[AGENT_WORKSPACE_PATH, agent.createdAt]]);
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

/**
 * The T3 projects of the user's agents: one per folder the agent's threads work in, plus its
 * workspace. A project's id is its folder's absolute path. Repository identities are read in the sandbox in the background and never wake it.
 */
export function createAgentProjectAtoms(options: {
  readonly label: string;
  readonly agentsAtom: Atom.Atom<ReadonlyArray<AgentProjectOwner>>;
  readonly sessionsAtom: (environmentId: EnvironmentId) => Atom.Atom<ReadonlyArray<Session> | null>;
  readonly exec: (environmentId: EnvironmentId) => GitExec;
  readonly sandbox: PaddockSandboxActivity;
}) {
  const foldersAtom = Atom.family((key: string) => {
    const [environmentId, createdAt] = JSON.parse(key) as [EnvironmentId, string];
    return Atom.make((get) =>
      agentFolders({ createdAt }, get(options.sessionsAtom(environmentId))),
    ).pipe(Atom.withEquality(sameFolders), Atom.withLabel(`${options.label}:folders:${key}`));
  });

  const repositoryAtom = Atom.family((key: string) => {
    const [environmentId, folder] = JSON.parse(key) as [EnvironmentId, string];
    return Atom.make((get) =>
      backgroundRead(
        options.sandbox,
        get,
        environmentId,
        `${options.label}:repository:${key}`,
        gitEffect("repository", folder, () =>
          readGitRepositoryRemote(options.exec(environmentId), folder),
        ).pipe(Effect.map(repositoryIdentityOf)),
      ),
    ).pipe(Atom.keepAlive, Atom.withLabel(`${options.label}:repository:${key}`));
  });

  const projectsAtom = Atom.make((get): ReadonlyArray<EnvironmentProject> =>
    get(options.agentsAtom).flatMap((agent) =>
      get(foldersAtom(JSON.stringify([agent.environmentId, agent.createdAt]))).map((folder) =>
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
  ).pipe(Atom.withLabel(`${options.label}:projects`));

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
