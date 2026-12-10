import {
  PaddockGitError,
  readGitBranchCommits,
  readGitDiffFileContents,
  readGitDiffPreview,
} from "@t3tools/client-runtime/paddock-git";
import { backgroundRead } from "@t3tools/client-runtime/state/paddock-sandbox";
import {
  type AtomCommand,
  createAtomCommandScheduler,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type ReviewBranchCommitsInput,
  type ReviewDiffFileContentsInput,
  type ReviewDiffFileContentsResult,
  type ReviewDiffPreviewInput,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import { AsyncResult, Atom } from "effect/reactivity";

import { sandboxActivity } from "./sandboxActivity";
import { agentGitExec, checkoutRevisionAtom, type GitError, gitEffect } from "./vcs";

interface ReviewTarget<I> {
  readonly environmentId: EnvironmentId;
  readonly input: I;
}

type DiffFilePatchInput = {
  readonly request: ReviewDiffPreviewInput & {
    readonly file: NonNullable<ReviewDiffPreviewInput["file"]>;
  };
  readonly cacheKey: string;
  readonly preview?: ReviewDiffPreviewInput;
};

const PREVIEW_IDLE_TTL_MS = 30_000;
const PATCH_IDLE_TTL_MS = 5 * 60_000;

const checkoutRevision = (environmentId: EnvironmentId, cwd: string) =>
  checkoutRevisionAtom(JSON.stringify([environmentId, cwd]));

const diffPreviewFamily = Atom.family((key: string) => {
  const [environmentId, input] = JSON.parse(key) as [EnvironmentId, ReviewDiffPreviewInput];
  return Atom.make((get) => {
    get(checkoutRevision(environmentId, input.cwd));
    return backgroundRead(
      sandboxActivity,
      get,
      environmentId,
      `paddock-git:diff-preview:${key}`,
      gitEffect("diffPreview", input.cwd, () =>
        readGitDiffPreview(agentGitExec(environmentId), input),
      ),
    );
  }).pipe(Atom.setIdleTTL(PREVIEW_IDLE_TTL_MS), Atom.withLabel(`paddock-git:diff-preview:${key}`));
});

const previewGeneratedAtFamily = Atom.family((key: string) =>
  Atom.map(diffPreviewFamily(key), (result) =>
    Option.match(AsyncResult.value(result), {
      onNone: () => null,
      onSome: (preview) => DateTime.formatIso(preview.generatedAt),
    }),
  ),
);

const patchReads = Semaphore.makeUnsafe(4);

const diffFilePatchFamily = Atom.family((key: string) => {
  const [environmentId, input] = JSON.parse(key) as [EnvironmentId, DiffFilePatchInput];
  const { request } = input;
  return Atom.make((get) => {
    get(checkoutRevision(environmentId, request.cwd));
    if (input.preview !== undefined) {
      get(previewGeneratedAtFamily(JSON.stringify([environmentId, input.preview])));
    }
    return backgroundRead(
      sandboxActivity,
      get,
      environmentId,
      `paddock-git:diff-file-patch:${key}`,
      gitEffect("diffFilePatch", request.cwd, () =>
        readGitDiffPreview(agentGitExec(environmentId), request),
      ).pipe(patchReads.withPermit),
    ).pipe(
      Effect.flatMap((result) => {
        const source = result.sources.find(
          (candidate) => candidate.kind === request.file.sourceKind,
        );
        return source === undefined
          ? Effect.fail(
              new PaddockGitError({
                operation: "diffFilePatch",
                cwd: request.cwd,
                failure: "diff_unavailable",
              }),
            )
          : Effect.succeed(source);
      }),
    );
  }).pipe(Atom.setIdleTTL(PATCH_IDLE_TTL_MS), Atom.withLabel(`paddock-git:diff-file-patch:${key}`));
});

const branchCommitsFamily = Atom.family((key: string) => {
  const [environmentId, input] = JSON.parse(key) as [EnvironmentId, ReviewBranchCommitsInput];
  return Atom.make((get) => {
    get(checkoutRevision(environmentId, input.cwd));
    return backgroundRead(
      sandboxActivity,
      get,
      environmentId,
      `paddock-git:branch-commits:${key}`,
      gitEffect("branchCommits", input.cwd, () =>
        readGitBranchCommits(agentGitExec(environmentId), input),
      ),
    );
  }).pipe(
    Atom.setIdleTTL(PREVIEW_IDLE_TTL_MS),
    Atom.withLabel(`paddock-git:branch-commits:${key}`),
  );
});

const diffFileScheduler = createAtomCommandScheduler();

const diffFileContents: AtomCommand<
  ReviewTarget<ReviewDiffFileContentsInput>,
  ReviewDiffFileContentsResult,
  GitError
> = {
  label: "paddock-git:diff-file-contents",
  run: (registry, target) => {
    sandboxActivity.userAction(target.environmentId);
    return diffFileScheduler.schedule(
      registry,
      {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([
            environmentId,
            input.cwd,
            input.sourceKind,
            input.baseRef,
            input.headRef,
            input.oldPath,
            input.newPath,
            input.changeType,
          ]),
      },
      target,
      gitEffect("diffFileContents", target.input.cwd, () =>
        readGitDiffFileContents(agentGitExec(target.environmentId), target.input),
      ),
    );
  },
};

export const reviewEnvironment = {
  diffPreview: (target: ReviewTarget<ReviewDiffPreviewInput>) =>
    diffPreviewFamily(JSON.stringify([target.environmentId, target.input])),
  diffFilePatch: (target: ReviewTarget<DiffFilePatchInput>) =>
    diffFilePatchFamily(JSON.stringify([target.environmentId, target.input])),
  branchCommits: (target: ReviewTarget<ReviewBranchCommitsInput>) =>
    branchCommitsFamily(JSON.stringify([target.environmentId, target.input])),
  diffFileContents,
};
