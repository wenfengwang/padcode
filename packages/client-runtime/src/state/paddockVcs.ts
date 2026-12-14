// @effect-diagnostics globalTimers:off - Status polls run in atoms, outside an Effect runtime.
import {
  GitCommandError,
  type EnvironmentId,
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
} from "../paddockGit.ts";
import {
  checkoutPullRequest,
  PaddockGitHubError,
  publishRepository,
  readBranchPullRequest,
  resolvePullRequest,
} from "../paddockGitHub.ts";
import { backgroundRead, type PaddockSandboxActivity } from "./paddockSandbox.ts";
import { type AtomCommand, createAtomCommandScheduler, executeAtomQuery } from "./runtime.ts";
import {
  type createVcsEnvironmentAtoms,
  createVcsStatusRevalidationAtomFamily,
  getVcsActionStateAtom,
  type RunVcsStackedActionInput,
  resetVcsActionError,
  trackVcsAction,
  trackVcsStackedAction,
  VcsActionUnavailableError,
  type VcsActionTarget,
} from "./vcs.ts";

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

export type GitError = GitCommandError | PaddockGitError | PaddockGitHubError;

export function toGitError(operation: string, cwd: string, cause: unknown): GitError {
  return isGitError(cause)
    ? cause
    : new GitCommandError({
        operation,
        command: "exec",
        cwd,
        detail: cause instanceof Error ? cause.message : String(cause),
        cause,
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

const sameStatus = (previous: StatusResult, next: StatusResult) =>
  Object.is(previous, next) ||
  (AsyncResult.isSuccess(previous) &&
    AsyncResult.isSuccess(next) &&
    previous.waiting === next.waiting &&
    Equal.equals(previous.value, next.value));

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

export interface PaddockVcsOptions {
  /** Runs `git`/`gh` in the agent's sandbox. */
  readonly exec: (environmentId: EnvironmentId) => GitExec;
  /** Status reads and revalidations run only while the sandbox is awake; commands are user actions. */
  readonly sandbox: PaddockSandboxActivity;
  /** Records a pull request on the thread's session (`metadata.prUrl`). */
  readonly linkPullRequest: (threadId: ThreadId, url: string) => Promise<void>;
  /**
   * The branch a checkout is on, each time a read (only while the sandbox is awake) or a git
   * command of the user tells it; null on a detached HEAD.
   */
  readonly onBranch: (environmentId: EnvironmentId, cwd: string, branch: string | null) => void;
  readonly gitHubStatusAtom: Atom.Atom<
    AsyncResult.AsyncResult<
      { readonly connected: boolean; readonly needsReconnect: boolean },
      unknown
    >
  >;
  /** Polls run only while this holds (the window is visible, the app is in the foreground). */
  readonly isActive: () => boolean;
  /** Fires when the user comes back to the app, where edits made elsewhere may be waiting. */
  readonly subscribeWake: (listener: () => void) => () => void;
  readonly commitIdentity: () => { readonly name: string; readonly email: string } | undefined;
  readonly worktrees: Pick<
    ReturnType<typeof createVcsEnvironmentAtoms>,
    "createWorktree" | "removeWorktree" | "worktreeSetup" | "cancelWorktreeSetup"
  >;
}

/** Only what a chat view reads, so changing file counts don't re-render it on every edit. */
export const chatGitStatusAtom = Atom.family((status: Atom.Atom<StatusResult>) =>
  Atom.map(status, (result) => {
    const data = AsyncResult.getOrElse(result, () => null);
    if (data === null) return null;
    const { isRepo, refName, hasWorkingTreeChanges, pr } = data;
    return { isRepo, refName, hasWorkingTreeChanges, pr };
  }).pipe(Atom.withEquality(Equal.equals)),
);
export const NO_CHAT_GIT_STATUS_ATOM: ReturnType<typeof chatGitStatusAtom> = Atom.make(null);

/**
 * Git and GitHub state of agent checkouts, run as `git`/`gh` in the agent's sandbox, in the
 * shapes of the T3 VCS atoms.
 */
export function createPaddockVcsAtoms(options: PaddockVcsOptions) {
  const linkPullRequest = async (threadId: ThreadId | undefined, url: string | undefined) => {
    if (threadId === undefined || url === undefined) return;
    await options.linkPullRequest(threadId, url).catch(() => undefined);
  };

  const checkoutRevisionAtom = Atom.family((_key: string) => Atom.make(0).pipe(Atom.keepAlive));

  const background = <A>(
    get: Atom.AtomContext,
    environmentId: EnvironmentId,
    operation: string,
    cwd: string,
    key: string,
    evaluate: () => Promise<A>,
  ) =>
    backgroundRead(options.sandbox, get, environmentId, key, gitEffect(operation, cwd, evaluate));

  function userCommand<I, A, E>(
    environmentId: (input: I) => EnvironmentId,
    command: AtomCommand<I, A, E>,
  ): AtomCommand<I, A, E> {
    return {
      label: command.label,
      run: (registry, input) => {
        options.sandbox.userAction(environmentId(input));
        return command.run(registry, input);
      },
    };
  }

  function whenAwake<A>(
    command: AtomCommand<CheckoutTarget, A, GitError>,
  ): AtomCommand<CheckoutTarget, A | undefined, GitError> {
    return {
      label: `${command.label}:when-awake`,
      run: (registry, target) =>
        Effect.promise(() => options.sandbox.isAwake(target.environmentId).catch(() => false)).pipe(
          Effect.flatMap((awake): Effect.Effect<A | undefined, GitError> =>
            awake ? command.run(registry, target) : Effect.undefined,
          ),
        ),
    };
  }

  function invalidateCheckout(
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    cwd: string,
  ): void {
    registry.update(checkoutRevisionAtom(checkoutKey(environmentId, cwd)), (value) => value + 1);
  }

  const localStatusFamily = Atom.family((key: string) => {
    const [environmentId, cwd] = JSON.parse(key) as [EnvironmentId, string];
    const status: Atom.Atom<StatusResult> = Atom.make((get) => {
      get(checkoutRevisionAtom(key));
      const poll = setInterval(() => {
        if (options.isActive()) get.refreshSelf();
      }, STATUS_POLL_MS);
      get.addFinalizer(() => clearInterval(poll));
      return background(get, environmentId, "status", cwd, `paddock-git:local-status:${key}`, () =>
        readGitStatus(options.exec(environmentId), cwd).then((status) => {
          if (status.isRepo) options.onBranch(environmentId, cwd, status.refName);
          return status;
        }),
      );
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
        if (options.isActive()) get.refreshSelf();
      }, PULL_REQUEST_POLL_MS);
      get.addFinalizer(() => clearInterval(poll));
      return background(
        get,
        environmentId,
        "pr-status",
        cwd,
        `paddock-git:branch-pull-request:${key}`,
        () => readBranchPullRequest(options.exec(environmentId), cwd, branch),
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
      const github = AsyncResult.getOrElse(get(options.gitHubStatusAtom), () => null);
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
      return background(get, environmentId, "branch", cwd, `paddock-git:branch:${key}`, () =>
        readGitBranch(options.exec(environmentId), cwd).then((status) => {
          if (status.isRepo) options.onBranch(environmentId, cwd, status.refName);
          return status;
        }),
      );
    }).pipe(Atom.setIdleTTL(IDLE_TTL_MS), Atom.withLabel(`paddock-git:branch:${key}`));
  });

  const listRefsFamily = Atom.family((key: string) => {
    const [environmentId, input] = JSON.parse(key) as [EnvironmentId, VcsListRefsInput];
    return Atom.make((get) => {
      get(checkoutRevisionAtom(checkoutKey(environmentId, input.cwd)));
      return background(
        get,
        environmentId,
        "listRefs",
        input.cwd,
        `paddock-git:list-refs:${key}`,
        () => listGitRefs(options.exec(environmentId), input),
      );
    }).pipe(Atom.setIdleTTL(REFS_IDLE_TTL_MS), Atom.withLabel(`paddock-git:list-refs:${key}`));
  });

  const pullRequestResolutionFamily = Atom.family((key: string) => {
    const [environmentId, input] = JSON.parse(key) as [EnvironmentId, GitPullRequestRefInput];
    return Atom.make((get) =>
      background(
        get,
        environmentId,
        "resolve-pull-request",
        input.cwd,
        `paddock-git:pull-request-resolution:${key}`,
        () => resolvePullRequest(options.exec(environmentId), input.cwd, input.reference),
      ),
    ).pipe(
      Atom.setIdleTTL(REFS_IDLE_TTL_MS),
      Atom.withLabel(`paddock-git:pull-request-resolution:${key}`),
    );
  });

  const scheduler = createAtomCommandScheduler();

  function checkoutCommand<I extends { readonly cwd: string }, A>(command: {
    readonly label: string;
    readonly execute: (exec: GitExec, input: I, target: GitTarget<I>) => Promise<A>;
  }): AtomCommand<GitTarget<I>, A, GitError> {
    return {
      label: `paddock-git:${command.label}`,
      run: (registry, target) => {
        options.sandbox.userAction(target.environmentId);
        return scheduler.schedule(
          registry,
          { mode: "serial", key: () => checkoutKey(target.environmentId, target.input.cwd) },
          target,
          gitEffect(command.label, target.input.cwd, () =>
            command.execute(options.exec(target.environmentId), target.input, target),
          ).pipe(
            Effect.ensuring(
              Effect.sync(() =>
                invalidateCheckout(registry, target.environmentId, target.input.cwd),
              ),
            ),
          ),
        );
      },
    };
  }

  const refreshStatus: AtomCommand<CheckoutTarget, VcsRefreshStatusResult, GitError> = {
    label: "paddock-git:refresh-status",
    run: (registry, target) => {
      const key = checkoutKey(target.environmentId, target.input.cwd);
      return scheduler.schedule(
        registry,
        { mode: "serial", key: () => key },
        target,
        gitEffect("fetch", target.input.cwd, () =>
          fetchGitRemote(options.exec(target.environmentId), target.input.cwd),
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
        listGitRefs(options.exec(target.environmentId), target.input),
      ),
  };

  const targetAgent = (target: { readonly environmentId: EnvironmentId }) => target.environmentId;

  const vcsEnvironment = {
    status: (target: GitTarget<{ readonly cwd: string; readonly includeRemote?: boolean }>) =>
      statusFamily(checkoutKey(target.environmentId, target.input.cwd)),
    branch: (target: GitTarget<{ readonly cwd: string }>) =>
      branchFamily(checkoutKey(target.environmentId, target.input.cwd)),
    listRefs: (target: GitTarget<VcsListRefsInput>) =>
      listRefsFamily(JSON.stringify([target.environmentId, target.input])),
    readRefs: userCommand(targetAgent, readRefs),
    refreshStatus: userCommand(targetAgent, refreshStatus),
    revalidateStatus: whenAwake(refreshStatus),
    refreshLocalStatusForPicker: userCommand(targetAgent, refreshLocalStatus),
    refreshBranch: userCommand(targetAgent, refreshBranch),
    pull: checkoutCommand({
      label: "pull",
      execute: (exec, input: { readonly cwd: string }) => pullGit(exec, input.cwd),
    }),
    switchRef: checkoutCommand({
      label: "switch-ref",
      execute: async (exec, input: { readonly cwd: string; readonly refName: string }, target) => {
        const result = await switchGitRef(exec, input);
        options.onBranch(target.environmentId, input.cwd, result.refName);
        return result;
      },
    }),
    createRef: checkoutCommand({
      label: "create-ref",
      execute: async (
        exec,
        input: { readonly cwd: string; readonly refName: string; readonly switchRef?: boolean },
        target,
      ) => {
        const result = await createGitRef(exec, input);
        if (input.switchRef) options.onBranch(target.environmentId, input.cwd, result.refName);
        return result;
      },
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
      execute: async (exec, input: GitPreparePullRequestThreadInput, target) => {
        const result = await checkoutPullRequest(exec, input);
        options.onBranch(target.environmentId, input.cwd, result.branch);
        await linkPullRequest(input.threadId, result.pullRequest.url);
        return result;
      },
    }),
    pullRequestResolution: (target: GitTarget<GitPullRequestRefInput>) =>
      pullRequestResolutionFamily(JSON.stringify([target.environmentId, target.input])),
    createWorktree: options.worktrees.createWorktree,
    removeWorktree: options.worktrees.removeWorktree,
    worktreeSetup: options.worktrees.worktreeSetup,
    cancelWorktreeSetup: options.worktrees.cancelWorktreeSetup,
  };

  function identityInput() {
    const identity = options.commitIdentity();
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
        options.sandbox.userAction(environmentId);
        const base = { actionId: input.actionId, cwd, action: input.action };
        return scheduler.schedule(
          registry,
          { mode: "serial", key: () => checkoutKey(environmentId, cwd) },
          input,
          trackVcsStackedAction(registry, { environmentId, cwd }, input, (emit) =>
            gitEffect("runStackedAction", cwd, async () => {
              const result = await runGitStackedAction(
                options.exec(environmentId),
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
                  started: (phases) =>
                    emit({ ...base, kind: "action_started", phases: [...phases] }),
                  phase: (phase, label) => emit({ ...base, kind: "phase_started", phase, label }),
                },
              );
              await linkPullRequest(input.threadId, result.pr.url);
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

  const vcsActionManager = {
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

  const vcsStatusRevalidation = createVcsStatusRevalidationAtomFamily({
    refreshStatus: whenAwake(refreshStatus),
    subscribeWake: options.subscribeWake,
    wakeDebounceMs: 250,
  });

  const vcsBranchRevalidation = createVcsStatusRevalidationAtomFamily({
    refreshStatus: whenAwake(refreshBranch),
    subscribeWake: options.subscribeWake,
    wakeDebounceMs: 250,
  });

  return {
    checkoutRevisionAtom,
    vcsEnvironment,
    vcsActionManager,
    vcsStatusRevalidation,
    vcsBranchRevalidation,
  };
}
