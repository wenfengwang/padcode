// @effect-diagnostics nodeBuiltinImport:off - The publish test runs the real script under sh with stub gh and git.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ExecRequest, ExecResult } from "@paddockai/client";
import { describe, expect, it } from "vite-plus/test";

import type { GitExec } from "./paddockGit.ts";
import {
  checkoutPullRequest,
  ghApi,
  ghGraphQl,
  ghJson,
  isPaddockGitHubError,
  PaddockGitHubError,
  publishRepository,
  readBranchPullRequest,
  resolvePullRequest,
  runGh,
} from "./paddockGitHub.ts";
import * as Schema from "effect/Schema";

function result(stdout: string, exitCode = 0, stderr = ""): ExecResult {
  return { exitCode, stdout, stderr, signal: null } as ExecResult;
}

function fakeExec(answers: ReadonlyArray<ExecResult>) {
  const requests: ExecRequest[] = [];
  const exec: GitExec = async (request) => {
    requests.push(request);
    const answer = answers[requests.length - 1];
    if (answer === undefined) throw new Error(`unexpected exec ${request.command.join(" ")}`);
    return answer;
  };
  return { exec, requests };
}

const pull = {
  number: 42,
  title: "Add the thing",
  url: "https://github.com/acme/app/pull/42",
  baseRefName: "main",
  headRefName: "feature/thing",
  state: "OPEN",
  isDraft: true,
  isCrossRepository: false,
  updatedAt: "2026-12-09T10:00:00Z",
};

describe("readBranchPullRequest", () => {
  it("maps the newest pull request of the branch to the git status shape", async () => {
    const { exec, requests } = fakeExec([result(JSON.stringify([pull]))]);
    await expect(readBranchPullRequest(exec, "/work", "feature/thing")).resolves.toEqual({
      number: 42,
      title: "Add the thing",
      url: "https://github.com/acme/app/pull/42",
      baseRef: "main",
      headRef: "feature/thing",
      state: "open",
      isDraft: true,
      updatedAt: "2026-12-09T10:00:00Z",
    });
    expect(requests[0]).toMatchObject({
      cwd: "/work",
      command: expect.arrayContaining(["gh", "pr", "list", "--head", "feature/thing"]),
      env: expect.objectContaining({ GH_PROMPT_DISABLED: "1" }),
    });
  });

  it("skips pull requests from forks that reuse the branch name", async () => {
    const fork = { ...pull, number: 77, isCrossRepository: true };
    const { exec } = fakeExec([result(JSON.stringify([fork, pull]))]);
    await expect(readBranchPullRequest(exec, "/work", "main")).resolves.toMatchObject({
      number: 42,
    });
    const { exec: forksOnly } = fakeExec([result(JSON.stringify([fork]))]);
    await expect(readBranchPullRequest(forksOnly, "/work", "main")).resolves.toBeNull();
  });

  it("answers null when the branch has no pull request", async () => {
    const { exec } = fakeExec([result("[]")]);
    await expect(readBranchPullRequest(exec, "/work", "main")).resolves.toBeNull();
  });

  it("reports a missing GitHub login as unauthenticated", async () => {
    const { exec } = fakeExec([
      result("", 4, "To get started with GitHub CLI, please run:  gh auth login"),
    ]);
    const error = await readBranchPullRequest(exec, "/work", "main").catch((cause) => cause);
    expect(error).toBeInstanceOf(PaddockGitHubError);
    expect(error).toMatchObject({ failure: "unauthenticated" });
  });

  it("reports a sandbox without gh", async () => {
    const { exec } = fakeExec([result("", 127, "sh: 1: gh: not found")]);
    await expect(readBranchPullRequest(exec, "/work", "main")).rejects.toMatchObject({
      failure: "gh_missing",
    });
  });
});

describe("resolvePullRequest", () => {
  it("resolves a merged pull request by reference", async () => {
    const { exec, requests } = fakeExec([result(JSON.stringify({ ...pull, state: "MERGED" }))]);
    const resolved = await resolvePullRequest(exec, "/work", "#42");
    expect(resolved.pullRequest).toMatchObject({
      number: 42,
      state: "merged",
      headBranch: "feature/thing",
    });
    expect(requests[0]!.command.slice(0, 3)).toEqual(["gh", "pr", "view"]);
    expect(requests[0]!.command.slice(-2)).toEqual(["--", "#42"]);
  });

  it("reports an unknown pull request as not found", async () => {
    const { exec } = fakeExec([
      result("", 1, "GraphQL: Could not resolve to a PullRequest with the number of 9."),
    ]);
    await expect(resolvePullRequest(exec, "/work", "9")).rejects.toMatchObject({
      failure: "not_found",
    });
  });
});

describe("checkoutPullRequest", () => {
  it("checks the pull request out in the thread's checkout", async () => {
    const { exec, requests } = fakeExec([result(JSON.stringify(pull)), result("feature/thing\n")]);
    const prepared = await checkoutPullRequest(
      exec,
      { cwd: "/work", reference: "42", mode: "local" },
      "/wt",
    );
    expect(prepared).toMatchObject({ branch: "feature/thing", worktreePath: null });
    expect(requests[1]!.command.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(requests[1]!.command.at(-1)).toBe("42");
  });

  it("checks a same-repository pull request out into a new worktree", async () => {
    const { exec, requests } = fakeExec([
      result(JSON.stringify(pull)),
      result("feature/thing\ntrue\n"),
      result("/wt/app/feature-thing-0123456789abcdef\u0001feature/thing"),
    ]);
    const prepared = await checkoutPullRequest(
      exec,
      { cwd: "/work", reference: "42", mode: "worktree" },
      "/wt",
    );
    expect(prepared).toMatchObject({
      branch: "feature/thing",
      worktreePath: "/wt/app/feature-thing-0123456789abcdef",
      isOnPullRequestHead: true,
    });
    expect(requests[1]!.command.slice(-4)).toEqual(["42", "feature/thing", "feature/thing", ""]);
    expect(requests[2]!.command.slice(4)).toEqual([
      "feature/thing",
      "",
      "",
      "",
      "",
      "../wt",
      "feature-thing",
      "",
      "",
    ]);
  });

  it("reuses the worktree a fork's pull request branch is checked out in", async () => {
    const { exec, requests } = fakeExec([
      result(JSON.stringify({ ...pull, isCrossRepository: true })),
      result("t3code/pr-42/feature/thing\nfalse\n/wt/app/existing"),
    ]);
    const prepared = await checkoutPullRequest(
      exec,
      { cwd: "/work", reference: "42", mode: "worktree" },
      "/wt",
    );
    expect(prepared).toMatchObject({
      branch: "t3code/pr-42/feature/thing",
      worktreePath: "/wt/app/existing",
      isOnPullRequestHead: false,
    });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.command.slice(-2)).toEqual([
      "t3code/pr-42/feature/thing",
      "t3code-pr-42-feature-thing",
    ]);
  });
});

const GIT_STUB = `#!/bin/sh
printf 'git' >> "$STUB_LOG"; for a in "$@"; do printf '\\037%s' "$a" >> "$STUB_LOG"; done; echo >> "$STUB_LOG"
case "$1 $2" in
  "rev-parse --show-toplevel") pwd ;;
  "remote ") ;;
  "remote get-url") echo https://github.com/acme/app.git ;;
  "symbolic-ref --quiet") echo main ;;
esac
exit 0
`;

const GH_STUB = `#!/bin/sh
printf 'gh' >> "$STUB_LOG"; for a in "$@"; do printf '\\037%s' "$a" >> "$STUB_LOG"; done; echo >> "$STUB_LOG"
if [ "$1 $2" = "repo view" ]; then printf 'acme/app\\nhttps://github.com/acme/app\\ngit@github.com:acme/app.git\\n'; fi
exit 0
`;

describe("publishRepository", () => {
  it("runs gh repo create with the visibility, remote and repository in place", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "padcode-publish-"));
    try {
      const bin = NodePath.join(dir, "bin");
      await NodeFSP.mkdir(bin);
      await NodeFSP.writeFile(NodePath.join(bin, "git"), GIT_STUB, { mode: 0o755 });
      await NodeFSP.writeFile(NodePath.join(bin, "gh"), GH_STUB, { mode: 0o755 });
      const log = NodePath.join(dir, "log");
      const exec: GitExec = (request) =>
        new Promise((resolve) => {
          NodeChildProcess.execFile(
            request.command[0]!,
            request.command.slice(1),
            {
              cwd: dir,
              env: {
                ...process.env,
                ...request.env,
                PATH: `${bin}:${process.env.PATH}`,
                STUB_LOG: log,
              },
            },
            (error, stdout, stderr) =>
              resolve({
                exitCode: error === null ? 0 : typeof error.code === "number" ? error.code : 1,
                stdout,
                stderr,
                signal: null,
              } as ExecResult),
          );
        });
      const published = await publishRepository(exec, {
        cwd: dir,
        provider: "github" as never,
        repository: "acme/app; rm -rf /",
        visibility: "public",
        remoteName: "upstream",
        protocol: "ssh",
      });
      expect(published).toEqual({
        repository: {
          provider: "github",
          nameWithOwner: "acme/app",
          url: "https://github.com/acme/app",
          sshUrl: "git@github.com:acme/app.git",
        },
        remoteName: "upstream",
        remoteUrl: "https://github.com/acme/app.git",
        branch: "main",
        status: "pushed",
      });
      const calls = (await NodeFSP.readFile(log, "utf8"))
        .trim()
        .split("\n")
        .map((line) => line.split("\u001f"));
      expect(calls).toContainEqual([
        "gh",
        "repo",
        "create",
        "--public",
        "--source",
        ".",
        "--remote",
        "upstream",
        "--",
        "acme/app; rm -rf /",
      ]);
      expect(calls).toContainEqual([
        "git",
        "remote",
        "set-url",
        "upstream",
        "https://github.com/acme/app.git",
      ]);
      expect(calls).toContainEqual([
        "git",
        "push",
        "--quiet",
        "--set-upstream",
        "upstream",
        "main",
      ]);
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses hosts other than GitHub", async () => {
    const { exec, requests } = fakeExec([]);
    await expect(
      publishRepository(exec, {
        cwd: "/work",
        provider: "gitlab" as never,
        repository: "acme/app",
        visibility: "private",
      }),
    ).rejects.toMatchObject({ failure: "unsupported" });
    expect(requests).toHaveLength(0);
  });
});

describe("ghGraphQl", () => {
  it("sends the query and variables as the request body, not on the command line", async () => {
    const { exec, requests } = fakeExec([
      result(JSON.stringify({ data: { viewer: { login: "me" } } })),
    ]);
    const data = await ghGraphQl(
      exec,
      "viewer",
      "/work",
      { query: "query($n: Int!) { viewer { login } }", variables: { n: 1 } },
      Schema.Struct({ viewer: Schema.Struct({ login: Schema.String }) }),
    );
    expect(data.viewer.login).toBe("me");
    expect(requests[0]!.command).toEqual([
      "gh",
      "api",
      "--method",
      "POST",
      "--input",
      "-",
      "graphql",
    ]);
    expect(JSON.parse(requests[0]!.stdin as string)).toEqual({
      query: "query($n: Int!) { viewer { login } }",
      variables: { n: 1 },
    });
  });
});

describe("gh runner", () => {
  it("returns stdout and keeps the arguments apart", async () => {
    const { exec, requests } = fakeExec([result("ok\n")]);
    await expect(runGh(exec, "probe", "/work", ["pr", "view", "--json", "a b"])).resolves.toBe(
      "ok\n",
    );
    expect(requests[0]!.command).toEqual(["gh", "pr", "view", "--json", "a b"]);
  });

  it("fails with a typed error that names the operation", async () => {
    const { exec } = fakeExec([result("", 1, "HTTP 500: boom")]);
    const error = await runGh(exec, "probe", "/work", ["api", "x"]).catch((cause) => cause);
    expect(isPaddockGitHubError(error)).toBe(true);
    expect(error).toMatchObject({ operation: "probe", failure: "command_failed" });
  });

  it("rejects output that does not match the schema", async () => {
    const { exec } = fakeExec([result(JSON.stringify({ number: "x" }))]);
    await expect(
      ghJson(exec, "probe", "/work", ["pr", "view"], Schema.Struct({ number: Schema.Int })),
    ).rejects.toMatchObject({ failure: "invalid_response" });
  });

  it("sends a REST body on stdin to the given host", async () => {
    const { exec, requests } = fakeExec([result(JSON.stringify({ id: 7 }))]);
    const answer = await ghApi(
      exec,
      "comment",
      "/work",
      {
        path: "repos/acme/app/issues/1/comments",
        method: "POST",
        body: { body: "hi" },
        hostname: "github.example.com",
      },
      Schema.Struct({ id: Schema.Int }),
    );
    expect(answer.id).toBe(7);
    expect(requests[0]!.command).toEqual([
      "gh",
      "api",
      "--hostname",
      "github.example.com",
      "--method",
      "POST",
      "--input",
      "-",
      "repos/acme/app/issues/1/comments",
    ]);
    expect(requests[0]!.stdin).toBe(JSON.stringify({ body: "hi" }));
  });
});
