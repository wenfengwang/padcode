import { EnvironmentId, type ReviewDiffPreviewSource } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const fake = vi.hoisted(() => ({ readGitDiffPreview: vi.fn() }));

vi.mock("@t3tools/client-runtime/paddock-git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/paddock-git")>()),
  readGitDiffPreview: fake.readGitDiffPreview,
}));
vi.mock("./sandboxActivity", () => ({
  sandboxActivity: {
    observe: () => {},
    isAwake: async () => true,
    onAwake: () => () => {},
    reportFailure: () => false,
    status: () => ({ state: "awake" }),
    queueRead: (_environmentId: string, read: unknown) => read,
    lastValue: () => Option.none(),
    keepValue: () => {},
  },
}));
vi.mock("./vcs", async () => {
  const reactivity = await import("effect/reactivity");
  const paddockVcs = await import("@t3tools/client-runtime/state/paddock-vcs");
  return {
    agentGitExec: (environmentId: string) => `exec:${environmentId}`,
    checkoutRevisionAtom: reactivity.Atom.family(() => reactivity.Atom.make(0)),
    gitEffect: paddockVcs.gitEffect,
  };
});

import { lastReviewGitSectionsAtom, reviewEnvironment } from "./review";

const environmentId = EnvironmentId.make("agt_mobile_review");
const cwd = "/home/user/workspace/app";

const source = (kind: ReviewDiffPreviewSource["kind"], diff: string) =>
  ({ kind, diff, diffHash: `hash:${diff}`, files: [] }) as unknown as ReviewDiffPreviewSource;

async function settle<A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) {
  const release = registry.mount(atom);
  await vi.waitFor(() => {
    const result = registry.get(atom);
    expect(result._tag !== "Initial" && !result.waiting).toBe(true);
  });
  const result = registry.get(atom);
  release();
  return result;
}

beforeEach(() => fake.readGitDiffPreview.mockReset());

it("reads a thread's git diff with git in the agent's sandbox and keeps its sections", async () => {
  fake.readGitDiffPreview.mockResolvedValue({
    generatedAt: DateTime.nowUnsafe(),
    sources: [source("working-tree", "diff --git a/a b/a")],
  });
  const registry = AtomRegistry.make();
  const input = { cwd, sourceKind: "working-tree" as const };

  const result = await settle(registry, reviewEnvironment.diffPreview({ environmentId, input }));

  expect(AsyncResult.isSuccess(result)).toBe(true);
  expect(fake.readGitDiffPreview).toHaveBeenCalledWith(`exec:${environmentId}`, input);
  expect(registry.get(lastReviewGitSectionsAtom(environmentId, cwd))).toEqual([
    source("working-tree", "diff --git a/a b/a"),
  ]);
});

it("keeps the other kind's sections when one kind is read", async () => {
  const registry = AtomRegistry.make();
  registry.set(lastReviewGitSectionsAtom(environmentId, "/other"), [
    source("branch-range", "branch"),
    source("working-tree", "old"),
  ]);
  fake.readGitDiffPreview.mockResolvedValue({
    generatedAt: DateTime.nowUnsafe(),
    sources: [source("working-tree", "new")],
  });

  await settle(
    registry,
    reviewEnvironment.diffPreview({
      environmentId,
      input: { cwd: "/other", sourceKind: "working-tree" },
    }),
  );

  expect(registry.get(lastReviewGitSectionsAtom(environmentId, "/other"))).toEqual([
    source("branch-range", "branch"),
    source("working-tree", "new"),
  ]);
});

it("reads one file's patch from the source of its kind", async () => {
  fake.readGitDiffPreview.mockResolvedValue({
    generatedAt: DateTime.nowUnsafe(),
    sources: [source("branch-range", "branch patch"), source("working-tree", "file patch")],
  });
  const registry = AtomRegistry.make();
  const file = { path: "src/a.ts", previousPath: null, sourceKind: "working-tree" as const };

  const result = await settle(
    registry,
    reviewEnvironment.diffFilePatch({
      environmentId,
      input: { cacheKey: "k", request: { cwd, file } },
    }),
  );

  expect(AsyncResult.getOrElse(result, () => null)).toEqual(source("working-tree", "file patch"));
  expect(fake.readGitDiffPreview).toHaveBeenCalledWith(`exec:${environmentId}`, { cwd, file });
});

it("fails a file patch whose kind git did not answer", async () => {
  fake.readGitDiffPreview.mockResolvedValue({ generatedAt: DateTime.nowUnsafe(), sources: [] });
  const registry = AtomRegistry.make();

  const result = await settle(
    registry,
    reviewEnvironment.diffFilePatch({
      environmentId,
      input: {
        cacheKey: "k2",
        request: {
          cwd,
          file: { path: "src/b.ts", previousPath: null, sourceKind: "branch-range" },
        },
      },
    }),
  );

  expect(AsyncResult.isFailure(result)).toBe(true);
});
