// @effect-diagnostics nodeBuiltinImport:off - The tests run real git through child processes in a temporary folder.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  createGitRef,
  createGitWorktree,
  fetchGitRemote,
  type GitExec,
  listGitRefs,
  pullGit,
  readGitBranch,
  readGitBranchCommits,
  readGitDiffFileContents,
  readGitDiffPreview,
  readGitStatus,
  discardGitWorktree,
  removeGitWorktree,
  runGitStackedAction,
  switchGitRef,
  temporaryWorktreeBranchName,
} from "./paddockGit.ts";

const IDENTITY = {
  GIT_AUTHOR_NAME: "Padcode Test",
  GIT_AUTHOR_EMAIL: "test@padcode.invalid",
  GIT_COMMITTER_NAME: "Padcode Test",
  GIT_COMMITTER_EMAIL: "test@padcode.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

const exec: GitExec = (request) =>
  new Promise((resolve) => {
    const child = NodeChildProcess.execFile(
      request.command[0]!,
      request.command.slice(1),
      { cwd: request.cwd ?? undefined, env: { ...process.env, ...IDENTITY, ...request.env } },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolve({ exitCode: code, signal: null, stdout, stderr, truncated: false, durationMs: 0 });
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(request.stdin ?? undefined);
  });

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await exec({ command: ["git", ...args], cwd });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

const noProgress = { started: () => {}, phase: () => {} };

describe("paddockGit", () => {
  let root: string;
  let repo: string;

  beforeEach(async () => {
    root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "padcode-git-"));
    repo = NodePath.join(root, "repo");
    await git(root, "init", "--quiet", "-b", "main", repo);
    await NodeFSP.writeFile(NodePath.join(repo, "tracked.txt"), "one\n");
    await git(repo, "add", "tracked.txt");
    await git(repo, "commit", "--quiet", "-m", "initial");
  });

  afterEach(async () => {
    await NodeFSP.rm(root, { recursive: true, force: true });
  });

  it("reports a folder outside a repository as not a repo", async () => {
    const status = await readGitStatus(exec, root);
    expect(status.isRepo).toBe(false);
    expect(await readGitBranch(exec, root)).toEqual({ refName: null, isRepo: false });
    expect((await listGitRefs(exec, { cwd: root })).isRepo).toBe(false);
  });

  it("counts tracked and untracked changes", async () => {
    await NodeFSP.writeFile(NodePath.join(repo, "tracked.txt"), "one\ntwo\n");
    await NodeFSP.writeFile(NodePath.join(repo, "new file.txt"), "a\nb\nc\n");
    const status = await readGitStatus(exec, repo);
    expect(status).toMatchObject({
      isRepo: true,
      refName: "main",
      isDefaultRef: true,
      hasWorkingTreeChanges: true,
      hasPrimaryRemote: false,
      hasUpstream: false,
      pr: null,
    });
    expect(status.workingTree.files).toEqual([
      { path: "new file.txt", insertions: 3, deletions: 0 },
      { path: "tracked.txt", insertions: 1, deletions: 0 },
    ]);
    expect(status.workingTree.insertions).toBe(4);
    expect(await git(repo, "status", "--porcelain")).toContain("?? ");
  });

  it("lists, creates and switches branches", async () => {
    await createGitRef(exec, { cwd: repo, refName: "feature", switchRef: false });
    const refs = await listGitRefs(exec, { cwd: repo });
    expect(refs.refs.map((ref) => [ref.name, ref.current])).toEqual([
      ["main", true],
      ["feature", false],
    ]);
    expect(await switchGitRef(exec, { cwd: repo, refName: "feature" })).toEqual({
      refName: "feature",
    });
    expect(await readGitBranch(exec, repo)).toEqual({ refName: "feature", isRepo: true });
    const filtered = await listGitRefs(exec, { cwd: repo, query: "FEAT" });
    expect(filtered.refs.map((ref) => ref.name)).toEqual(["feature"]);
  });

  it("commits, pushes with a new upstream and pulls", async () => {
    const remote = NodePath.join(root, "remote.git");
    await git(root, "init", "--quiet", "--bare", remote);
    await git(repo, "remote", "add", "origin", remote);
    await NodeFSP.writeFile(NodePath.join(repo, "tracked.txt"), "changed\n");
    const phases: string[] = [];
    const result = await runGitStackedAction(
      exec,
      { cwd: repo, action: "commit_push", commitMessage: "Change tracked\n\nBody" },
      { started: () => {}, phase: (phase) => phases.push(phase) },
    );
    expect(phases).toEqual(["commit", "push"]);
    expect(result.commit).toMatchObject({ status: "created", subject: "Change tracked" });
    expect(result.push).toMatchObject({
      status: "pushed",
      branch: "main",
      upstreamBranch: "origin/main",
      setUpstream: true,
    });
    const status = await readGitStatus(exec, repo);
    expect(status).toMatchObject({
      hasUpstream: true,
      aheadCount: 0,
      hasWorkingTreeChanges: false,
    });
    expect(await pullGit(exec, repo)).toEqual({
      status: "skipped_up_to_date",
      refName: "main",
      upstreamRef: "origin/main",
    });
    const again = await runGitStackedAction(exec, { cwd: repo, action: "commit" }, noProgress);
    expect(again.commit.status).toBe("skipped_no_changes");
  });

  it("commits only the chosen files and refuses a moved checkout", async () => {
    await NodeFSP.writeFile(NodePath.join(repo, "a.txt"), "a\n");
    await NodeFSP.writeFile(NodePath.join(repo, "b.txt"), "b\n");
    const result = await runGitStackedAction(
      exec,
      { cwd: repo, action: "commit", filePaths: ["a.txt"] },
      noProgress,
    );
    expect(result.commit).toMatchObject({ status: "created", subject: "Update a.txt" });
    expect(await git(repo, "status", "--porcelain")).toBe("?? b.txt\n");
    await expect(
      runGitStackedAction(
        exec,
        { cwd: repo, action: "commit", expectedBranch: "other" },
        noProgress,
      ),
    ).rejects.toThrow("other is no longer checked out");
  });

  it("previews working-tree and branch diffs with untracked files", async () => {
    await git(repo, "switch", "--quiet", "-c", "feature");
    await NodeFSP.writeFile(NodePath.join(repo, "committed.txt"), "c\n");
    await git(repo, "add", "committed.txt");
    await git(repo, "commit", "--quiet", "-m", "feature commit");
    await NodeFSP.writeFile(NodePath.join(repo, "untracked.txt"), "u\n");

    const metadata = await readGitDiffPreview(exec, { cwd: repo, metadataOnly: true });
    const workingTree = metadata.sources.find((source) => source.kind === "working-tree")!;
    const branchRange = metadata.sources.find((source) => source.kind === "branch-range")!;
    expect(workingTree).toMatchObject({ diff: "", patchesDeferred: true, headRef: null });
    expect(workingTree.files).toEqual([
      { path: "untracked.txt", previousPath: null, changeType: "new", additions: 1, deletions: 0 },
    ]);
    expect(branchRange).toMatchObject({
      title: "Changes vs main",
      baseRef: "main",
      headRef: "feature",
    });
    expect(branchRange.files?.map((file) => file.path)).toEqual(["committed.txt", "untracked.txt"]);

    const patch = await readGitDiffPreview(exec, {
      cwd: repo,
      sourceKind: "working-tree",
      file: { path: "untracked.txt", previousPath: null, sourceKind: "working-tree" },
    });
    expect(patch.sources).toHaveLength(1);
    expect(patch.sources[0]!.diff).toContain("+u");

    const commits = await readGitBranchCommits(exec, { cwd: repo });
    expect(commits.commits.map((commit) => commit.subject)).toEqual(["feature commit"]);
    const commitPreview = await readGitDiffPreview(exec, {
      cwd: repo,
      commitSha: commits.commits[0]!.sha,
    });
    expect(commitPreview.sources[0]).toMatchObject({
      kind: "commit",
      commitSubject: "feature commit",
    });
    expect(commitPreview.sources[0]!.diff).toContain("+c");
    expect(await git(repo, "status", "--porcelain")).toBe("?? untracked.txt\n");
  });

  it("reads both sides of a changed file", async () => {
    await NodeFSP.writeFile(NodePath.join(repo, "tracked.txt"), "two\n");
    expect(
      await readGitDiffFileContents(exec, {
        cwd: repo,
        sourceKind: "working-tree",
        changeType: "change",
        baseRef: "HEAD",
        headRef: null,
        oldPath: "tracked.txt",
        newPath: "tracked.txt",
      }),
    ).toEqual({ oldContents: "one\n", newContents: "two\n" });
  });
  it("commits a resolved merge", async () => {
    await git(repo, "switch", "--quiet", "-c", "other");
    await NodeFSP.writeFile(NodePath.join(repo, "tracked.txt"), "other\n");
    await git(repo, "commit", "--quiet", "-am", "other");
    await git(repo, "switch", "--quiet", "main");
    await NodeFSP.writeFile(NodePath.join(repo, "tracked.txt"), "main\n");
    await git(repo, "commit", "--quiet", "-am", "main");
    expect((await exec({ command: ["git", "merge", "other"], cwd: repo })).exitCode).not.toBe(0);
    await NodeFSP.writeFile(NodePath.join(repo, "tracked.txt"), "resolved\n");
    const result = await runGitStackedAction(
      exec,
      { cwd: repo, action: "commit", commitMessage: "Merge other" },
      noProgress,
    );
    expect(result.commit).toMatchObject({ status: "created", subject: "Merge other" });
    expect((await git(repo, "rev-list", "--parents", "-1", "HEAD")).trim().split(" ")).toHaveLength(
      3,
    );
  });

  it("reads branch totals and branch-range contents against the remote default", async () => {
    const remote = NodePath.join(root, "remote.git");
    await git(root, "init", "--quiet", "--bare", remote);
    await git(repo, "remote", "add", "origin", remote);
    await git(repo, "push", "--quiet", "-u", "origin", "main");
    await git(repo, "remote", "set-head", "origin", "main");
    await git(repo, "switch", "--quiet", "-c", "feature");
    await NodeFSP.mkdir(NodePath.join(repo, "sub"));
    await NodeFSP.writeFile(NodePath.join(repo, "sub", "a.txt"), "a\n");
    await git(repo, "add", "sub/a.txt");
    await git(repo, "commit", "--quiet", "-m", "add a");
    await NodeFSP.writeFile(NodePath.join(repo, "tracked.txt"), "uncommitted\n");
    const sub = NodePath.join(repo, "sub");

    expect(await readGitStatus(exec, sub)).toMatchObject({
      refName: "feature",
      isDefaultRef: false,
      hasPrimaryRemote: true,
      aheadOfDefaultCount: 1,
      branchChanges: { baseRef: "origin/main", insertions: 2, deletions: 1 },
    });
    const preview = await readGitDiffPreview(exec, { cwd: sub, metadataOnly: true });
    const branchRange = preview.sources.find((source) => source.kind === "branch-range")!;
    expect(branchRange.baseRef).toBe("origin/main");
    expect(branchRange.files?.map((file) => file.path)).toEqual(["sub/a.txt", "tracked.txt"]);
    expect(
      await readGitDiffFileContents(exec, {
        cwd: sub,
        sourceKind: "branch-range",
        changeType: "change",
        baseRef: "origin/main",
        headRef: "feature",
        oldPath: "tracked.txt",
        newPath: "tracked.txt",
      }),
    ).toEqual({ oldContents: "one\n", newContents: "uncommitted\n" });

    await git(repo, "checkout", "--quiet", "--", "tracked.txt");
    await git(repo, "push", "--quiet", "-u", "origin", "feature");
    await git(repo, "switch", "--quiet", "main");
    await git(repo, "branch", "--quiet", "-D", "feature");
    expect(await switchGitRef(exec, { cwd: repo, refName: "origin/feature" })).toEqual({
      refName: "feature",
    });
    expect((await git(repo, "rev-parse", "--abbrev-ref", "feature@{upstream}")).trim()).toBe(
      "origin/feature",
    );

    expect(await fetchGitRemote(exec, repo)).toBe(false);
    const other = NodePath.join(root, "other");
    await git(root, "clone", "--quiet", remote, other);
    await NodeFSP.writeFile(NodePath.join(other, "b.txt"), "b\n");
    await git(other, "add", "b.txt");
    await git(other, "commit", "--quiet", "-m", "b");
    await git(other, "push", "--quiet");
    expect(await fetchGitRemote(exec, repo)).toBe(true);
  });

  it("creates worktrees under the worktrees root and removes them", async () => {
    const worktrees = NodePath.join(root, "worktrees");
    await createGitRef(exec, { cwd: repo, refName: "t3", switchRef: false });
    const branch = temporaryWorktreeBranchName();
    expect(branch).toMatch(/^t3\/[0-9a-f]{8}$/);
    const flat = branch.replace("/", "-");
    const created = await createGitWorktree(
      exec,
      { cwd: repo, refName: "", newRefName: branch },
      worktrees,
    );
    expect(created.worktree.refName).toBe(flat);
    expect(NodePath.dirname(created.worktree.path)).toBe(NodePath.join(worktrees, "repo"));
    expect(NodePath.basename(created.worktree.path)).toMatch(new RegExp(`^${flat}-[0-9a-f]{16}$`));
    expect((await git(created.worktree.path, "symbolic-ref", "--short", "HEAD")).trim()).toBe(flat);
    expect((await git(repo, "config", `branch.${flat}.t3-merge-base`)).trim()).toBe("main");

    const nested = await createGitWorktree(
      exec,
      { cwd: repo, refName: "main", newRefName: "feature/a-rather-long-branch-name" },
      worktrees,
    );
    expect(nested.worktree.refName).toBe("feature/a-rather-long-branch-name");
    expect(NodePath.basename(nested.worktree.path)).toMatch(
      /^feature-a-rather-long-b-[0-9a-f]{16}$/,
    );

    await expect(
      createGitWorktree(
        exec,
        { cwd: repo, refName: "missing", newRefName: "t3/0000ffff" },
        worktrees,
      ),
    ).rejects.toMatchObject({ _tag: "GitCommandError", operation: "createWorktree" });
    expect(await git(repo, "branch", "--list", "t3-0000ffff")).toBe("");

    await removeGitWorktree(exec, { cwd: repo, path: created.worktree.path, force: true });
    expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain(created.worktree.path);
    expect(await git(repo, "branch", "--list", flat)).not.toBe("");

    await NodeFSP.writeFile(NodePath.join(nested.worktree.path, "draft.txt"), "draft\n");
    await discardGitWorktree(exec, {
      cwd: repo,
      path: nested.worktree.path,
      branch: nested.worktree.refName,
    });
    expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain(nested.worktree.path);
    expect(await git(repo, "branch", "--list", nested.worktree.refName)).toBe("");
  });
});
