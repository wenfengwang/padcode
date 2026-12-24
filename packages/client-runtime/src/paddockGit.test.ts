// @effect-diagnostics nodeBuiltinImport:off - The tests run real git through child processes in a temporary folder.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { EnvironmentId, type GitActionProgressEvent } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { createPaddockSandboxActivity } from "./state/paddockSandbox.ts";
import { createPaddockVcsAtoms } from "./state/paddockVcs.ts";
import { isAtomCommandInterrupted, runAtomCommand } from "./state/runtime.ts";
import { mFallback } from "gt-i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createWorktreeSetup,
  type SetupDecision,
  type SetupRequest,
} from "./paddockWorktreeSetup.ts";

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
  readGitPush,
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

const commands: Parameters<typeof runGitStackedAction>[0] = {
  exec,
  push: async ({ cwd, upstream }) => {
    if (!upstream) throw new Error("Expected a new upstream");
    await git(cwd, "push", "-qu", "--", upstream.remote, upstream.branch);
  },
};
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
      commands,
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
    const again = await runGitStackedAction(commands, { cwd: repo, action: "commit" }, noProgress);
    expect(again.commit.status).toBe("skipped_no_changes");
  });

  it("reports a failed pre-push while pushing and drops pending events on cancellation", async () => {
    const remote = NodePath.join(root, "remote.git");
    await git(root, "init", "--quiet", "--bare", remote);
    await git(repo, "remote", "add", "origin", remote);
    const target = { environmentId: EnvironmentId.make("agt_push"), cwd: repo };
    const registry = AtomRegistry.make();
    const start = { kind: "hook_started", hookName: "pre-push" };
    const finish = { kind: "hook_finished", hookName: "pre-push", exitCode: 7, durationMs: 3 };
    const frames = [start, finish, { kind: "exit", exitCode: 1, signal: null }]
      .map((e) => JSON.stringify(e) + "\n")
      .join("");
    let requestSignal: AbortSignal | undefined;
    const { vcsActionManager } = createPaddockVcsAtoms({
      exec: () => exec,
      pushInAgent: async (_agent, _input, signal) => {
        requestSignal = signal;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(frames.slice(0, 9)));
              controller.enqueue(new TextEncoder().encode(frames.slice(9)));
              controller.close();
            },
          }),
        );
      },
      sandbox: createPaddockSandboxActivity({ readAgents: async () => [] }),
      paddockClient: () => {
        throw new Error("unexpected session");
      },
      gitHubStatusAtom: Atom.make(AsyncResult.success({ connected: false, needsReconnect: false })),
      isActive: () => true,
      subscribeWake: () => () => {},
      commitIdentity: () => undefined,
    });
    const state = () => registry.get(vcsActionManager.stateAtom(target));
    for (const cancel of [false, true]) {
      const controller = new AbortController();
      const events: GitActionProgressEvent[] = [];
      const result = await runAtomCommand(
        registry,
        vcsActionManager.runStackedAction(target),
        {
          actionId: cancel ? "cancel" : "fail",
          action: "push",
          onProgress: (event) => {
            events.push(event);
            if (event.kind === "hook_started" && cancel) controller.abort();
          },
        },
        { signal: controller.signal, reportFailure: false },
      );
      expect(events.map((event) => event.kind)).toEqual([
        "action_started",
        "phase_started",
        "hook_started",
        ...(cancel ? [] : ["hook_finished", "action_failed"]),
      ]);
      expect(state()).toMatchObject({ isRunning: false, hookName: null });
      if (cancel) {
        expect(isAtomCommandInterrupted(result)).toBe(true);
        expect(requestSignal?.aborted).toBe(true);
        expect(state().error).toBeNull();
      } else {
        expect(AsyncResult.isFailure(result)).toBe(true);
        expect(events[3]).toMatchObject(finish);
        expect(state().error).toMatch(/pre-push.*7/);
      }
    }
    registry.dispose();
  });

  it("never infers hook completion or push success from a truncated or killed stream", async () => {
    const start = { kind: "hook_started", hookName: "pre-push" };
    for (const [end, reason] of [
      ["", /without an exit status/],
      ['{"kind":"exit","exitCode":null,"signal":"SIGKILL"}\n', /SIGKILL/],
    ] as const) {
      const hook = vi.fn();
      const response = new Response(JSON.stringify(start) + "\n" + end);
      await expect(readGitPush(response, repo, new AbortController().signal, hook)).rejects.toThrow(
        reason,
      );
      expect(hook.mock.calls).toEqual([[start]]);
    }
  });

  it("commits only the chosen files and refuses a moved checkout", async () => {
    await NodeFSP.writeFile(NodePath.join(repo, "a.txt"), "a\n");
    await NodeFSP.writeFile(NodePath.join(repo, "b.txt"), "b\n");
    const result = await runGitStackedAction(
      commands,
      { cwd: repo, action: "commit", filePaths: ["a.txt"] },
      noProgress,
    );
    expect(result.commit).toMatchObject({ status: "created", subject: "Update a.txt" });
    expect(await git(repo, "status", "--porcelain")).toBe("?? b.txt\n");
    await expect(
      runGitStackedAction(
        commands,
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
      commands,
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

  describe("worktree setup", () => {
    const agent = EnvironmentId.make("agt_1");
    const command = "printf 'one'\nprintf 'two'";
    const config = (text: string) =>
      JSON.stringify({
        worktreeLayout: { create: "not a setup command" },
        scripts: [
          { name: "Manual", command: "manual" },
          { name: "Setup", command: text, runOnWorktreeCreate: true },
        ],
      });
    async function fixture() {
      const account = { userId: "alice", projectId: "p", paddockBaseUrl: "https://example.test" };
      const state = { account, canUseTerminal: true, exitCode: 0 };
      const decisions = new Map<string, string>();
      const load = vi.fn(async (key: string) => decisions.get(key) ?? null);
      const save = vi.fn(async (key: string, value: string) => {
        decisions.set(key, value);
      });
      const confirm = vi
        .fn<(_: SetupRequest) => Promise<SetupDecision>>()
        .mockResolvedValue("remember");
      const report = vi.fn();
      const scripts: Parameters<GitExec>[0][] = [];
      const prepare = createWorktreeSetup({
        account: () => state.account,
        access: () => ({
          canReadFiles: true,
          canWriteFiles: true,
          canOperateThreads: true,
          canReadUsage: true,
          canUseTerminal: state.canUseTerminal,
          isPending: false,
          error: null,
        }),
        readFile: async (_, { cwd, relativePath }) => {
          const contents = await NodeFSP.readFile(NodePath.join(cwd, relativePath), "utf8");
          return {
            contents,
            exists: true,
            byteLength: contents.length,
            truncated: false,
            relativePath,
          };
        },
        exec: () => async (request) => {
          if (request.command.length === 5) return exec(request);
          if (request.command.at(-1) !== command) throw new Error("Unexpected fixture command");
          const result = await exec(request);
          if (result.stdout === "onetwo") scripts.push(request);
          return { ...result, exitCode: state.exitCode || result.exitCode };
        },
        digest: async (value) => value,
        load,
        save,
        confirm,
        report,
        resolve: mFallback,
      });
      await NodeFSP.writeFile(NodePath.join(repo, "t3.json"), config(command));
      await git(repo, "add", "t3.json");
      await git(repo, "commit", "-qm", "setup");
      let n = 0;
      const create = async () =>
        (
          await createGitWorktree(
            exec,
            { cwd: repo, refName: "main", newRefName: `test-${++n}` },
            NodePath.join(root, "worktrees"),
          )
        ).worktree.path;
      return { prepare, create, confirm, report, scripts, load, save, state };
    }

    it("reads the new checkout, remembers only an explicit approval for the same tree and command", async () => {
      const { prepare, create, confirm, scripts, save } = await fixture();
      const path = await create();
      await NodeFSP.writeFile(NodePath.join(repo, "t3.json"), config("other"));
      await prepare(agent, repo)(path, true);
      expect(confirm).toHaveBeenCalledWith({ path, command, remote: false });
      expect(scripts).toEqual([
        expect.objectContaining({
          command: ["/bin/sh", "-c", expect.any(String), "sh", path, expect.any(String), command],
          cwd: path,
          env: { T3CODE_PROJECT_ROOT: repo, T3CODE_WORKTREE_PATH: path },
        }),
      ]);
      expect(save).toHaveBeenCalledTimes(1);
      await prepare(agent, repo)(await create(), true);
      expect(confirm).toHaveBeenCalledTimes(1);
      await NodeFSP.writeFile(NodePath.join(repo, "tracked.txt"), "changed");
      await git(repo, "commit", "-qm", "different tree", "tracked.txt");
      confirm.mockResolvedValue("once");
      await prepare(agent, repo)(await create(), true);
      await prepare(agent, repo)(await create(), true);
      expect(confirm).toHaveBeenCalledTimes(3);
      expect(save).toHaveBeenCalledTimes(1);
      await git(repo, "commit", "-qm", "different command", "t3.json");
      confirm.mockResolvedValue("skip");
      await prepare(agent, repo)(await create(), true);
      expect(confirm).toHaveBeenLastCalledWith(expect.objectContaining({ command: "other" }));
      expect(scripts).toHaveLength(4);
    });

    it("never reads or persists approval for a remote start and isolates the principal, project, agent and repository", async () => {
      const { prepare, create, confirm, scripts, load, save, state } = await fixture();
      await prepare(agent, repo)(await create(), true);
      await prepare(agent, repo)(await create(), false);
      expect(confirm).toHaveBeenLastCalledWith(expect.objectContaining({ remote: true }));
      expect(load).toHaveBeenCalledTimes(1);
      expect(save).toHaveBeenCalledTimes(1);
      confirm.mockResolvedValue("skip");
      await prepare(EnvironmentId.make("agt_2"), repo)(await create(), true);
      await prepare(agent, `${repo}/other`)(await create(), true);
      state.account = { ...state.account, projectId: "other" };
      await prepare(agent, repo)(await create(), true);
      state.account = { ...state.account, projectId: "p", userId: "bob" };
      await prepare(agent, repo)(await create(), true);
      expect(confirm).toHaveBeenCalledTimes(6);
      expect(scripts).toHaveLength(2);
    });

    it("stops on a changed command, dirty tree, lost grant or account switch while the prompt is open", async () => {
      const { prepare, create, confirm, scripts, save, state } = await fixture();
      confirm.mockImplementationOnce(async ({ path }) => {
        await NodeFSP.writeFile(NodePath.join(path, "t3.json"), config("changed"));
        return "remember";
      });
      await prepare(agent, repo)(await create(), true);
      confirm.mockImplementationOnce(async ({ path }) => {
        await NodeFSP.writeFile(NodePath.join(path, "untracked"), "changed");
        return "remember";
      });
      await prepare(agent, repo)(await create(), true);
      confirm.mockImplementationOnce(async () => {
        state.account = { ...state.account, userId: "bob" };
        return "remember";
      });
      await prepare(agent, repo)(await create(), true);
      confirm.mockImplementationOnce(async () => {
        state.canUseTerminal = false;
        return "remember";
      });
      await prepare(agent, repo)(await create(), true);
      await prepare(agent, repo)(await create(), true);
      expect(confirm).toHaveBeenCalledTimes(4);
      expect(scripts).toHaveLength(0);
      expect(save).not.toHaveBeenCalled();
    });

    it("ignores layout commands and ordinary actions, and refuses a dirty checkout even with prior approval", async () => {
      const { prepare, create, confirm, scripts } = await fixture();
      await prepare(agent, repo)(await create(), true);
      const path = await create();
      await NodeFSP.writeFile(NodePath.join(path, "tracked.txt"), "uncommitted");
      await prepare(agent, repo)(path, true);
      await NodeFSP.writeFile(
        NodePath.join(repo, "t3.json"),
        JSON.stringify({
          worktreeLayout: { create: "layout", remove: "remove" },
          scripts: [{ name: "Manual", command: "manual" }],
        }),
      );
      await git(repo, "commit", "-qm", "no automatic setup", "t3.json");
      await prepare(agent, repo)(await create(), true);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(scripts).toHaveLength(1);
    });

    it("reports failure without retrying, discarding the worktree or approving future runs", async () => {
      const { prepare, create, scripts, save, report, state } = await fixture();
      state.exitCode = 1;
      const path = await create();
      await prepare(agent, repo)(path, true);
      expect(scripts).toHaveLength(1);
      expect(report).toHaveBeenCalledWith("Worktree created, but setup did not complete.");
      expect(save).not.toHaveBeenCalled();
      expect(await readGitBranch(exec, path)).toMatchObject({ isRepo: true });
    });
  });

  it("treats an explicit remote-tracking ref as remote even without a fetch", async () => {
    await git(repo, "update-ref", "refs/remotes/origin/topic", "HEAD");
    const created = await createGitWorktree(
      exec,
      { cwd: repo, refName: "origin/topic", newRefName: "work" },
      NodePath.join(root, "worktrees"),
    );
    expect(created.localBase).toBe(false);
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
    expect(created.localBase).toBe(true);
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
