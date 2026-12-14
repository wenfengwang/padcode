import type { ExecResult } from "@paddockai/client";
import type {
  GitPreparePullRequestThreadResult,
  GitResolvePullRequestResult,
  SourceControlPublishRepositoryInput,
  SourceControlPublishRepositoryResult,
  VcsStatusResult,
} from "@t3tools/contracts";
import { sanitizeBranchFragment } from "@t3tools/shared/git";
import * as Schema from "effect/Schema";

import { createGitWorktree, type GitExec } from "./paddockGit.ts";

const GH_ENV = {
  GH_PROMPT_DISABLED: "1",
  GH_NO_UPDATE_NOTIFIER: "1",
  GH_SPINNER_DISABLED: "1",
  NO_COLOR: "1",
  GIT_TERMINAL_PROMPT: "0",
  LC_ALL: "C",
};

export const PaddockGitHubFailure = Schema.Literals([
  "gh_missing",
  "unauthenticated",
  "not_found",
  "command_failed",
  "invalid_response",
  "unsupported",
]);
export type PaddockGitHubFailure = typeof PaddockGitHubFailure.Type;

export class PaddockGitHubError extends Schema.TaggedError<PaddockGitHubError>()(
  "PaddockGitHubError",
  {
    operation: Schema.String,
    failure: PaddockGitHubFailure,
    detail: Schema.String,
  },
) {
  override get message(): string {
    switch (this.failure) {
      case "gh_missing":
        return "The GitHub CLI (gh) is not installed in this agent's sandbox.";
      case "unauthenticated":
        return "GitHub is not connected. Connect GitHub in Settings → Source control.";
      case "not_found":
        return this.detail || "Not found on GitHub.";
      case "unsupported":
        return this.detail;
      case "invalid_response":
      case "command_failed":
        return this.detail || `GitHub ${this.operation} failed.`;
    }
  }
}

export const isPaddockGitHubError = Schema.is(PaddockGitHubError);

function failureDetail(result: ExecResult): string {
  const lines = `${result.stderr}\n${result.stdout}`
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const detail = lines.slice(-3).join(" ").slice(0, 500);
  return detail.length > 0 ? detail : (result.signal ?? String(result.exitCode));
}

function failureOf(result: ExecResult): PaddockGitHubFailure {
  const output = `${result.stderr}\n${result.stdout}`;
  if (
    result.exitCode === 127 ||
    /gh: (command )?not found|executable file not found/i.test(output)
  ) {
    return "gh_missing";
  }
  if (
    result.exitCode === 4 ||
    /gh auth login|not logged in|authentication required|Bad credentials|HTTP 401/i.test(output)
  ) {
    return "unauthenticated";
  }
  if (/no pull requests? found|Could not resolve to a|HTTP 404/i.test(output)) {
    return "not_found";
  }
  return "command_failed";
}

export interface GhRunOptions {
  readonly stdin?: string;
  readonly timeoutSeconds?: number;
}

export async function runGhOutput(
  exec: GitExec,
  operation: string,
  cwd: string,
  args: ReadonlyArray<string>,
  options: GhRunOptions = {},
): Promise<{ readonly stdout: string; readonly truncated: boolean }> {
  const result = await exec({
    command: ["gh", ...args],
    cwd,
    env: GH_ENV,
    ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    timeoutSeconds: options.timeoutSeconds ?? 60,
  });
  if (result.exitCode === 0) return { stdout: result.stdout, truncated: result.truncated };
  throw new PaddockGitHubError({
    operation,
    failure: failureOf(result),
    detail: failureDetail(result),
  });
}

export async function runGh(
  exec: GitExec,
  operation: string,
  cwd: string,
  args: ReadonlyArray<string>,
  options: GhRunOptions = {},
): Promise<string> {
  const output = await runGhOutput(exec, operation, cwd, args, options);
  if (!output.truncated) return output.stdout;
  throw new PaddockGitHubError({
    operation,
    failure: "command_failed",
    detail: `GitHub's answer to ${operation} is larger than the agent's command output limit.`,
  });
}

export async function ghJson<S extends Schema.Top>(
  exec: GitExec,
  operation: string,
  cwd: string,
  args: ReadonlyArray<string>,
  schema: S,
  options?: GhRunOptions,
): Promise<S["Type"]> {
  const stdout = await runGh(exec, operation, cwd, args, options);
  try {
    return Schema.decodeUnknownSync(schema as never)(JSON.parse(stdout)) as S["Type"];
  } catch (cause) {
    throw new PaddockGitHubError({
      operation,
      failure: "invalid_response",
      detail: cause instanceof Error ? cause.message.slice(0, 500) : String(cause),
    });
  }
}

export function ghApi<S extends Schema.Top>(
  exec: GitExec,
  operation: string,
  cwd: string,
  input: {
    readonly path: string;
    readonly method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
    readonly body?: unknown;
    readonly hostname?: string;
  },
  schema: S,
): Promise<S["Type"]> {
  return ghJson(
    exec,
    operation,
    cwd,
    [
      "api",
      ...(input.hostname === undefined ? [] : ["--hostname", input.hostname]),
      "--method",
      input.method ?? "GET",
      ...(input.body === undefined ? [] : ["--input", "-"]),
      input.path,
    ],
    schema,
    input.body === undefined ? undefined : { stdin: JSON.stringify(input.body) },
  );
}

export function ghGraphQl<S extends Schema.Top>(
  exec: GitExec,
  operation: string,
  cwd: string,
  input: {
    readonly query: string;
    readonly variables?: Readonly<Record<string, unknown>>;
    readonly hostname?: string;
  },
  schema: S,
): Promise<S["Type"]> {
  return ghApi(
    exec,
    operation,
    cwd,
    {
      path: "graphql",
      method: "POST",
      body: { query: input.query, variables: input.variables ?? {} },
      ...(input.hostname === undefined ? {} : { hostname: input.hostname }),
    },
    Schema.Struct({ data: schema }),
  ).then((answer) => (answer as { readonly data: S["Type"] }).data);
}

const GhState = Schema.Literals(["OPEN", "CLOSED", "MERGED"]);
const toState = (state: typeof GhState.Type) =>
  state === "OPEN" ? "open" : state === "MERGED" ? "merged" : "closed";

const BranchPullRequest = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  baseRefName: Schema.String,
  headRefName: Schema.String,
  state: GhState,
  isDraft: Schema.Boolean,
  isCrossRepository: Schema.Boolean,
  updatedAt: Schema.NullOr(Schema.String),
});

const BRANCH_PULL_REQUEST_FIELDS =
  "number,title,url,baseRefName,headRefName,state,isDraft,isCrossRepository,updatedAt";

export async function readBranchPullRequest(
  exec: GitExec,
  cwd: string,
  branch: string,
): Promise<VcsStatusResult["pr"]> {
  const pulls = await ghJson(
    exec,
    "pr-status",
    cwd,
    [
      "pr",
      "list",
      "--state",
      "all",
      "--limit",
      "20",
      "--json",
      BRANCH_PULL_REQUEST_FIELDS,
      "--head",
      branch,
    ],
    Schema.Array(BranchPullRequest),
  );
  const pull = pulls.find((candidate) => !candidate.isCrossRepository);
  if (pull === undefined) return null;
  return {
    number: pull.number,
    title: pull.title,
    url: pull.url,
    baseRef: pull.baseRefName,
    headRef: pull.headRefName,
    state: toState(pull.state),
    ...(pull.isDraft ? { isDraft: true } : {}),
    updatedAt: pull.updatedAt,
  };
}

const ResolvedPullRequest = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  baseRefName: Schema.String,
  headRefName: Schema.String,
  state: GhState,
  isCrossRepository: Schema.Boolean,
});

async function viewPullRequest(
  exec: GitExec,
  cwd: string,
  reference: string,
): Promise<GitResolvePullRequestResult & { readonly isCrossRepository: boolean }> {
  const pull = await ghJson(
    exec,
    "resolve-pull-request",
    cwd,
    [
      "pr",
      "view",
      "--json",
      "number,title,url,baseRefName,headRefName,state,isCrossRepository",
      "--",
      reference,
    ],
    ResolvedPullRequest,
  );
  return {
    pullRequest: {
      number: pull.number,
      title: pull.title,
      url: pull.url,
      baseBranch: pull.baseRefName,
      headBranch: pull.headRefName,
      state: toState(pull.state),
    },
    isCrossRepository: pull.isCrossRepository,
  };
}

export async function resolvePullRequest(
  exec: GitExec,
  cwd: string,
  reference: string,
): Promise<GitResolvePullRequestResult> {
  const { pullRequest } = await viewPullRequest(exec, cwd, reference);
  return { pullRequest };
}

const CHECKOUT_SCRIPT = `gh pr checkout "$1" >/dev/null || exit $?
git symbolic-ref --quiet --short HEAD || true`;

const PULL_REQUEST_BRANCH_SCRIPT = `top=$(git rev-parse --show-toplevel) || exit 1
remote=$(git remote | grep -qx upstream && echo upstream || { git remote | grep -qx origin && echo origin; } || git remote | head -n 1)
[ -n "$remote" ] || { echo "This repository has no remote." >&2; exit 1; }
local=$3
if [ -n "$4" ]; then
  prefix=\${local%/*}
  while :; do
    if git show-ref --verify --quiet "refs/heads/$prefix"; then local=$4; break; fi
    case $prefix in */*) prefix=\${prefix%/*} ;; *) break ;; esac
  done
fi
checkedOut=$(git for-each-ref --format='%(worktreepath)' "refs/heads/$local")
if [ -n "$checkedOut" ] && [ "$checkedOut" = "$top" ]; then
  echo "This PR branch is already checked out in the main repo. Use Local, or switch the main repo off that branch before creating a worktree thread." >&2
  exit 1
fi
git fetch --quiet --no-tags -- "$remote" "refs/pull/$1/head" || exit $?
head=$(git rev-parse FETCH_HEAD) || exit 1
if git show-ref --verify --quiet "refs/heads/$local"; then
  current=$(git rev-parse "refs/heads/$local") || exit 1
  if git merge-base --is-ancestor "$current" "$head"; then
    if [ -z "$checkedOut" ]; then
      git branch --force "$local" "$head" >/dev/null && current=$head
    elif git -C "$checkedOut" merge --ff-only --quiet "$head" >/dev/null 2>&1; then
      current=$head
    fi
  fi
else
  git branch --no-track "$local" "$head" >/dev/null || exit $?
  current=$head
fi
if [ -z "$4" ] && git fetch --quiet --no-tags -- "$remote" "+refs/heads/$2:refs/remotes/$remote/$2" 2>/dev/null; then
  git branch --quiet --set-upstream-to="$remote/$2" "$local" >/dev/null 2>&1
fi
onHead=false
[ "$current" != "$head" ] || onHead=true
printf '%s\n%s\n%s' "$local" "$onHead" "$checkedOut"`;

function pullRequestLocalBranches(pullRequest: {
  readonly number: number;
  readonly headBranch: string;
}) {
  const fragment = sanitizeBranchFragment(pullRequest.headBranch);
  const suffix = fragment.length > 0 ? fragment : "head";
  return {
    preferred: `t3code/pr-${pullRequest.number}/${suffix}`,
    flat: `t3code-pr-${pullRequest.number}-${suffix.replaceAll("/", "-")}`,
  };
}

export async function checkoutPullRequest(
  exec: GitExec,
  input: { readonly cwd: string; readonly reference: string; readonly mode: "local" | "worktree" },
  worktreesRoot: string,
): Promise<GitPreparePullRequestThreadResult> {
  if (input.mode === "worktree") {
    const { pullRequest, isCrossRepository } = await viewPullRequest(
      exec,
      input.cwd,
      input.reference,
    );
    const names = isCrossRepository
      ? pullRequestLocalBranches(pullRequest)
      : { preferred: pullRequest.headBranch, flat: "" };
    const prepared = await runScript(
      exec,
      "checkout-pull-request",
      input.cwd,
      PULL_REQUEST_BRANCH_SCRIPT,
      [String(pullRequest.number), pullRequest.headBranch, names.preferred, names.flat],
      300,
    );
    const [branch = "", onHead = "", checkedOut = ""] = prepared.split("\n");
    const worktreePath =
      checkedOut.length > 0
        ? checkedOut
        : (await createGitWorktree(exec, { cwd: input.cwd, refName: branch }, worktreesRoot))
            .worktree.path;
    return { pullRequest, branch, worktreePath, isOnPullRequestHead: onHead === "true" };
  }
  const { pullRequest } = await resolvePullRequest(exec, input.cwd, input.reference);
  const branch = await runScript(exec, "checkout-pull-request", input.cwd, CHECKOUT_SCRIPT, [
    String(pullRequest.number),
  ]);
  return {
    pullRequest,
    branch: branch.trim() || pullRequest.headBranch,
    worktreePath: null,
    isOnPullRequestHead: true,
  };
}

async function runScript(
  exec: GitExec,
  operation: string,
  cwd: string,
  script: string,
  args: ReadonlyArray<string>,
  timeoutSeconds = 120,
): Promise<string> {
  const result = await exec({
    command: ["sh", "-c", script, "sh", ...args],
    cwd,
    env: GH_ENV,
    timeoutSeconds,
  });
  if (result.exitCode === 0) return result.stdout;
  throw new PaddockGitHubError({
    operation,
    failure: failureOf(result),
    detail: failureDetail(result),
  });
}

const PUBLISH_SCRIPT = `top=$(git rev-parse --show-toplevel) || exit 1
cd "$top" || exit 1
if git remote | grep -Fqx -- "$3"; then echo "remote $3 already exists" >&2; exit 1; fi
gh repo create "$2" --source . --remote "$3" -- "$1" >/dev/null || exit $?
info=$(gh repo view --json nameWithOwner,url,sshUrl --jq '.nameWithOwner, .url, .sshUrl' -- "$1") || exit $?
printf '%s\\n' "$info"
url=$(printf '%s\\n' "$info" | sed -n 2p)
git remote set-url "$3" "$url.git" || exit $?
branch=$(git symbolic-ref --quiet --short HEAD || true)
printf '%s\\n' "$branch"
if [ -n "$branch" ] && git rev-parse --verify --quiet HEAD >/dev/null && git push --quiet --set-upstream "$3" "$branch" >/dev/null; then
  echo pushed
else
  echo remote_added
fi
git remote get-url "$3"`;

export async function publishRepository(
  exec: GitExec,
  input: SourceControlPublishRepositoryInput,
): Promise<SourceControlPublishRepositoryResult> {
  if (input.provider !== "github") {
    throw new PaddockGitHubError({
      operation: "publish-repository",
      failure: "unsupported",
      detail: "Only GitHub repositories can be published.",
    });
  }
  const remoteName = input.remoteName ?? "origin";
  const stdout = await runScript(
    exec,
    "publish-repository",
    input.cwd,
    PUBLISH_SCRIPT,
    [input.repository, input.visibility === "public" ? "--public" : "--private", remoteName],
    180,
  );
  const [nameWithOwner = "", url = "", sshUrl = "", branch = "", status = "", remoteUrl = ""] =
    stdout.split("\n").map((line) => line.trim());
  if (nameWithOwner === "" || url === "" || remoteUrl === "") {
    throw new PaddockGitHubError({
      operation: "publish-repository",
      failure: "invalid_response",
      detail: "gh did not report the published repository.",
    });
  }
  return {
    repository: { provider: input.provider, nameWithOwner, url, sshUrl },
    remoteName,
    remoteUrl,
    branch: branch || "HEAD",
    status: status === "pushed" ? "pushed" : "remote_added",
  };
}
