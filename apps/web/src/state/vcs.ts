import {
  type GitExec,
  createGitRef,
  fetchGitRemote,
  initGitRepository,
  listGitRefs,
  PaddockGitError,
  pullGit,
  readGitBranch,
  readGitStatus,
  runGitStackedAction,
  switchGitRef,
} from "@t3tools/client-runtime/paddock-git";
import {
  checkoutPullRequest,
  PaddockGitHubError,
  publishRepository,
  readBranchPullRequest,
  resolvePullRequest,
} from "@t3tools/client-runtime/paddock-github";
import { sessionMetadataPatch } from "@t3tools/client-runtime/paddock-sessions";
import {
  type AtomCommand,
  createAtomCommandScheduler,
  executeAtomQuery,
} from "@t3tools/client-runtime/state/runtime";
import {
  createVcsEnvironmentAtoms,
  createVcsStatusRevalidationAtomFamily,
  getVcsActionStateAtom,
  type RunVcsStackedActionInput,
  resetVcsActionError,
  trackVcsAction,
  trackVcsStackedAction,
  VcsActionUnavailableError,
  type VcsActionTarget,
} from "@t3tools/client-runtime/state/vcs";
import {
  type EnvironmentId,
  GitCommandError,
  type GitPreparePullRequestThreadInput,
  type GitPullRequestRefInput,
  type GitRunStackedActionResult,
  type SourceControlPublishRepositoryInput,
  type ThreadId,
  type VcsBranchStatus,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type VcsRefreshStatusResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { getDocumentActivity, subscribeDocumentReturn } from "../lib/documentActivity";
import { execInAgent } from "../padcodeApi";
import { gitHubStatusAtom } from "./github";
import { commitIdentity, readPaddockClient } from "./paddockClient";

interface GitTarget<I> {
  readonly environmentId: EnvironmentId;
  readonly input: I;
}

const isGitError = Schema.is(Schema.Union([GitCommandError, PaddockGitError, PaddockGitHubError]));
type StatusResult = AsyncResult.AsyncResult<VcsRefreshStatusResult, GitError>;

const STATUS_POLL_MS = 15_000;
const PULL_REQUEST_POLL_MS = 60_000;
const IDLE_TTL_MS = 10_000;
const REFS_IDLE_TTL_MS = 30_000;

export function agentGitExec(environmentId: EnvironmentId): GitExec {
  return (request) => execInAgent(environmentId, request);
}

async function linkThreadPullRequest(threadId: ThreadId | undefined, url: string | undefined) {
  if (threadId === undefined || url === undefined) return;
  await readPaddockClient()
    .session(threadId)
    .update({ metadata: sessionMetadataPatch.linkPullRequest(url) })
    .catch(() => undefined);
}

export type GitError = GitCommandError | PaddockGitError | PaddockGitHubError;

export function toGitError(operation: string, cwd: string, cause: unknown): GitError {
  return isGitError(cause)
    ? cause
    : new GitCommandError({
        operation,
        command: "exec",
        cwd,
        detail: cause instanceof Error ? cause.message : String(cause),
      });
}

export function gitEffect<A>(
  operation: string,
  cwd: string,
  evaluate: () => Promise<A>,
): Effect.Effect<A, GitError> {
  return Effect.tryPromise({
    try: evaluate,
    catch: (cause) => toGitError(operation, cwd, cause),
  });
}

const checkoutKey = (environmentId: EnvironmentId, cwd: string) =>
  JSON.stringify([environmentId, cwd]);

export const checkoutRevisionAtom = Atom.family((_key: string) =>
  Atom.make(0).pipe(Atom.keepAlive),
);

export function invalidateCheckout(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  cwd: string,
): void {
  registry.update(checkoutRevisionAtom(checkoutKey(environmentId, cwd)), (value) => value + 1);
}

const sameStatus = (previous: StatusResult, next: StatusResult) =>
  Object.is(previous, next) ||
  (AsyncResult.isSuccess(previous) &&
    AsyncResult.isSuccess(next) &&
    previous.waiting === next.waiting &&
    Equal.equals(previous.value, next.value));

const localStatusFamily = Atom.family((key: string) => {
  const [environmentId, cwd] = JSON.parse(key) as [EnvironmentId, string];
  const status: Atom.Atom<StatusResult> = Atom.make((get) => {
    get(checkoutRevisionAtom(key));
    const poll = setInterval(() => {
      if (getDocumentActivity().visible) get.refreshSelf();
    }, STATUS_POLL_MS);
    get.addFinalizer(() => clearInterval(poll));
    return gitEffect("status", cwd, () => readGitStatus(agentGitExec(environmentId), cwd));
  });
  return Atom.withEquality(status, sameStatus).pipe(
    Atom.setIdleTTL(IDLE_TTL_MS),
    Atom.withLabel(`paddock-git:local-status:${key}`),
  );
});

type BranchPullRequest = VcsRefreshStatusResult["pr"];

const branchPullRequestFamily = Atom.family((key: string) => {
  const [environmentId, cwd, branch] = JSON.parse(key) as [EnvironmentId, string, string];
  return Atom.make((get) => {
    get(checkoutRevisionAtom(checkoutKey(environmentId, cwd)));
    const poll = setInterval(() => {
      if (getDocumentActivity().visible) get.refreshSelf();
    }, PULL_REQUEST_POLL_MS);
    get.addFinalizer(() => clearInterval(poll));
    return gitEffect("pr-status", cwd, () =>
      readBranchPullRequest(agentGitExec(environmentId), cwd, branch),
    );
  }).pipe(
    Atom.withEquality((previous, next) => Equal.equals(previous, next)),
    Atom.setIdleTTL(IDLE_TTL_MS),
    Atom.withLabel(`paddock-git:branch-pull-request:${key}`),
  );
});

const statusFamily = Atom.family((key: string) => {
  const [environmentId, cwd] = JSON.parse(key) as [EnvironmentId, string];
  const status: Atom.Atom<StatusResult> = Atom.make((get) => {
    const local = get(localStatusFamily(key));
    if (!AsyncResult.isSuccess(local)) return local;
    const { isRepo, hasPrimaryRemote, refName } = local.value;
    if (!isRepo || !hasPrimaryRemote || refName === null) return local;
    const github = AsyncResult.getOrElse(get(gitHubStatusAtom), () => null);
    if (github === null || !github.connected || github.needsReconnect) return local;
    const pr: BranchPullRequest = AsyncResult.getOrElse(
      get(branchPullRequestFamily(JSON.stringify([environmentId, cwd, refName]))),
      () => null,
    );
    return pr === null ? local : AsyncResult.map(local, (value) => ({ ...value, pr }));
  });
  return Atom.withEquality(status, sameStatus).pipe(
    Atom.setIdleTTL(IDLE_TTL_MS),
    Atom.withLabel(`paddock-git:status:${key}`),
  );
});

const branchFamily = Atom.family((key: string) => {
  const [environmentId, cwd] = JSON.parse(key) as [EnvironmentId, string];
  return Atom.make((get) => {
    get(checkoutRevisionAtom(key));
    return gitEffect("branch", cwd, () => readGitBranch(agentGitExec(environmentId), cwd));
  }).pipe(Atom.setIdleTTL(IDLE_TTL_MS), Atom.withLabel(`paddock-git:branch:${key}`));
});

const listRefsFamily = Atom.family((key: string) => {
  const [environmentId, input] = JSON.parse(key) as [EnvironmentId, VcsListRefsInput];
  return Atom.make((get) => {
    get(checkoutRevisionAtom(checkoutKey(environmentId, input.cwd)));
    return gitEffect("listRefs", input.cwd, () => listGitRefs(agentGitExec(environmentId), input));
  }).pipe(Atom.setIdleTTL(REFS_IDLE_TTL_MS), Atom.withLabel(`paddock-git:list-refs:${key}`));
});

const pullRequestResolutionFamily = Atom.family((key: string) => {
  const [environmentId, input] = JSON.parse(key) as [EnvironmentId, GitPullRequestRefInput];
  return Atom.make(
    gitEffect("resolve-pull-request", input.cwd, () =>
      resolvePullRequest(agentGitExec(environmentId), input.cwd, input.reference),
    ),
  ).pipe(
    Atom.setIdleTTL(REFS_IDLE_TTL_MS),
    Atom.withLabel(`paddock-git:pull-request-resolution:${key}`),
  );
});

const scheduler = createAtomCommandScheduler();

function checkoutCommand<I extends { readonly cwd: string }, A>(options: {
  readonly label: string;
  readonly execute: (exec: GitExec, input: I) => Promise<A>;
}): AtomCommand<GitTarget<I>, A, GitError> {
  return {
    label: `paddock-git:${options.label}`,
    run: (registry, target) =>
      scheduler.schedule(
        registry,
        { mode: "serial", key: () => checkoutKey(target.environmentId, target.input.cwd) },
        target,
        gitEffect(options.label, target.input.cwd, () =>
          options.execute(agentGitExec(target.environmentId), target.input),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => invalidateCheckout(registry, target.environmentId, target.input.cwd)),
          ),
        ),
      ),
  };
}

function readQuery<A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  refresh: boolean,
): Effect.Effect<A, E> {
  return Effect.promise(() =>
    executeAtomQuery(registry, atom, { refresh, reportFailure: false, reportDefect: false }),
  ).pipe(
    Effect.flatMap((result) =>
      AsyncResult.isSuccess(result) ? Effect.succeed(result.value) : Effect.failCause(result.cause),
    ),
  );
}

type CheckoutTarget = GitTarget<{ readonly cwd: string }>;

const refreshStatus: AtomCommand<CheckoutTarget, VcsRefreshStatusResult, GitError> = {
  label: "paddock-git:refresh-status",
  run: (registry, target) => {
    const key = checkoutKey(target.environmentId, target.input.cwd);
    return scheduler.schedule(
      registry,
      { mode: "serial", key: () => key },
      target,
      gitEffect("fetch", target.input.cwd, () =>
        fetchGitRemote(agentGitExec(target.environmentId), target.input.cwd),
      ).pipe(
        Effect.flatMap((refsMoved) => {
          if (refsMoved) invalidateCheckout(registry, target.environmentId, target.input.cwd);
          return readQuery(registry, localStatusFamily(key), !refsMoved);
        }),
      ),
    );
  },
};

const refreshLocalStatus: AtomCommand<CheckoutTarget, VcsRefreshStatusResult, GitError> = {
  label: "paddock-git:refresh-local-status",
  run: (registry, target) =>
    readQuery(
      registry,
      localStatusFamily(checkoutKey(target.environmentId, target.input.cwd)),
      true,
    ),
};

const refreshBranch: AtomCommand<CheckoutTarget, VcsBranchStatus, GitError> = {
  label: "paddock-git:refresh-branch",
  run: (registry, target) =>
    readQuery(registry, branchFamily(checkoutKey(target.environmentId, target.input.cwd)), true),
};

const readRefs: AtomCommand<GitTarget<VcsListRefsInput>, VcsListRefsResult, GitError> = {
  label: "paddock-git:read-refs",
  run: (_registry, target) =>
    gitEffect("listRefs", target.input.cwd, () =>
      listGitRefs(agentGitExec(target.environmentId), target.input),
    ),
};

const legacyWorktrees = createVcsEnvironmentAtoms(connectionAtomRuntime);

export const vcsEnvironment = {
  status: (target: GitTarget<{ readonly cwd: string; readonly includeRemote?: boolean }>) =>
    statusFamily(checkoutKey(target.environmentId, target.input.cwd)),
  branch: (target: GitTarget<{ readonly cwd: string }>) =>
    branchFamily(checkoutKey(target.environmentId, target.input.cwd)),
  listRefs: (target: GitTarget<VcsListRefsInput>) =>
    listRefsFamily(JSON.stringify([target.environmentId, target.input])),
  readRefs,
  refreshStatus,
  refreshLocalStatusForPicker: refreshLocalStatus,
  refreshBranch,
  pull: checkoutCommand({
    label: "pull",
    execute: (exec, input: { readonly cwd: string }) => pullGit(exec, input.cwd),
  }),
  switchRef: checkoutCommand({
    label: "switch-ref",
    execute: (exec, input: { readonly cwd: string; readonly refName: string }) =>
      switchGitRef(exec, input),
  }),
  createRef: checkoutCommand({
    label: "create-ref",
    execute: (
      exec,
      input: { readonly cwd: string; readonly refName: string; readonly switchRef?: boolean },
    ) => createGitRef(exec, input),
  }),
  init: checkoutCommand({
    label: "init",
    execute: (exec, input: { readonly cwd: string }) => initGitRepository(exec, input.cwd),
  }),
  publishRepository: checkoutCommand({
    label: "publish-repository",
    execute: (exec, input: SourceControlPublishRepositoryInput) => publishRepository(exec, input),
  }),
  preparePullRequestThread: checkoutCommand({
    label: "prepare-pull-request-thread",
    execute: async (exec, input: GitPreparePullRequestThreadInput) => {
      const result = await checkoutPullRequest(exec, input);
      await linkThreadPullRequest(input.threadId, result.pullRequest.url);
      return result;
    },
  }),
  pullRequestResolution: (target: GitTarget<GitPullRequestRefInput>) =>
    pullRequestResolutionFamily(JSON.stringify([target.environmentId, target.input])),
  createWorktree: legacyWorktrees.createWorktree,
  removeWorktree: legacyWorktrees.removeWorktree,
  worktreeSetup: legacyWorktrees.worktreeSetup,
  cancelWorktreeSetup: legacyWorktrees.cancelWorktreeSetup,
};

function identityInput() {
  const identity = commitIdentity();
  return identity === undefined ? {} : { identity };
}

function runStackedActionCommand(
  requested: VcsActionTarget,
): AtomCommand<RunVcsStackedActionInput, GitRunStackedActionResult, unknown> {
  return {
    label: "paddock-git:run-stacked-action",
    run: (registry, input) => {
      const { environmentId, cwd } = requested;
      if (environmentId === null || cwd === null) {
        return Effect.fail(
          new VcsActionUnavailableError({ operation: "run_change_request", environmentId, cwd }),
        );
      }
      const base = { actionId: input.actionId, cwd, action: input.action };
      return scheduler.schedule(
        registry,
        { mode: "serial", key: () => checkoutKey(environmentId, cwd) },
        input,
        trackVcsStackedAction(registry, { environmentId, cwd }, input, (emit) =>
          gitEffect("runStackedAction", cwd, async () => {
            const result = await runGitStackedAction(
              agentGitExec(environmentId),
              {
                cwd,
                action: input.action,
                ...(input.commitMessage === undefined
                  ? {}
                  : { commitMessage: input.commitMessage }),
                ...(input.featureBranch === undefined
                  ? {}
                  : { featureBranch: input.featureBranch }),
                ...(input.expectedBranch === undefined
                  ? {}
                  : { expectedBranch: input.expectedBranch }),
                ...(input.filePaths === undefined ? {} : { filePaths: input.filePaths }),
                ...identityInput(),
              },
              {
                started: (phases) => emit({ ...base, kind: "action_started", phases: [...phases] }),
                phase: (phase, label) => emit({ ...base, kind: "phase_started", phase, label }),
              },
            );
            await linkThreadPullRequest(input.threadId, result.pr.url);
            return result;
          }).pipe(
            Effect.tap((result) =>
              Effect.sync(() => emit({ ...base, kind: "action_finished", result })),
            ),
          ),
        ).pipe(
          Effect.ensuring(Effect.sync(() => invalidateCheckout(registry, environmentId, cwd))),
        ),
      );
    },
  };
}

const runStackedActionCommands = new Map<string, ReturnType<typeof runStackedActionCommand>>();

export const vcsActionManager = {
  stateAtom: getVcsActionStateAtom,
  runStackedAction: (target: VcsActionTarget) => {
    const key = JSON.stringify([target.environmentId, target.cwd]);
    let command = runStackedActionCommands.get(key);
    if (command === undefined) {
      command = runStackedActionCommand(target);
      runStackedActionCommands.set(key, command);
    }
    return command;
  },
  track: trackVcsAction,
  resetError: resetVcsActionError,
};

/** Only what a chat view reads, so changing file counts don't re-render it on every edit. */
export const chatGitStatusAtom = Atom.family((status: ReturnType<typeof vcsEnvironment.status>) =>
  Atom.map(status, (result) => {
    const data = AsyncResult.getOrElse(result, () => null);
    if (data === null) return null;
    const { isRepo, refName, hasWorkingTreeChanges, pr } = data;
    return { isRepo, refName, hasWorkingTreeChanges, pr };
  }).pipe(Atom.withEquality(Equal.equals)),
);
export const NO_CHAT_GIT_STATUS_ATOM: ReturnType<typeof chatGitStatusAtom> = Atom.make(null);

/**
 * Refreshes a checkout's status when the user comes back to the window, where
 * edits made in another app or terminal may be waiting.
 */
export const vcsStatusRevalidation = createVcsStatusRevalidationAtomFamily({
  refreshStatus: vcsEnvironment.refreshStatus,
  subscribeWake: subscribeDocumentReturn,
  wakeDebounceMs: 250,
});

export const vcsBranchRevalidation = createVcsStatusRevalidationAtomFamily({
  refreshStatus: vcsEnvironment.refreshBranch,
  subscribeWake: subscribeDocumentReturn,
  wakeDebounceMs: 250,
});
