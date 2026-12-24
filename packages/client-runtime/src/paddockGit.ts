import type { ExecRequest, ExecResult } from "@paddockai/client";
import {
  GitCommandError,
  type GitActionProgressPhase,
  type GitRunStackedActionResult,
  type GitStackedAction,
  type ReviewBranchCommitsInput,
  type ReviewBranchCommitsResult,
  type ReviewDiffChangeType,
  type ReviewDiffFileContentsInput,
  type ReviewDiffFileContentsResult,
  type ReviewDiffFileStat,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewResult,
  type ReviewDiffPreviewSource,
  type VcsBranchStatus,
  type VcsCreateRefInput,
  type VcsCreateRefResult,
  type VcsCreateWorktreeResult,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type VcsPullResult,
  type VcsRef,
  type VcsRefreshStatusResult,
  type VcsSwitchRefResult,
} from "@t3tools/contracts";
import {
  GIT_ENV,
  gitFailureReason,
  GitPushEvent,
  type GitPushRequest,
} from "@t3tools/padcode-api/contract/git";
import { buildTemporaryWorktreeBranchName } from "@t3tools/shared/git";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mFallback, msg } from "gt-i18n";

import { agentFolderPath, agentSandboxPath } from "./agentFiles.ts";

export type GitExec = (request: ExecRequest) => Promise<ExecResult>;

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const SECTION = "\u0001";
const NOT_A_REPOSITORY_EXIT = 3;
const LIST_REFS_DEFAULT_LIMIT = 100;
const BRANCH_COMMITS_LIMIT = 50;
const DIFF_ARGS = [
  "-c",
  "diff.suppressBlankEmpty=false",
  "diff",
  "--find-renames",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--submodule=short",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

const UNTRACKED_INDEX = `idx=$(mktemp) || exit 1
trap 'rm -f "$idx"' EXIT
gitIndex=$(git rev-parse --git-path index) || exit 1
if [ -f "$gitIndex" ]; then cp "$gitIndex" "$idx" || exit 1; else rm -f "$idx"; fi
GIT_INDEX_FILE=$idx git add --intent-to-add -- :/ >/dev/null 2>&1 || true
export GIT_INDEX_FILE=$idx`;

const HEAD_OR_EMPTY = `if git rev-parse --verify --quiet HEAD >/dev/null; then head=HEAD; else head=${EMPTY_TREE}; fi`;

const REPO_ROOT = `top=$(git rev-parse --show-toplevel 2>/dev/null) || exit ${NOT_A_REPOSITORY_EXIT}
cd "$top" || exit 1`;

const PRIMARY_REMOTE = `primary=$(git remote | grep -qx origin && echo origin || git remote | head -n 1)`;

const DEFAULT_BASE = `remoteDefault=$(git symbolic-ref --quiet --short "refs/remotes/$primary/HEAD" 2>/dev/null || true)
if [ -z "$base" ]; then
  if [ -n "$remoteDefault" ] && [ "$remoteDefault" != "$primary/$branch" ]; then base=$remoteDefault
  else
    for candidate in main master; do
      if [ "$candidate" != "$branch" ] && git show-ref --verify --quiet "refs/heads/$candidate"; then base=$candidate; break; fi
    done
  fi
fi`;

const STATUS_SCRIPT = `${REPO_ROOT}
${PRIMARY_REMOTE}
branch=$(git symbolic-ref --quiet --short HEAD || true)
base=
${DEFAULT_BASE}
printf '%s${SECTION}' "$top"
git status --porcelain=v2 --branch -z --untracked-files=all || exit 1
printf '${SECTION}'
${HEAD_OR_EMPTY}
${UNTRACKED_INDEX}
git diff --numstat -z --no-renames "$head" -- || exit 1
printf '${SECTION}%s${SECTION}%s${SECTION}' "$primary" "$remoteDefault"
if [ -n "$remoteDefault" ] && [ "$head" = HEAD ]; then git rev-list --count "$remoteDefault..HEAD" 2>/dev/null || true; fi
printf '${SECTION}'
mergeBase=
if [ -n "$base" ] && [ "$head" = HEAD ]; then mergeBase=$(git merge-base --end-of-options "$base" HEAD 2>/dev/null || true); fi
if [ -n "$mergeBase" ]; then
  printf '%s${SECTION}' "$base"
  git diff --numstat -z --no-renames "$mergeBase" -- || exit 1
fi`;

const FETCH_SCRIPT = `git rev-parse --git-dir >/dev/null 2>&1 || exit ${NOT_A_REPOSITORY_EXIT}
${PRIMARY_REMOTE}
[ -n "$primary" ] || exit 0
before=$(git for-each-ref --format='%(refname) %(objectname)' "refs/remotes/$primary" | cksum)
git fetch --quiet --prune "$primary" >/dev/null 2>&1 || exit 0
after=$(git for-each-ref --format='%(refname) %(objectname)' "refs/remotes/$primary" | cksum)
[ "$before" = "$after" ] || echo moved`;

const REPOSITORY_SCRIPT = `top=$(git rev-parse --show-toplevel 2>/dev/null) || exit ${NOT_A_REPOSITORY_EXIT}
name=$(git remote | grep -qx upstream && echo upstream || { git remote | grep -qx origin && echo origin; } || git remote | sort | head -n 1)
printf '%s${SECTION}%s${SECTION}' "$top" "$name"
[ -z "$name" ] || git remote get-url "$name"
printf '${SECTION}'
[ "$name" = origin ] || git remote get-url origin 2>/dev/null
true`;

const BRANCH_SCRIPT = `git rev-parse --git-dir >/dev/null 2>&1 || exit ${NOT_A_REPOSITORY_EXIT}
git symbolic-ref --quiet --short HEAD || true`;

const LIST_REFS_SCRIPT = `prefix=$(git rev-parse --show-prefix 2>/dev/null) || exit ${NOT_A_REPOSITORY_EXIT}
${REPO_ROOT}
${PRIMARY_REMOTE}
printf '%s${SECTION}%s${SECTION}%s${SECTION}' "$top" "$prefix" "$primary"
git symbolic-ref --quiet --short "refs/remotes/$primary/HEAD" 2>/dev/null || true
printf '${SECTION}'
git for-each-ref --format='%(refname)%00%(HEAD)%00%(upstream)%00%(worktreepath)' refs/heads refs/remotes`;

const SWITCH_REF_SCRIPT = `if git show-ref --verify --quiet "refs/heads/$1"; then
  git switch --quiet -- "$1" || exit $?
elif git show-ref --verify --quiet "refs/remotes/$1"; then
  local=\${1#*/}
  if git show-ref --verify --quiet "refs/heads/$local"; then git switch --quiet -- "$local" || exit $?
  else git switch --quiet --create "$local" --track "$1" || exit $?; fi
else
  git switch --quiet -- "$1" || exit $?
fi
git symbolic-ref --quiet --short HEAD || true`;

const PULL_SCRIPT = `before=$(git rev-parse --verify --quiet HEAD)
git pull --ff-only --quiet || exit $?
after=$(git rev-parse --verify --quiet HEAD)
printf '%s${SECTION}%s${SECTION}' "$before" "$after"
git symbolic-ref --quiet --short HEAD || true
printf '${SECTION}'
git rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null || true`;

const DIFF_WITH_UNTRACKED_SCRIPT = `${UNTRACKED_INDEX}
git "$@"`;

const READ_WORKING_FILE_SCRIPT = `${REPO_ROOT}
cat -- "$1"`;

const MERGE_BASE_SCRIPT = `${REPO_ROOT}
${PRIMARY_REMOTE}
branch=$(git symbolic-ref --quiet --short HEAD || true)
base=$1
${DEFAULT_BASE}
printf '%s${SECTION}%s${SECTION}' "$branch" "$base"
if [ -n "$base" ]; then git merge-base --end-of-options "$base" HEAD 2>/dev/null || true; fi`;

const WORKTREE_ADD_SCRIPT = `top=$(git rev-parse --show-toplevel 2>/dev/null) || exit ${NOT_A_REPOSITORY_EXIT}
${PRIMARY_REMOTE}
ref=$1 new=$2 base=$4 path=$5 prefix=$7
if [ -z "$ref" ]; then
  ref=$(git symbolic-ref --quiet --short "refs/remotes/$primary/HEAD" 2>/dev/null || true)
  if [ -n "$ref" ] && [ -n "$9" ]; then ref=\${ref#"$primary/"}; fi
  if [ -z "$ref" ]; then
    for candidate in main master; do
      if git show-ref --verify --quiet "refs/heads/$candidate"; then ref=$candidate; break; fi
    done
  fi
  [ -n "$ref" ] || ref=HEAD
  [ -z "$new" ] || [ -n "$base" ] || base=$ref
fi
if [ -n "$new" ] && git show-ref --verify --quiet "refs/heads/\${new%%/*}"; then new=$3 prefix=$8; fi
if [ -n "$9" ] && [ -n "$primary" ] && [ "$ref" != HEAD ] && ! git show-ref --verify --quiet "refs/remotes/$ref"; then
  git fetch --quiet --no-tags -- "$primary" "+refs/heads/$ref:refs/remotes/$primary/$ref" || exit $?
  ref=$primary/$ref
fi
localBase=
if [ -z "$9" ]; then
  case "$(git rev-parse --symbolic-full-name --verify --end-of-options "$ref" 2>/dev/null)" in
    refs/heads/*) localBase=1 ;;
  esac
fi
target=\${new:-$ref}
if [ -z "$path" ]; then
  common=$(cd "$(git rev-parse --git-common-dir)" && pwd -P) || exit 1
  hash=$(printf '%s\\000%s' "$common" "$target" | sha256sum | cut -c1-16) || exit 1
  stem="$6/$(basename "$top")/$prefix-$hash"
  path=$stem
  n=2
  while [ -e "$path" ]; do path="$stem-$n"; n=$((n + 1)); done
fi
if [ -n "$new" ]; then
  git branch --no-track -- "$new" "$ref" >/dev/null || exit $?
  [ -z "$base" ] || git config "branch.$new.t3-merge-base" "$base" || {
    code=$?
    git branch -D -- "$new" >/dev/null 2>&1
    exit $code
  }
fi
git worktree add --quiet -- "$path" "$target" >/dev/null || {
  code=$?
  [ -z "$new" ] || git branch -D -- "$new" >/dev/null 2>&1
  exit $code
}
printf '%s${SECTION}%s${SECTION}%s' "$path" "$target" "$localBase"`;

export const PaddockGitFailure = Schema.Literals([
  "not_a_repository",
  "checkout_moved",
  "detached_head",
  "feature_branch_needs_commit",
  "no_remote",
  "pull_request_missing",
  "invalid_commit",
  "no_common_commit",
  "diff_unavailable",
]);
export type PaddockGitFailure = typeof PaddockGitFailure.Type;

export class PaddockGitError extends Schema.TaggedError<PaddockGitError>()("PaddockGitError", {
  operation: Schema.String,
  cwd: Schema.String,
  failure: PaddockGitFailure,
  ref: Schema.optional(Schema.String),
}) {
  override get message(): string {
    switch (this.failure) {
      case "not_a_repository":
        return "This folder is not a Git repository.";
      case "checkout_moved":
        return `${this.ref ?? "The branch"} is no longer checked out. Nothing was changed.`;
      case "detached_head":
        return "Cannot push or open a pull request from a detached HEAD.";
      case "feature_branch_needs_commit":
        return "A feature branch can only be created by a commit action.";
      case "no_remote":
        return "This repository has no remote to push to.";
      case "pull_request_missing":
        return "The pull request was not found after creating it.";
      case "invalid_commit":
        return "The selected commit could not be read.";
      case "no_common_commit":
        return `Could not find a common commit between '${this.ref ?? "the base"}' and HEAD.`;
      case "diff_unavailable":
        return "Diff no longer available. Refresh the comparison.";
    }
  }
}

const failure = (operation: string, cwd: string, kind: PaddockGitFailure, ref?: string) =>
  new PaddockGitError({ operation, cwd, failure: kind, ...(ref === undefined ? {} : { ref }) });

function gitFailureDetail(result: ExecResult): string {
  const lines = result.stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("hint:"));
  const detail = lines.slice(-3).join(" ").slice(0, 500);
  return detail.length > 0 ? detail : (result.signal ?? String(result.exitCode));
}

function commandError(
  operation: string,
  cwd: string,
  command: string,
  result: ExecResult,
): GitCommandError {
  const reason = gitFailureReason(result.stderr);
  return new GitCommandError({
    operation,
    command,
    cwd,
    ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
    ...(reason === undefined ? {} : { reason }),
    detail: gitFailureDetail(result),
  });
}

interface RunOptions {
  readonly stdin?: string;
  readonly timeoutSeconds?: number;
  readonly allowExitCodes?: ReadonlyArray<number>;
}

async function run(
  exec: GitExec,
  operation: string,
  cwd: string,
  command: ReadonlyArray<string>,
  options: RunOptions = {},
): Promise<ExecResult> {
  const result = await exec({
    command: [...command],
    cwd,
    env: GIT_ENV,
    ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    ...(options.timeoutSeconds === undefined ? {} : { timeoutSeconds: options.timeoutSeconds }),
  });
  if (result.exitCode === 0 || options.allowExitCodes?.includes(result.exitCode ?? -1)) {
    return result;
  }
  const label = command[0] === "sh" ? `git ${operation}` : command.slice(0, 2).join(" ");
  throw commandError(operation, cwd, label, result);
}

const runGit = (
  exec: GitExec,
  operation: string,
  cwd: string,
  args: ReadonlyArray<string>,
  options?: RunOptions,
) => run(exec, operation, cwd, ["git", ...args], options);

const runScript = (
  exec: GitExec,
  operation: string,
  cwd: string,
  script: string,
  args: ReadonlyArray<string>,
  options?: RunOptions,
) => run(exec, operation, cwd, ["sh", "-c", script, "sh", ...args], options);

function splitNul(value: string): string[] {
  const fields = value.split("\0");
  if (fields.at(-1) === "") fields.pop();
  return fields;
}

function firstLine(value: string): string {
  return value.split("\n", 1)[0]!.trim();
}

interface NumstatFile {
  readonly path: string;
  readonly insertions: number;
  readonly deletions: number;
}

function parseNumstat(stdout: string): NumstatFile[] {
  return splitNul(stdout).flatMap((record) => {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(record);
    if (!match) return [];
    return [
      {
        path: match[3]!,
        insertions: match[1] === "-" ? 0 : Number(match[1]),
        deletions: match[2] === "-" ? 0 : Number(match[2]),
      },
    ];
  });
}

interface PorcelainStatus {
  readonly refName: string | null;
  readonly upstream: string | null;
  readonly ahead: number;
  readonly behind: number;
  readonly hasChanges: boolean;
}

function parsePorcelainV2(stdout: string): PorcelainStatus {
  let refName: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  let hasChanges = false;
  const records = splitNul(stdout);
  for (let index = 0; index < records.length; index++) {
    const record = records[index]!;
    if (record.startsWith("# branch.head ")) {
      const head = record.slice("# branch.head ".length);
      refName = head === "(detached)" ? null : head;
    } else if (record.startsWith("# branch.upstream ")) {
      upstream = record.slice("# branch.upstream ".length);
    } else if (record.startsWith("# branch.ab ")) {
      const match = /^# branch\.ab \+(\d+) -(\d+)$/.exec(record);
      if (match) {
        ahead = Number(match[1]);
        behind = Number(match[2]);
      }
    } else if (/^[12u?] /.test(record)) {
      hasChanges = true;
      if (record.startsWith("2 ")) index++;
    }
  }
  return { refName, upstream, ahead, behind, hasChanges };
}

function shortDefaultBranch(remoteDefault: string, primary: string): string | null {
  const prefix = `${primary}/`;
  return remoteDefault.startsWith(prefix) ? remoteDefault.slice(prefix.length) : null;
}

function isDefaultBranch(refName: string | null, defaultBranch: string | null): boolean {
  if (refName === null) return false;
  return defaultBranch === null
    ? refName === "main" || refName === "master"
    : refName === defaultBranch;
}

const NOT_A_REPOSITORY_STATUS: VcsRefreshStatusResult = {
  isRepo: false,
  hasPrimaryRemote: false,
  isDefaultRef: false,
  refName: null,
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
};

export async function readGitStatus(exec: GitExec, cwd: string): Promise<VcsRefreshStatusResult> {
  const result = await runScript(exec, "status", cwd, STATUS_SCRIPT, [], {
    allowExitCodes: [NOT_A_REPOSITORY_EXIT],
  });
  if (result.exitCode === NOT_A_REPOSITORY_EXIT) return NOT_A_REPOSITORY_STATUS;
  const [
    rootPath = "",
    porcelain = "",
    numstat = "",
    primary = "",
    remoteDefault = "",
    aheadOfDefault = "",
    branchBase = "",
    branchNumstat,
  ] = result.stdout.split(SECTION);
  const status = parsePorcelainV2(porcelain);
  const files = parseNumstat(numstat);
  const defaultBranch = shortDefaultBranch(remoteDefault, primary);
  const branchFiles = branchNumstat === undefined ? null : parseNumstat(branchNumstat);
  return {
    isRepo: true,
    hasPrimaryRemote: primary.length > 0,
    isDefaultRef: isDefaultBranch(status.refName, defaultBranch),
    refName: status.refName,
    hasWorkingTreeChanges: status.hasChanges,
    workingTree: {
      ...(rootPath.length > 0 ? { rootPath } : {}),
      files,
      insertions: files.reduce((sum, file) => sum + file.insertions, 0),
      deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    },
    ...(branchFiles === null
      ? {}
      : {
          branchChanges: {
            baseRef: branchBase,
            insertions: branchFiles.reduce((sum, file) => sum + file.insertions, 0),
            deletions: branchFiles.reduce((sum, file) => sum + file.deletions, 0),
          },
        }),
    hasUpstream: status.upstream !== null,
    aheadCount: status.ahead,
    behindCount: status.behind,
    ...(aheadOfDefault.trim().length > 0 ? { aheadOfDefaultCount: Number(aheadOfDefault) } : {}),
    pr: null,
  };
}

export async function fetchGitRemote(exec: GitExec, cwd: string): Promise<boolean> {
  const result = await runScript(exec, "fetch", cwd, FETCH_SCRIPT, [], {
    allowExitCodes: [NOT_A_REPOSITORY_EXIT],
    timeoutSeconds: 120,
  });
  return result.stdout.trim() === "moved";
}

export interface GitRepositoryRemote {
  readonly root: string;
  readonly remote: { readonly name: string; readonly url: string } | null;
  readonly originUrl: string | null;
}

export async function readGitRepositoryRemote(
  exec: GitExec,
  cwd: string,
): Promise<GitRepositoryRemote | null> {
  const result = await runScript(exec, "repository", cwd, REPOSITORY_SCRIPT, [], {
    allowExitCodes: [NOT_A_REPOSITORY_EXIT],
  });
  if (result.exitCode === NOT_A_REPOSITORY_EXIT) return null;
  const [root = "", name = "", url = "", origin = ""] = result.stdout.split(SECTION);
  return {
    root,
    remote: name !== "" && url.trim() !== "" ? { name, url: url.trim() } : null,
    originUrl: origin.trim() === "" ? null : origin.trim(),
  };
}

export async function readGitBranch(exec: GitExec, cwd: string): Promise<VcsBranchStatus> {
  const result = await runScript(exec, "branch", cwd, BRANCH_SCRIPT, [], {
    allowExitCodes: [NOT_A_REPOSITORY_EXIT],
  });
  if (result.exitCode === NOT_A_REPOSITORY_EXIT) return { refName: null, isRepo: false };
  const refName = firstLine(result.stdout);
  return { refName: refName.length > 0 ? refName : null, isRepo: true };
}

interface RefRecord {
  readonly ref: VcsRef & { readonly localName: string };
}

function parseRefs(
  stdout: string,
  context: {
    readonly top: string;
    readonly primary: string;
    readonly defaultBranch: string | null;
  },
): RefRecord[] {
  return stdout.split("\n").flatMap((line): RefRecord[] => {
    const [fullName = "", head = "", upstream = "", worktreePath = ""] = line.split("\0");
    if (fullName.startsWith("refs/heads/")) {
      const name = fullName.slice("refs/heads/".length);
      const current = head === "*";
      return [
        {
          ref: {
            name,
            localName: name,
            isRemote: false,
            ...(upstream.length > 0 ? { upstreamRef: upstream } : {}),
            current,
            isDefault: isDefaultBranch(name, context.defaultBranch),
            worktreePath: current
              ? context.top
              : worktreePath.length > 0 && worktreePath !== context.top
                ? worktreePath
                : null,
          },
        },
      ];
    }
    if (fullName.startsWith("refs/remotes/")) {
      const name = fullName.slice("refs/remotes/".length);
      const slash = name.indexOf("/");
      if (slash <= 0 || name.endsWith("/HEAD")) return [];
      const remoteName = name.slice(0, slash);
      const localName = name.slice(slash + 1);
      return [
        {
          ref: {
            name,
            localName,
            isRemote: true,
            remoteName,
            upstreamRef: fullName,
            current: false,
            isDefault:
              remoteName === context.primary && localName === (context.defaultBranch ?? ""),
            worktreePath: null,
          },
        },
      ];
    }
    return [];
  });
}

export async function listGitRefs(
  exec: GitExec,
  input: VcsListRefsInput,
): Promise<VcsListRefsResult> {
  const result = await runScript(exec, "listRefs", input.cwd, LIST_REFS_SCRIPT, [], {
    allowExitCodes: [NOT_A_REPOSITORY_EXIT],
  });
  if (result.exitCode === NOT_A_REPOSITORY_EXIT) {
    return { refs: [], isRepo: false, hasPrimaryRemote: false, nextCursor: null, totalCount: 0 };
  }
  const [top = "", prefix = "", primary = "", remoteDefault = "", refsOutput = ""] =
    result.stdout.split(SECTION);
  const defaultBranch = shortDefaultBranch(firstLine(remoteDefault), primary);
  const records = parseRefs(refsOutput, { top, primary, defaultBranch });
  const local = records.filter((record) => !record.ref.isRemote).map((record) => record.ref);
  const localNames = new Set(local.map((ref) => ref.name));
  const remote = records
    .filter((record) => record.ref.isRemote)
    .map((record) => record.ref)
    .filter(
      (ref) =>
        input.includeMatchingRemoteRefs ||
        input.refKind === "remote" ||
        !localNames.has(ref.localName),
    );
  const priority = (ref: VcsRef) => (ref.current ? 0 : ref.isDefault ? 1 : 2);
  const sorted = [...local, ...remote].sort((left, right) => priority(left) - priority(right));
  const ofKind =
    input.refKind === "local"
      ? sorted.filter((ref) => !ref.isRemote)
      : input.refKind === "remote"
        ? sorted.filter((ref) => ref.isRemote)
        : sorted;
  const query = input.query?.toLowerCase();
  const matching =
    query === undefined ? ofKind : ofKind.filter((ref) => ref.name.toLowerCase().includes(query));
  const cursor = input.cursor ?? 0;
  const limit = input.limit ?? LIST_REFS_DEFAULT_LIMIT;
  const page = matching.slice(cursor, cursor + limit);
  return {
    isAtRepositoryRoot: prefix.length === 0,
    refs: page.map(({ localName: _localName, ...ref }) => ref),
    isRepo: true,
    hasPrimaryRemote: primary.length > 0,
    nextCursor: cursor + page.length < matching.length ? cursor + page.length : null,
    totalCount: matching.length,
  };
}

export async function switchGitRef(
  exec: GitExec,
  input: { readonly cwd: string; readonly refName: string },
): Promise<VcsSwitchRefResult> {
  const result = await runScript(exec, "switchRef", input.cwd, SWITCH_REF_SCRIPT, [input.refName]);
  const refName = firstLine(result.stdout);
  return { refName: refName.length > 0 ? refName : null };
}

export async function createGitRef(
  exec: GitExec,
  input: VcsCreateRefInput,
): Promise<VcsCreateRefResult> {
  await runGit(
    exec,
    "createRef",
    input.cwd,
    input.switchRef
      ? ["switch", "--quiet", "--create", input.refName]
      : ["branch", "--end-of-options", input.refName],
  );
  return { refName: input.refName };
}

const WORKTREE_DIRECTORY_PREFIX_BYTES = 23;

function relativeFolder(from: string, to: string): string {
  const fromParts = agentFolderPath(from)
    .split("/")
    .filter((part) => part !== "");
  const toParts = agentFolderPath(to)
    .split("/")
    .filter((part) => part !== "");
  let common = 0;
  while (common < fromParts.length && fromParts[common] === toParts[common]) common++;
  const parts = [...fromParts.slice(common).map(() => ".."), ...toParts.slice(common)];
  return parts.length === 0 ? "." : parts.join("/");
}
const utf8 = new TextEncoder();

function worktreeDirectoryPrefix(branch: string): string {
  let prefix = "";
  for (const character of branch.replaceAll("/", "-")) {
    if (utf8.encode(prefix + character).length > WORKTREE_DIRECTORY_PREFIX_BYTES) break;
    prefix += character;
  }
  return prefix;
}

export function temporaryWorktreeBranchName(): string {
  return buildTemporaryWorktreeBranchName((byteLength) =>
    Array.from({ length: byteLength }, () =>
      // @effect-diagnostics-next-line globalRandom:off - Plain async code outside an Effect runtime.
      Math.floor(Math.random() * 256)
        .toString(16)
        .padStart(2, "0"),
    ).join(""),
  );
}

export interface GitCreateWorktreeInput {
  readonly cwd: string;
  readonly refName: string;
  readonly newRefName?: string | undefined;
  readonly baseRefName?: string | undefined;
  readonly startFromRemote?: boolean | undefined;
  readonly path?: string | null | undefined;
}

/**
 * Adds a worktree under `<worktreesRoot>/<repository>/<branch>-<hash>`, creating `newRefName`
 * first when given (flattened to `a-b` when a branch named like its first segment exists).
 */
export async function createGitWorktree(
  exec: GitExec,
  input: GitCreateWorktreeInput,
  worktreesRoot: string,
): Promise<VcsCreateWorktreeResult & { readonly localBase: boolean }> {
  const newRefName = input.newRefName ?? "";
  const flatRefName = newRefName.replaceAll("/", "-");
  const result = await runScript(
    exec,
    "createWorktree",
    input.cwd,
    WORKTREE_ADD_SCRIPT,
    [
      input.refName,
      newRefName,
      flatRefName,
      input.baseRefName ?? "",
      input.path ?? "",
      relativeFolder(input.cwd, worktreesRoot),
      worktreeDirectoryPrefix(newRefName || input.refName),
      worktreeDirectoryPrefix(flatRefName),
      input.startFromRemote ? "1" : "",
    ],
    { timeoutSeconds: 600 },
  );
  const [path = "", refName = "", localBase] = result.stdout.split(SECTION);
  return {
    localBase: localBase === "1",
    worktree: { path: agentFolderPath(agentSandboxPath(input.cwd, path)), refName },
  };
}

export async function removeGitWorktree(
  exec: GitExec,
  input: { readonly cwd: string; readonly path: string; readonly force?: boolean | undefined },
): Promise<void> {
  await runGit(exec, "removeWorktree", input.cwd, [
    "worktree",
    "remove",
    ...(input.force ? ["--force"] : []),
    "--",
    relativeFolder(input.cwd, input.path),
  ]);
}

export async function discardGitWorktree(
  exec: GitExec,
  input: { readonly cwd: string; readonly path: string; readonly branch: string },
): Promise<void> {
  await removeGitWorktree(exec, { cwd: input.cwd, path: input.path, force: true });
  await runGit(exec, "discardWorktree", input.cwd, ["branch", "-D", "--", input.branch]);
}

export async function initGitRepository(exec: GitExec, cwd: string): Promise<void> {
  await runGit(exec, "init", cwd, ["init", "--quiet"]);
}

export async function pullGit(exec: GitExec, cwd: string): Promise<VcsPullResult> {
  const result = await runScript(exec, "pull", cwd, PULL_SCRIPT, [], { timeoutSeconds: 300 });
  const [before = "", after = "", refName = "", upstream = ""] = result.stdout.split(SECTION);
  const upstreamRef = firstLine(upstream);
  return {
    status: before.trim() === after.trim() ? "skipped_up_to_date" : "pulled",
    refName: firstLine(refName),
    upstreamRef: upstreamRef.length > 0 ? upstreamRef : null,
  };
}

export interface GitStackedActionInput {
  readonly cwd: string;
  readonly action: GitStackedAction;
  readonly commitMessage?: string;
  readonly featureBranch?: boolean;
  readonly expectedBranch?: string;
  readonly filePaths?: ReadonlyArray<string>;
  readonly identity?: { readonly name: string; readonly email: string };
}

export interface GitStackedActionProgress {
  readonly started: (phases: ReadonlyArray<GitActionProgressPhase>) => void;
  readonly phase: (phase: GitActionProgressPhase, label: string) => void;
}

const COMMIT_ACTIONS: ReadonlySet<GitStackedAction> = new Set([
  "commit",
  "commit_push",
  "commit_push_pr",
]);

function defaultCommitSubject(paths: ReadonlyArray<string>): string {
  const subject =
    paths.length === 1 ? paths[0]!.slice(paths[0]!.lastIndexOf("/") + 1) : `${paths.length} files`;
  // oxlint-disable-next-line t3code/no-untranslated-copy -- commit message written into the repository
  return `Update ${subject}`;
}

function featureBranchName(subject: string): string {
  const slug = subject
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  // @effect-diagnostics-next-line globalRandom:off - Plain async code outside an Effect runtime.
  const suffix = Math.random().toString(36).slice(2, 8);
  return `padcode/${slug.length > 0 ? `${slug}-` : ""}${suffix}`;
}

const PullRequestView = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  url: Schema.String,
  baseRefName: Schema.String,
  headRefName: Schema.String,
  state: Schema.String,
});
const decodePullRequestView = Schema.decodeUnknownSync(PullRequestView);

async function viewPullRequest(
  exec: GitExec,
  cwd: string,
  branch: string,
): Promise<typeof PullRequestView.Type | null> {
  const command = [
    "gh",
    "pr",
    "view",
    branch,
    "--json",
    "number,title,url,baseRefName,headRefName,state",
  ];
  const result = await run(exec, "pr", cwd, command, { allowExitCodes: [1] });
  if (result.exitCode !== 0) {
    if (/no (open )?pull requests? found/i.test(result.stderr)) return null;
    throw commandError("pr", cwd, "gh pr", result);
  }
  const view = decodePullRequestView(JSON.parse(result.stdout));
  return view.state === "OPEN" ? view : null;
}

const decodePushEvent = Schema.decodeUnknownOption(Schema.fromJsonString(GitPushEvent));

export async function readGitPush(
  response: Response,
  cwd: string,
  signal: AbortSignal,
  hook: (event: Exclude<GitPushEvent, { kind: "exit" }>) => void,
): Promise<void> {
  const base = { operation: "push", cwd, command: "git push" };
  const incomplete = () =>
    new GitCommandError({ ...base, detail: "Git push ended without an exit status." });
  const reader = response.body?.getReader();
  if (!reader) throw incomplete();
  const decoder = new TextDecoder();
  let pending = "";
  let hookFailure: number | null = null;
  try {
    for (;;) {
      const { done, value } = await reader.read().catch(() => {
        throw incomplete();
      });
      if (done) throw incomplete();
      const lines = (pending + decoder.decode(value, { stream: true })).split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        signal.throwIfAborted();
        const decoded = decodePushEvent(line);
        if (Option.isNone(decoded)) throw incomplete();
        const event = decoded.value;
        if (event.kind !== "exit") {
          if (event.kind === "hook_finished" && event.exitCode !== 0) hookFailure = event.exitCode;
          hook(event);
          continue;
        }
        if (event.exitCode === 0) return;
        throw new GitCommandError({
          ...base,
          ...(event.exitCode === null ? {} : { exitCode: event.exitCode }),
          ...(hookFailure === null && event.reason ? { reason: event.reason } : {}),
          detail:
            hookFailure !== null
              ? `pre-push hook failed (exit ${hookFailure}).`
              : event.exitCode === null
                ? (event.signal ?? "Git push was interrupted.")
                : `Exit code ${event.exitCode}.`,
        });
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export async function runGitStackedAction(
  {
    exec,
    push: runPush,
  }: { readonly exec: GitExec; readonly push: (input: GitPushRequest) => Promise<void> },
  input: GitStackedActionInput,
  progress: GitStackedActionProgress,
): Promise<GitRunStackedActionResult> {
  const { cwd, action } = input;
  const wantsCommit = COMMIT_ACTIONS.has(action);
  const wantsPr = action === "create_pr" || action === "commit_push_pr";
  if (input.featureBranch && !wantsCommit) {
    throw failure("runStackedAction", cwd, "feature_branch_needs_commit");
  }
  const initial = await readGitStatus(exec, cwd);
  if (!initial.isRepo) throw failure("runStackedAction", cwd, "not_a_repository");
  if (input.expectedBranch !== undefined && initial.refName !== input.expectedBranch) {
    throw failure("runStackedAction", cwd, "checkout_moved", input.expectedBranch);
  }
  const wantsPush =
    action === "push" ||
    action === "commit_push" ||
    action === "commit_push_pr" ||
    (action === "create_pr" && (!initial.hasUpstream || initial.aheadCount > 0));
  if (!input.featureBranch && (wantsPush || wantsPr) && initial.refName === null) {
    throw failure("runStackedAction", cwd, "detached_head");
  }
  progress.started([
    ...(input.featureBranch ? (["branch"] as const) : []),
    ...(wantsCommit ? (["commit"] as const) : []),
    ...(wantsPush ? (["push"] as const) : []),
    ...(wantsPr ? (["pr"] as const) : []),
  ]);

  const changedPaths =
    input.filePaths && input.filePaths.length > 0
      ? input.filePaths
      : initial.workingTree.files.map((file) => file.path);
  const message = input.commitMessage?.trim() || defaultCommitSubject(changedPaths);
  const subject = firstLine(message);

  let branch: GitRunStackedActionResult["branch"] = { status: "skipped_not_requested" };
  let currentBranch = initial.refName;
  if (input.featureBranch) {
    progress.phase("branch", mFallback(msg("Preparing feature branch...")));
    const name = featureBranchName(subject);
    await runGit(exec, "branch", cwd, ["switch", "--quiet", "--create", name]);
    branch = { status: "created", name };
    currentBranch = name;
  }

  let commit: GitRunStackedActionResult["commit"] = { status: "skipped_not_requested" };
  if (wantsCommit) {
    progress.phase("commit", mFallback(msg("Committing...")));
    const selected =
      input.filePaths && input.filePaths.length > 0
        ? ["--", ...input.filePaths.map((path) => `:(top,literal)${path}`)]
        : [];
    await runGit(exec, "commit", cwd, [
      "add",
      "--all",
      ...(selected.length > 0 ? selected : ["--", ":/"]),
    ]);
    const staged = await runGit(exec, "commit", cwd, ["diff", "--cached", "--quiet", ...selected], {
      allowExitCodes: [1],
    });
    if (staged.exitCode === 0) {
      commit = { status: "skipped_no_changes" };
    } else {
      const configured = await runGit(exec, "commit", cwd, ["config", "user.email"], {
        allowExitCodes: [1],
      });
      const identity =
        configured.exitCode === 1 && input.identity !== undefined
          ? ["-c", `user.name=${input.identity.name}`, "-c", `user.email=${input.identity.email}`]
          : [];
      await runGit(
        exec,
        "commit",
        cwd,
        [...identity, "commit", "--quiet", "--file=-", ...selected],
        {
          stdin: message,
        },
      );
      const sha = await runGit(exec, "commit", cwd, ["rev-parse", "HEAD"]);
      commit = { status: "created", commitSha: sha.stdout.trim(), subject };
    }
  }

  let push: GitRunStackedActionResult["push"] = { status: "skipped_not_requested" };
  if (wantsPush && currentBranch !== null) {
    progress.phase("push", mFallback(msg("Pushing...")));
    const status = await readGitStatus(exec, cwd);
    if (status.hasUpstream && status.aheadCount === 0 && !input.featureBranch) {
      push = { status: "skipped_up_to_date", branch: currentBranch };
    } else if (status.hasUpstream && !input.featureBranch) {
      await runPush({ cwd });
      push = { status: "pushed", branch: currentBranch };
    } else {
      const remotes = await runGit(exec, "push", cwd, ["remote"]);
      const names = remotes.stdout.split("\n").filter((name) => name.length > 0);
      const remote = names.includes("origin") ? "origin" : names[0];
      if (remote === undefined) throw failure("push", cwd, "no_remote");
      await runPush({ cwd, upstream: { remote, branch: currentBranch } });
      push = {
        status: "pushed",
        branch: currentBranch,
        upstreamBranch: `${remote}/${currentBranch}`,
        setUpstream: true,
      };
    }
  }

  let pr: GitRunStackedActionResult["pr"] = { status: "skipped_not_requested" };
  if (wantsPr && currentBranch !== null) {
    progress.phase("pr", mFallback(msg("Opening pull request...")));
    const existing = await viewPullRequest(exec, cwd, currentBranch);
    const view =
      existing ??
      (await (async () => {
        await run(exec, "pr", cwd, ["gh", "pr", "create", "--fill", "--head", currentBranch], {
          timeoutSeconds: 120,
        });
        return viewPullRequest(exec, cwd, currentBranch);
      })());
    if (view === null) throw failure("pr", cwd, "pull_request_missing");
    pr = {
      status: existing === null ? "created" : "opened_existing",
      url: view.url,
      number: view.number,
      baseBranch: view.baseRefName,
      headBranch: view.headRefName,
      title: view.title,
    };
  }

  const toast: GitRunStackedActionResult["toast"] =
    pr.url !== undefined && pr.number !== undefined
      ? {
          title: mFallback(msg`Pull request #${{ number: pr.number }}`),
          ...(pr.title === undefined ? {} : { description: pr.title }),
          cta: { kind: "open_pr", label: mFallback(msg("Open pull request")), url: pr.url },
        }
      : push.status === "pushed"
        ? {
            title: mFallback(msg`Pushed ${{ branch: push.branch ?? currentBranch ?? "HEAD" }}`),
            ...(commit.subject === undefined ? {} : { description: commit.subject }),
            cta: { kind: "none" },
          }
        : commit.status === "created"
          ? {
              title: mFallback(msg`Committed ${{ sha: commit.commitSha?.slice(0, 7) ?? "" }}`),
              ...(commit.subject === undefined ? {} : { description: commit.subject }),
              cta: { kind: "none" },
            }
          : commit.status === "skipped_no_changes"
            ? { title: mFallback(msg("Nothing to commit")), cta: { kind: "none" } }
            : { title: mFallback(msg("Up to date")), cta: { kind: "none" } };
  return { action, branch, commit, push, pr, toast };
}

function rawChangeType(status: string): ReviewDiffChangeType {
  switch (status[0]) {
    case "A":
      return "new";
    case "D":
      return "deleted";
    case "R":
      return status === "R100" ? "rename-pure" : "rename-changed";
    default:
      return "change";
  }
}

function parseReviewNumstat(stdout: string): ReviewDiffFileStat[] {
  const fields = stdout.split("\0");
  const changeTypes = new Map<string, ReviewDiffChangeType>();
  const files: ReviewDiffFileStat[] = [];
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]!;
    if (field.startsWith(":")) {
      const status = field.slice(field.lastIndexOf(" ") + 1);
      if (/^[RC]/.test(status)) index++;
      changeTypes.set(fields[++index]!, rawChangeType(status));
      continue;
    }
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(field);
    if (!match) continue;
    const previousPath = match[3] === "" ? fields[++index]! : null;
    const path = previousPath !== null ? fields[++index]! : match[3]!;
    const changeType = changeTypes.get(path);
    files.push({
      path,
      previousPath,
      ...(changeType === undefined ? {} : { changeType }),
      additions: match[1] === "-" ? 0 : Number(match[1]),
      deletions: match[2] === "-" ? 0 : Number(match[2]),
    });
  }
  return files;
}

function contentHash(value: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

interface ReviewBase {
  readonly branch: string | null;
  readonly baseRef: string | null;
  readonly mergeBase: string;
}

async function resolveReviewBase(
  exec: GitExec,
  cwd: string,
  baseRef: string | undefined,
): Promise<ReviewBase | null> {
  const result = await runScript(exec, "mergeBase", cwd, MERGE_BASE_SCRIPT, [baseRef ?? ""], {
    allowExitCodes: [NOT_A_REPOSITORY_EXIT],
  });
  if (result.exitCode === NOT_A_REPOSITORY_EXIT) return null;
  const [branch = "", base = "", mergeBase = ""] = result.stdout.split(SECTION);
  const resolvedMergeBase = firstLine(mergeBase);
  if (baseRef !== undefined && resolvedMergeBase.length === 0) {
    throw failure("mergeBase", cwd, "no_common_commit", baseRef);
  }
  return {
    branch: branch.length > 0 ? branch : null,
    baseRef: base.length > 0 && resolvedMergeBase.length > 0 ? base : null,
    mergeBase: resolvedMergeBase.length > 0 ? resolvedMergeBase : "HEAD",
  };
}

function pathspecs(file: ReviewDiffPreviewInput["file"]): string[] {
  if (file === undefined) return [];
  return [file.path, ...(file.previousPath ? [file.previousPath] : [])].map(
    (path) => `:(top,literal)${path}`,
  );
}

async function readDiff(
  exec: GitExec,
  cwd: string,
  input: {
    readonly from: string;
    readonly to?: string;
    readonly withUntracked: boolean;
    readonly ignoreWhitespace: boolean;
    readonly metadataOnly: boolean;
    readonly paths: ReadonlyArray<string>;
  },
): Promise<{
  readonly files: ReviewDiffFileStat[];
  readonly diff: string;
  readonly truncated: boolean;
}> {
  const diffArgs = [...DIFF_ARGS, ...(input.ignoreWhitespace ? ["--ignore-all-space"] : [])];
  const range = input.to === undefined ? [input.from] : [input.from, input.to];
  const runDiff = (args: ReadonlyArray<string>) =>
    input.withUntracked
      ? runScript(exec, "diff", cwd, DIFF_WITH_UNTRACKED_SCRIPT, args, { timeoutSeconds: 120 })
      : runGit(exec, "diff", cwd, args, { timeoutSeconds: 120 });
  const stat = await runDiff([
    ...diffArgs,
    "--raw",
    "--numstat",
    "-z",
    ...range,
    "--",
    ...input.paths,
  ]);
  const files = parseReviewNumstat(stat.stdout);
  if (input.metadataOnly || files.length === 0) return { files, diff: "", truncated: false };
  const patch = await runDiff([...diffArgs, "--patch", ...range, "--", ...input.paths]);
  return { files, diff: patch.stdout, truncated: patch.truncated };
}

export async function readGitDiffPreview(
  exec: GitExec,
  input: ReviewDiffPreviewInput,
): Promise<ReviewDiffPreviewResult> {
  const generatedAt = DateTime.nowUnsafe();
  const paths = pathspecs(input.file);
  const deferPatches = input.metadataOnly === true && input.file === undefined;
  const ignoreWhitespace = input.ignoreWhitespace === true;
  const sourceOf = (
    source: Omit<ReviewDiffPreviewSource, "diffHash" | "diff" | "truncated" | "files">,
    diff: Awaited<ReturnType<typeof readDiff>>,
  ): ReviewDiffPreviewSource => ({
    ...source,
    diff: diff.diff,
    files: diff.files,
    diffHash: contentHash(JSON.stringify([diff.diff, diff.files])),
    truncated: diff.truncated,
    ...(deferPatches ? { patchesDeferred: true } : {}),
  });

  if (input.commitSha !== undefined || input.file?.sourceKind === "commit") {
    if (input.commitSha === undefined) {
      throw failure("diffPreview", input.cwd, "invalid_commit");
    }
    const commit = await runGit(exec, "diffPreview", input.cwd, [
      "log",
      "-1",
      "--format=%H%x00%P%x00%s",
      "--end-of-options",
      input.commitSha,
    ]);
    const [sha = "", parents = "", subject = ""] = commit.stdout.trim().split("\0");
    const parent = parents.split(" ").find((value) => value.length > 0) ?? EMPTY_TREE;
    const diff = await readDiff(exec, input.cwd, {
      from: parent,
      to: sha,
      withUntracked: false,
      ignoreWhitespace,
      metadataOnly: deferPatches,
      paths,
    });
    return {
      cwd: input.cwd,
      generatedAt,
      sources: [
        sourceOf(
          {
            id: sha,
            kind: "commit",
            title: mFallback(msg`Commit ${{ sha: sha.slice(0, 7) }}`),
            ...(subject.trim().length > 0 ? { commitSubject: subject.trim() } : {}),
            baseRef: parent,
            headRef: sha,
          },
          diff,
        ),
      ],
    };
  }

  const sourceKind = input.file?.sourceKind ?? input.sourceKind;
  const wantsWorkingTree = sourceKind === undefined || sourceKind === "working-tree";
  const wantsBranchRange = sourceKind === undefined || sourceKind === "branch-range";
  const resolved = await resolveReviewBase(
    exec,
    input.cwd,
    wantsBranchRange && input.mergeBase === undefined ? input.baseRef : undefined,
  );
  if (resolved === null) return { cwd: input.cwd, generatedAt, sources: [] };
  const base =
    input.mergeBase === undefined
      ? resolved
      : { ...resolved, baseRef: input.baseRef ?? resolved.baseRef, mergeBase: input.mergeBase };
  const headCommit = await runGit(
    exec,
    "diffPreview",
    input.cwd,
    ["rev-parse", "--verify", "--quiet", "HEAD"],
    { allowExitCodes: [1] },
  );
  const head = headCommit.exitCode === 0 ? "HEAD" : EMPTY_TREE;
  const fromBase = base.mergeBase === "HEAD" ? head : base.mergeBase;

  const sources: ReviewDiffPreviewSource[] = [];
  if (wantsWorkingTree) {
    const diff = await readDiff(exec, input.cwd, {
      from: head,
      withUntracked: true,
      ignoreWhitespace,
      metadataOnly: deferPatches,
      paths,
    });
    sources.push(
      sourceOf(
        {
          id: "working-tree",
          kind: "working-tree",
          title: mFallback(msg("Uncommitted")),
          baseRef: "HEAD",
          headRef: null,
        },
        diff,
      ),
    );
  }
  if (wantsBranchRange) {
    const diff = await readDiff(exec, input.cwd, {
      from: fromBase,
      withUntracked: true,
      ignoreWhitespace,
      metadataOnly: deferPatches,
      paths,
    });
    sources.push(
      sourceOf(
        {
          id: "branch-range",
          kind: "branch-range",
          title: base.baseRef
            ? mFallback(msg`Changes vs ${{ base: base.baseRef }}`)
            : mFallback(msg("Changes")),
          baseRef: base.baseRef,
          headRef: base.branch ?? "HEAD",
          ...(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(base.mergeBase)
            ? { mergeBase: base.mergeBase }
            : {}),
        },
        diff,
      ),
    );
  }
  return { cwd: input.cwd, generatedAt, sources };
}

export async function readGitBranchCommits(
  exec: GitExec,
  input: ReviewBranchCommitsInput,
): Promise<ReviewBranchCommitsResult> {
  const base = await resolveReviewBase(exec, input.cwd, input.baseRef);
  if (base === null || base.mergeBase === "HEAD") return { commits: [], truncated: false };
  const result = await runGit(exec, "branchCommits", input.cwd, [
    "log",
    `--max-count=${BRANCH_COMMITS_LIMIT + 1}`,
    "--format=%H%x00%s%x00%cI",
    `${base.mergeBase}..HEAD`,
  ]);
  const commits = result.stdout
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const [sha = "", subject = "", committedAt = ""] = line.split("\0");
      return { sha, subject, committedAt };
    });
  return {
    commits: commits.slice(0, BRANCH_COMMITS_LIMIT),
    truncated: commits.length > BRANCH_COMMITS_LIMIT,
  };
}

async function readBlob(exec: GitExec, cwd: string, ref: string, path: string): Promise<string> {
  const result = await runGit(exec, "diffFileContents", cwd, [
    "show",
    "--end-of-options",
    `${ref}:${path}`,
  ]);
  return result.stdout;
}

async function readWorkingFile(exec: GitExec, cwd: string, path: string): Promise<string> {
  const result = await runScript(exec, "diffFileContents", cwd, READ_WORKING_FILE_SCRIPT, [path]);
  return result.stdout;
}

export async function readGitDiffFileContents(
  exec: GitExec,
  input: ReviewDiffFileContentsInput,
): Promise<ReviewDiffFileContentsResult> {
  const { cwd } = input;
  const oldRef =
    input.sourceKind === "commit"
      ? (input.baseRef ?? EMPTY_TREE)
      : input.sourceKind === "branch-range"
        ? ((await resolveReviewBase(exec, cwd, input.baseRef ?? undefined))?.mergeBase ?? "HEAD")
        : "HEAD";
  const oldContents =
    input.changeType === "new" ? "" : await readBlob(exec, cwd, oldRef, input.oldPath);
  const newContents =
    input.changeType === "deleted"
      ? ""
      : input.sourceKind === "commit" && input.headRef !== null
        ? await readBlob(exec, cwd, input.headRef, input.newPath)
        : await readWorkingFile(exec, cwd, input.newPath);
  return { oldContents, newContents };
}
