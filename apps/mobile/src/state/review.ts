import { PaddockGitError, readGitDiffPreview } from "@t3tools/client-runtime/paddock-git";
import { backgroundRead } from "@t3tools/client-runtime/state/paddock-sandbox";
import type {
  EnvironmentId,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewResult,
  ReviewDiffPreviewSource,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { sandboxActivity } from "./sandboxActivity";
import { agentGitExec, checkoutRevisionAtom, gitEffect } from "./vcs";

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

const EMPTY_GIT_SECTIONS = Object.freeze<ReadonlyArray<ReviewDiffPreviewSource>>([]);

// The last answered preview per worktree, so review keeps showing git sections while the live
// query is not mounted. useReviewSections still hides them unless the agent grants file reads.
const lastGitSectionsFamily = Atom.family((key: string) =>
  Atom.make(EMPTY_GIT_SECTIONS).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile:review:git-sections:${key}`),
  ),
);

export function lastReviewGitSectionsAtom(environmentId: EnvironmentId, cwd: string) {
  return lastGitSectionsFamily(JSON.stringify([environmentId, cwd]));
}

function recordGitSections(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: ReviewDiffPreviewInput,
  value: ReviewDiffPreviewResult,
) {
  const atom = lastReviewGitSectionsAtom(environmentId, input.cwd);
  const kind = input.sourceKind;
  registry.set(
    atom,
    kind === undefined
      ? value.sources
      : [
          ...registry.get(atom).filter((source) => source.kind !== kind),
          ...value.sources.filter((source) => source.kind === kind),
        ],
  );
}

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
    ).pipe(
      Effect.tap((value) =>
        Effect.sync(() => recordGitSections(get.registry, environmentId, input, value)),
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

export const reviewEnvironment = {
  diffPreview: (target: ReviewTarget<ReviewDiffPreviewInput>) =>
    diffPreviewFamily(JSON.stringify([target.environmentId, target.input])),
  diffFilePatch: (target: ReviewTarget<DiffFilePatchInput>) =>
    diffFilePatchFamily(JSON.stringify([target.environmentId, target.input])),
};
