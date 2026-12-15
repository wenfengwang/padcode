import type { ExecResult } from "@paddockai/client";
import {
  type EnvironmentId,
  type ProjectId,
  SourceControlProviderKind,
  type SourceControlRepositoryInfo,
} from "@t3tools/contracts";
import {
  cloneUrlForProtocol,
  cloneUrlProtocol,
  withoutRemoteUrlCredentials,
} from "@t3tools/shared/cloneUrl";
import { newProjectFolderName } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { mFallback, msg, type M } from "gt-i18n";

import { AGENT_WORKSPACE_PATH, agentAbsolutePath } from "./agentFiles.ts";
import {
  type AddProjectRemoteSourceReadiness,
  getCloneDirectoryName,
  type NewProjectPublishTarget,
} from "./operations/projects.ts";
import type { GitExec } from "./paddockGit.ts";
import { ghJson, isPaddockGitHubError, PaddockGitHubError } from "./paddockGitHub.ts";
import type { AgentProjectsUpdateError } from "./paddockProjects.ts";
import { sourceControlClients } from "./sourceControlClients.ts";
import type { AtomCommand } from "./state/runtime.ts";

const CLONE_TIMEOUT_SECONDS = 600;
const GIT_CLONE_TIMEOUT_SECONDS = 570;
const FOLDER_TAKEN_EXIT = 3;
const NO_COMMIT_EXIT = 4;
const TIMED_OUT_EXIT = 5;
const GIT_ENV = { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };

/** The URL an agent clones: HTTPS (Paddock signs GitHub over HTTPS; no SSH keys), no login. */
export function agentCloneUrl(remoteUrl: string): string {
  const trimmed = remoteUrl.trim();
  const https =
    cloneUrlProtocol(trimmed) === "ssh"
      ? (cloneUrlForProtocol(trimmed, "https") ?? trimmed)
      : trimmed;
  return withoutRemoteUrlCredentials(https);
}

/** The folder in the agent's workspace a clone goes to by default: the repository's name. */
export function agentCloneFolder(remoteUrl: string, repository?: string): string | null {
  const name = getCloneDirectoryName(repository ?? remoteUrl);
  return name === "" ? null : `${AGENT_WORKSPACE_PATH}/${name}`;
}

const CLONE_SCRIPT = `url=$1 dest=$2
parent=$(dirname -- "$dest") name=$(basename -- "$dest")
taken() { [ -e "$dest" ] && [ -n "$(ls -A -- "$dest" 2>/dev/null)" ]; }
existing() {
  [ -e "$dest/.git" ] && git -C "$dest" remote get-url origin 2>/dev/null
  exit ${FOLDER_TAKEN_EXIT}
}
taken && existing
mkdir -p -- "$parent" || exit 1
find "$parent" -maxdepth 1 -name ".$name.clone.*" -mmin +15 -exec rm -rf -- {} + 2>/dev/null
tmp=$(mktemp -d "$parent/.$name.clone.XXXXXX") || exit 1
timeout --foreground -k 10 ${GIT_CLONE_TIMEOUT_SECONDS} git clone --quiet -- "$url" "$tmp"
code=$?
if [ "$code" -ne 0 ]; then
  rm -rf -- "$tmp"
  [ "$code" -eq 124 ] && exit ${TIMED_OUT_EXIT}
  exit "$code"
fi
mv -T -- "$tmp" "$dest" && exit 0
rm -rf -- "$tmp"
taken && existing
exit 1`;

export class AgentWorkspaceError extends Schema.TaggedError<AgentWorkspaceError>()(
  "AgentWorkspaceError",
  { operation: Schema.String, folder: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

const isAgentWorkspaceError = Schema.is(AgentWorkspaceError);

function failureDetail(result: ExecResult): string {
  const lines = result.stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return (
    lines.slice(-3).join(" ").slice(0, 500) ||
    (result.signal === null
      ? `exited with ${result.exitCode ?? "no code"}`
      : `stopped by ${result.signal}`)
  );
}

const sameRepository = (left: string, right: string) =>
  sourceControlClients.repositoryKeyFromRemote(agentCloneUrl(left)) ===
  sourceControlClients.repositoryKeyFromRemote(agentCloneUrl(right));

/** Clones into `folder` in the agent's sandbox; a folder holding the same repository is kept. */
export async function cloneRepositoryInAgent(
  exec: GitExec,
  input: { readonly remoteUrl: string; readonly folder: string },
): Promise<void> {
  const url = agentCloneUrl(input.remoteUrl);
  const result = await exec({
    command: ["sh", "-c", CLONE_SCRIPT, "sh", url, input.folder],
    cwd: AGENT_WORKSPACE_PATH,
    env: GIT_ENV,
    timeoutSeconds: CLONE_TIMEOUT_SECONDS,
  });
  if (result.exitCode === 0) return;
  if (result.exitCode === FOLDER_TAKEN_EXIT) {
    const origin = result.stdout.trim();
    if (origin !== "" && sameRepository(origin, url)) return;
    throw new AgentWorkspaceError({
      operation: "clone",
      folder: input.folder,
      detail: `${input.folder} already exists and is not empty.`,
    });
  }
  throw new AgentWorkspaceError({
    operation: "clone",
    folder: input.folder,
    detail:
      result.exitCode === TIMED_OUT_EXIT
        ? `Cloning took longer than ${CLONE_TIMEOUT_SECONDS / 60} minutes and was stopped.`
        : failureDetail(result),
  });
}

const GITHUB = SourceControlProviderKind.make("github");

const GitHubRepository = Schema.Struct({
  nameWithOwner: Schema.String,
  url: Schema.String,
  sshUrl: Schema.String,
});

async function lookupGitHubRepository(
  exec: GitExec,
  repository: string,
): Promise<SourceControlRepositoryInfo> {
  const found = await ghJson(
    exec,
    "repository",
    AGENT_WORKSPACE_PATH,
    ["repo", "view", "--json", "nameWithOwner,url,sshUrl", "--", repository.trim()],
    GitHubRepository,
  );
  return { provider: GITHUB, ...found };
}

/** An agent clones from a Git URL, and from GitHub once the user's GitHub account is connected. */
export function agentRemoteSourceReadiness(
  github: { readonly connected: boolean; readonly needsReconnect: boolean } | null,
  resolve: M = mFallback,
): AddProjectRemoteSourceReadiness {
  const connected = github !== null && github.connected && !github.needsReconnect;
  return (source) =>
    source === "url" || (source === "github" && connected)
      ? { ready: true, hint: null }
      : {
          ready: false,
          hint: resolve(msg("Connect GitHub in Settings → Source control to clone from it.")),
        };
}

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const NEW_REPOSITORY_SCRIPT = `base=$1 name=$2 email=$3
unfinished() {
  [ "$(ls -A -- "$1")" = .git ] && [ -z "$(git -C "$1" remote)" ] || return 1
  git -C "$1" rev-parse --verify --quiet HEAD >/dev/null || return 0
  [ "$(git -C "$1" rev-list --count HEAD)" = 1 ] && [ "$(git -C "$1" rev-parse "HEAD^{tree}")" = ${EMPTY_TREE} ]
}
dest=$base n=1
while [ -e "$dest" ] && [ -n "$(ls -A -- "$dest" 2>/dev/null)" ] && ! unfinished "$dest"; do
  n=$((n + 1)) dest="$base-$n"
done
mkdir -p -- "$dest" && cd -- "$dest" || exit 1
[ -e .git ] || git init --quiet --initial-branch=main || exit 1
printf '%s\\n' "$dest"
git rev-parse --verify --quiet HEAD >/dev/null && exit 0
if [ -n "$email" ] && ! git config user.email >/dev/null; then
  git -c "user.name=$name" -c "user.email=$email" commit --quiet --allow-empty -m "Initial commit" || exit ${NO_COMMIT_EXIT}
else
  git commit --quiet --allow-empty -m "Initial commit" || exit ${NO_COMMIT_EXIT}
fi`;

/** The folder a new workspace named `name` gets: its slug, or the first `<slug>-<n>` not in `taken`. */
export function agentNewRepositoryFolder(
  name: string,
  taken: ReadonlySet<string> = new Set(),
): string {
  const slug = newProjectFolderName(name);
  let folder = slug;
  for (let n = 2; taken.has(folder); n += 1) folder = `${slug}-${n}`;
  return `${AGENT_WORKSPACE_PATH}/${folder}`;
}

/** Creates a repository with an empty first commit in `folder` or the first free `<folder>-<n>`, reusing an unfinished one. */
export async function createRepositoryInAgent(
  exec: GitExec,
  input: {
    readonly folder: string;
    readonly identity?: { readonly name: string; readonly email: string } | undefined;
  },
): Promise<{ readonly folder: string; readonly commitError: string | null }> {
  const result = await exec({
    command: [
      "sh",
      "-c",
      NEW_REPOSITORY_SCRIPT,
      "sh",
      input.folder,
      input.identity?.name ?? "",
      input.identity?.email ?? "",
    ],
    cwd: AGENT_WORKSPACE_PATH,
    env: GIT_ENV,
    timeoutSeconds: 60,
  });
  const folder = result.stdout.split("\n")[0]?.trim() ?? "";
  if (folder !== "" && (result.exitCode === 0 || result.exitCode === NO_COMMIT_EXIT)) {
    return {
      folder,
      commitError: result.exitCode === 0 ? null : failureDetail(result),
    };
  }
  throw new AgentWorkspaceError({
    operation: "create-repository",
    folder: input.folder,
    detail: failureDetail(result),
  });
}

/** Where an agent can publish a new repository: GitHub, as the connected account. */
export function agentNewRepositoryPublishTargets(
  github: {
    readonly connected: boolean;
    readonly needsReconnect: boolean;
    readonly login: string | null;
  } | null,
): ReadonlyArray<NewProjectPublishTarget> {
  return github !== null && github.connected && !github.needsReconnect
    ? [{ definition: sourceControlClients.get(GITHUB), owner: github.login }]
    : [];
}

export interface AgentCloneInput {
  readonly environmentId: EnvironmentId;
  readonly remoteUrl: string;
  /** Where the clone goes; the repository's folder in the agent's workspace when absent. */
  readonly folder?: string;
}

export function createAgentWorkspaceCommands(options: {
  readonly exec: (environmentId: EnvironmentId) => GitExec;
  readonly addFolder: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly folder: string },
    ProjectId,
    AgentProjectsUpdateError
  >;
  readonly userAction: (environmentId: EnvironmentId) => void;
  readonly commitIdentity: () => { readonly name: string; readonly email: string } | undefined;
}): {
  /** Clones a repository into the agent, then keeps its folder as a workspace. */
  readonly clone: AtomCommand<
    AgentCloneInput,
    ProjectId,
    AgentWorkspaceError | AgentProjectsUpdateError
  >;
  readonly lookupGitHubRepository: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly repository: string },
    SourceControlRepositoryInfo,
    PaddockGitHubError
  >;
  /** Creates a Git repository named after `name` in the agent's workspace, then keeps it as a workspace. */
  readonly createRepository: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly name: string },
    { readonly projectId: ProjectId; readonly folder: string; readonly commitError: string | null },
    AgentWorkspaceError | AgentProjectsUpdateError
  >;
} {
  const run = <A>(operation: string, folder: string, evaluate: () => Promise<A>) =>
    Effect.tryPromise({
      try: evaluate,
      catch: (cause) =>
        isAgentWorkspaceError(cause)
          ? cause
          : new AgentWorkspaceError({
              operation,
              folder,
              detail: cause instanceof Error ? cause.message : String(cause),
            }),
    });

  return {
    clone: {
      label: "agent-workspace:clone",
      run: (registry, input) => {
        const target = input.folder ?? agentCloneFolder(input.remoteUrl);
        if (target === null || target.trim() === "") {
          return Effect.fail(
            new AgentWorkspaceError({
              operation: "clone",
              folder: "",
              detail: "Choose a folder to clone into.",
            }),
          );
        }
        const folder = agentAbsolutePath(target);
        options.userAction(input.environmentId);
        return run("clone", folder, () =>
          cloneRepositoryInAgent(options.exec(input.environmentId), {
            remoteUrl: input.remoteUrl,
            folder,
          }),
        ).pipe(
          Effect.flatMap(() =>
            options.addFolder.run(registry, { environmentId: input.environmentId, folder }),
          ),
        );
      },
    },
    createRepository: {
      label: "agent-workspace:create-repository",
      run: (registry, input) => {
        const folder = agentNewRepositoryFolder(input.name);
        options.userAction(input.environmentId);
        return run("create-repository", folder, () =>
          createRepositoryInAgent(options.exec(input.environmentId), {
            folder,
            identity: options.commitIdentity(),
          }),
        ).pipe(
          Effect.flatMap(({ folder: created, commitError }) =>
            options.addFolder
              .run(registry, { environmentId: input.environmentId, folder: created })
              .pipe(Effect.map((projectId) => ({ projectId, folder: created, commitError }))),
          ),
        );
      },
    },
    lookupGitHubRepository: {
      label: "agent-workspace:lookup-github-repository",
      run: (_registry, input) => {
        options.userAction(input.environmentId);
        return Effect.tryPromise({
          try: () => lookupGitHubRepository(options.exec(input.environmentId), input.repository),
          catch: (cause) =>
            isPaddockGitHubError(cause)
              ? cause
              : new PaddockGitHubError({
                  operation: "repository",
                  failure: "command_failed",
                  detail: cause instanceof Error ? cause.message : String(cause),
                }),
        });
      },
    },
  };
}

/** The agent a new thread goes to unless the user picks one: on screen, else last used by the user, else the only one. */
export function resolveDraftAgent<Id extends string>(input: {
  readonly agents: ReadonlyArray<Id>;
  readonly onScreen?: Id | null | undefined;
  readonly lastUsed?: Id | null | undefined;
}): Id | null {
  for (const candidate of [input.onScreen, input.lastUsed]) {
    if (candidate != null && input.agents.includes(candidate)) return candidate;
  }
  return input.agents.length === 1 ? input.agents[0]! : null;
}

/** The agent's own workspace project, where a thread without a workspace starts. */
export function agentScratchProject<
  P extends { readonly environmentId: string; readonly workspaceRoot: string },
>(projects: ReadonlyArray<P>, environmentId: string): P | null {
  return (
    projects.find(
      (project) =>
        project.environmentId === environmentId && project.workspaceRoot === AGENT_WORKSPACE_PATH,
    ) ?? null
  );
}
