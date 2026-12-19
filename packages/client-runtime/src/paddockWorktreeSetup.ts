import {
  T3_PROJECT_FILE_NAME,
  type EnvironmentId,
  type ProjectReadFileInput,
  type ProjectReadFileResult,
} from "@t3tools/contracts";
import { projectScriptRuntimeEnv, setupProjectScript } from "@t3tools/shared/projectScripts";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { msg, type M } from "gt-i18n";

import type { AgentAccess } from "./agents/access.ts";
import type { GitExec } from "./paddockGit.ts";

export type SetupDecision = "skip" | "once" | "remember";
export interface SetupRequest {
  readonly path: string;
  readonly command: string;
  readonly remote: boolean;
}

export function setupCopy(m: M, remote: boolean) {
  return {
    title: m(msg("Run the worktree setup command?")),
    description: m(
      msg(
        "This command from t3.json runs in the new worktree in the agent's sandbox. Only run it if you trust the checked-out code.",
      ),
    ),
    scope: remote
      ? m(msg("Remote starting points always require confirmation."))
      : m(
          msg(
            "Remember only on this device for this account, project, agent and repository, with identical checked-out files and command.",
          ),
        ),
    skip: m(msg("Skip setup")),
    once: m(msg("Run once")),
    remember: m(msg("Run and remember")),
  };
}

interface SetupOptions {
  readonly account: () => {
    readonly userId: string;
    readonly projectId: string;
    readonly paddockBaseUrl: string;
  } | null;
  readonly access: (agent: EnvironmentId) => AgentAccess;
  readonly readFile: (
    agent: EnvironmentId,
    input: ProjectReadFileInput,
    signal: AbortSignal,
  ) => Promise<ProjectReadFileResult>;
  readonly exec: (agent: EnvironmentId) => GitExec;
  readonly digest: (value: string) => Promise<string>;
  readonly load: (key: string) => Promise<string | null>;
  readonly save: (key: string, value: string) => Promise<void>;
  readonly confirm: (request: SetupRequest) => Promise<SetupDecision>;
  readonly report: (message: string) => void;
  readonly resolve: M;
}

const CHECK_TREE = `set -e
[ -f .git ] && [ ! -L .git ] && [ -f t3.json ] && [ ! -L t3.json ] || exit 1
[ "$(pwd -P)" = "$1" ] || exit 1
changes=$(git status --porcelain=v1 --untracked-files=all --ignored)
[ -z "$changes" ] || exit 1
tree=$(git rev-parse --verify 'HEAD^{tree}')
if [ "$#" = 1 ]; then printf '%s' "$tree"; exit 0; fi
[ "$tree" = "$2" ] || exit 1
exec /bin/sh -c "$3"`;

async function cleanTree(exec: GitExec, cwd: string): Promise<string | null> {
  const result = await exec({ command: ["/bin/sh", "-c", CHECK_TREE, "sh", cwd], cwd });
  const tree = result.stdout.trim();
  return result.exitCode === 0 && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree) ? tree : null;
}

export function createWorktreeSetup(options: SetupOptions) {
  return (agent: EnvironmentId, projectRoot: string) => {
    const account = options.account();
    const permitted = () => {
      const access = options.access(agent);
      return (
        account !== null &&
        account === options.account() &&
        access.canReadFiles &&
        access.canWriteFiles &&
        access.canUseTerminal
      );
    };
    return async (path: string, localBase: boolean): Promise<void> => {
      const remote = !localBase;
      const failed = () =>
        options.report(options.resolve(msg("Worktree created, but setup did not complete.")));
      try {
        if (!account || !permitted()) return;
        const readCommand = async () => {
          const file = await options.readFile(
            agent,
            { cwd: path, relativePath: T3_PROJECT_FILE_NAME, allowMissing: true },
            new AbortController().signal,
          );
          if (file.exists === false) return null;
          const config = file.truncated ? null : parseT3ProjectFile(file.contents);
          if (!config) throw new Error("Invalid worktree configuration");
          return setupProjectScript(config.scripts ?? [])?.command ?? null;
        };
        const command = await readCommand();
        if (command === null) return;
        if (
          !permitted() ||
          /[\p{Bidi_Control}\p{Cs}\u0000-\u0008\u000b-\u001f\u007f]/u.test(command)
        )
          return failed();
        const exec = options.exec(agent);
        const tree = await cleanTree(exec, path);
        if (!tree) return failed();
        const key = remote
          ? null
          : `padcode.setup.${await options.digest(JSON.stringify([account.paddockBaseUrl, account.userId, account.projectId, agent, projectRoot]))}`;
        const fingerprint = remote ? null : await options.digest(JSON.stringify([tree, command]));
        const approved = key !== null && (await options.load(key)) === fingerprint;
        if (!permitted()) return;
        const decision = approved ? "once" : await options.confirm({ path, command, remote });
        if (decision !== "once" && decision !== "remember") return;
        if (!permitted() || (await readCommand()) !== command || !permitted()) return failed();
        // Recheck the tree and execute the approved argument in one sandbox call, without interpolating it.
        const result = await exec({
          command: ["/bin/sh", "-c", CHECK_TREE, "sh", path, tree, command],
          cwd: path,
          env: projectScriptRuntimeEnv({ project: { cwd: projectRoot }, worktreePath: path }),
          timeoutSeconds: 600,
        });
        if (result.exitCode !== 0) return failed();
        if (decision === "remember" && key !== null && fingerprint !== null && permitted()) {
          await options.save(key, fingerprint).catch(() => undefined);
        }
      } catch {
        failed();
      }
    };
  };
}
