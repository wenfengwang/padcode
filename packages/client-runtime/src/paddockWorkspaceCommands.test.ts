// @effect-diagnostics nodeBuiltinImport:off - The clone tests run real git through child processes in a temporary folder.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ExecRequest, ExecResult } from "@paddockai/client";
import { EnvironmentId, ProjectId, SourceControlProviderKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import type { GitExec } from "./paddockGit.ts";
import {
  agentCloneFolder,
  agentCloneUrl,
  agentRemoteSourceReadiness,
  cloneRepositoryInAgent,
  createAgentWorkspaceCommands,
  agentScratchProject,
  agentNewRepositoryFolder,
  agentNewRepositoryPublishTargets,
  createRepositoryInAgent,
  resolveDraftAgent,
} from "./paddockWorkspaceCommands.ts";
import { runAtomCommand } from "./state/runtime.ts";

const IDENTITY = {
  GIT_AUTHOR_NAME: "Padcode Test",
  GIT_AUTHOR_EMAIL: "test@padcode.invalid",
  GIT_COMMITTER_NAME: "Padcode Test",
  GIT_COMMITTER_EMAIL: "test@padcode.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

function localExec(
  cwd: string,
  identity: Record<string, string> = IDENTITY,
  extraEnv: Record<string, string> = {},
): GitExec {
  return (request) =>
    new Promise((resolve) => {
      const child = NodeChildProcess.spawn(request.command[0]!, request.command.slice(1), {
        cwd,
        env: { ...process.env, ...identity, ...request.env, ...extraEnv },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += String(chunk)));
      child.stderr.on("data", (chunk) => (stderr += String(chunk)));
      child.on("close", (exitCode, signal) =>
        resolve({ exitCode, signal, stdout, stderr, truncated: false, durationMs: 0 }),
      );
    });
}

const agent = EnvironmentId.make("agt_1");

describe("agent clone URLs and folders", () => {
  it("clones over HTTPS without the login a pasted URL carries", () => {
    expect(agentCloneUrl("git@github.com:acme/app.git")).toBe("https://github.com/acme/app.git");
    expect(agentCloneUrl(" https://me:ghp_secret@github.com/acme/app.git ")).toBe(
      "https://github.com/acme/app.git",
    );
    expect(agentCloneUrl("https://github.com/acme/app.git?token=secret")).toBe(
      "https://github.com/acme/app.git",
    );
    expect(agentCloneUrl("ssh://git@gitlab.example.com:2222/acme/app.git")).toBe(
      "ssh://git@gitlab.example.com:2222/acme/app.git",
    );
    expect(agentCloneUrl("/srv/git/app.git")).toBe("/srv/git/app.git");
  });

  it("puts a clone in the agent's workspace under the repository's name", () => {
    expect(agentCloneFolder("https://github.com/acme/app.git")).toBe("/home/user/workspace/app");
    expect(agentCloneFolder("https://github.com/acme/app", "acme/web-app")).toBe(
      "/home/user/workspace/web-app",
    );
    expect(agentCloneFolder("git@github.com:acme/app.git")).toBe("/home/user/workspace/app");
    expect(agentCloneFolder("https://github.com")).toBeNull();
  });

  it("offers GitHub only once GitHub is connected", () => {
    const github = SourceControlProviderKind.make("github");
    const disconnected = agentRemoteSourceReadiness({ connected: false, needsReconnect: false });
    expect(disconnected("url").ready).toBe(true);
    expect(disconnected(github)).toMatchObject({ ready: false, hint: expect.any(String) });
    expect(agentRemoteSourceReadiness(null)(github).ready).toBe(false);
    expect(
      agentRemoteSourceReadiness({ connected: true, needsReconnect: true })(github).ready,
    ).toBe(false);
    const connected = agentRemoteSourceReadiness({ connected: true, needsReconnect: false });
    expect(connected(github)).toEqual({ ready: true, hint: null });
    expect(connected(SourceControlProviderKind.make("gitlab")).ready).toBe(false);
  });
});

describe("resolveDraftAgent", () => {
  it("takes the agent on screen, else the one the user last used, else the only agent", () => {
    expect(resolveDraftAgent({ agents: ["a", "b"], onScreen: "b", lastUsed: "a" })).toBe("b");
    expect(resolveDraftAgent({ agents: ["a", "b"], onScreen: "gone", lastUsed: "a" })).toBe("a");
    expect(resolveDraftAgent({ agents: ["a"], lastUsed: "gone" })).toBe("a");
  });

  it("leaves the choice to the user when several agents fit", () => {
    expect(resolveDraftAgent({ agents: ["a", "b"] })).toBeNull();
    expect(resolveDraftAgent({ agents: ["a", "b"], lastUsed: "gone" })).toBeNull();
    expect(resolveDraftAgent({ agents: [] })).toBeNull();
  });
});

describe("agentScratchProject", () => {
  it("is the agent's workspace folder project, not another agent's or a repository's", () => {
    const project = (environmentId: string, workspaceRoot: string) => ({
      environmentId,
      workspaceRoot,
    });
    const projects = [
      project("a", "/home/user/workspace/app"),
      project("b", "/home/user/workspace"),
      project("a", "/home/user/workspace"),
    ];
    expect(agentScratchProject(projects, "a")).toBe(projects[2]);
    expect(agentScratchProject(projects, "c")).toBeNull();
  });
});

describe("cloneRepositoryInAgent", () => {
  let root: string;
  let remote: string;
  let exec: GitExec;

  beforeEach(async () => {
    root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "padcode-clone-"));
    exec = localExec(root);
    const source = NodePath.join(root, "source");
    remote = NodePath.join(root, "remote.git");
    const git = (cwd: string, ...args: string[]) =>
      exec({ command: ["git", "-C", cwd, ...args] }).then((result) => {
        if (result.exitCode !== 0) throw new Error(result.stderr);
      });
    await git(root, "init", "--quiet", "-b", "main", source);
    await NodeFSP.writeFile(NodePath.join(source, "README.md"), "hello\n");
    await git(source, "add", "README.md");
    await git(source, "commit", "--quiet", "-m", "initial");
    await git(root, "clone", "--quiet", "--bare", source, remote);
  });

  afterEach(async () => {
    await NodeFSP.rm(root, { recursive: true, force: true });
  });

  it("clones into a new folder, creating its parents", async () => {
    const folder = NodePath.join(root, "nested", "app");
    await cloneRepositoryInAgent(exec, { remoteUrl: remote, folder });
    expect(await NodeFSP.readFile(NodePath.join(folder, "README.md"), "utf8")).toBe("hello\n");
  });

  it("keeps a folder that already holds the repository, and refuses one holding anything else", async () => {
    const folder = NodePath.join(root, "app");
    await cloneRepositoryInAgent(exec, { remoteUrl: remote, folder });
    await expect(cloneRepositoryInAgent(exec, { remoteUrl: remote, folder })).resolves.toBe(
      undefined,
    );

    const taken = NodePath.join(root, "taken");
    await NodeFSP.mkdir(taken);
    await NodeFSP.writeFile(NodePath.join(taken, "notes.txt"), "mine\n");
    await expect(
      cloneRepositoryInAgent(exec, { remoteUrl: remote, folder: taken }),
    ).rejects.toThrow(`${taken} already exists and is not empty.`);
  });

  async function shimmedGit(clone: string) {
    const shims = NodePath.join(root, "shims");
    await NodeFSP.mkdir(shims, { recursive: true });
    const realGit = (await exec({ command: ["sh", "-c", "command -v git"] })).stdout.trim();
    await NodeFSP.writeFile(
      NodePath.join(shims, "git"),
      `#!/bin/sh
if [ "$1" = clone ]; then
  "$REAL_GIT" init --quiet "$5" && "$REAL_GIT" -C "$5" remote add origin "$4"
  ${clone}
fi
exec "$REAL_GIT" "$@"
`,
      { mode: 0o755 },
    );
    return localExec(root, IDENTITY, {
      PATH: `${shims}:${process.env.PATH ?? ""}`,
      REAL_GIT: realGit,
    });
  }

  const leftovers = async () =>
    (await NodeFSP.readdir(root)).filter((entry) => entry.startsWith(".app.clone"));

  it("removes what a clone that runs out of time fetched, and says it ran out of time", async () => {
    const timedOut = await shimmedGit("exit 124");
    const folder = NodePath.join(root, "app");
    await expect(cloneRepositoryInAgent(timedOut, { remoteUrl: remote, folder })).rejects.toThrow(
      "Cloning took longer than 10 minutes and was stopped.",
    );
    await expect(NodeFSP.stat(folder)).rejects.toThrow();
    expect(await leftovers()).toEqual([]);
  });

  it("does not take a clone killed midway for a finished one", async () => {
    const killed = await shimmedGit("kill -KILL 0");
    const folder = NodePath.join(root, "app");
    await expect(cloneRepositoryInAgent(killed, { remoteUrl: remote, folder })).rejects.toThrow();

    await cloneRepositoryInAgent(exec, { remoteUrl: remote, folder });
    expect(await NodeFSP.readFile(NodePath.join(folder, "README.md"), "utf8")).toBe("hello\n");
  });

  it("stops git with the script when the clone's process group is killed", async () => {
    const killed = await shimmedGit("kill -KILL 0");
    await expect(
      cloneRepositoryInAgent(killed, { remoteUrl: remote, folder: NodePath.join(root, "app") }),
    ).rejects.toThrow("stopped by SIGKILL");
  });

  it("ends two clones into the same folder at once with the one clone", async () => {
    const folder = NodePath.join(root, "app");
    await Promise.all([
      cloneRepositoryInAgent(exec, { remoteUrl: remote, folder }),
      cloneRepositoryInAgent(exec, { remoteUrl: remote, folder }),
    ]);
    expect((await NodeFSP.readdir(folder)).toSorted()).toEqual([".git", "README.md"]);
    expect(await leftovers()).toEqual([]);
  });

  it("keeps a finished clone of an empty repository when it is cloned again", async () => {
    const empty = NodePath.join(root, "empty.git");
    await exec({ command: ["git", "init", "--quiet", "--bare", empty] });
    const folder = NodePath.join(root, "empty");
    await cloneRepositoryInAgent(exec, { remoteUrl: empty, folder });
    await expect(cloneRepositoryInAgent(exec, { remoteUrl: empty, folder })).resolves.toBe(
      undefined,
    );
  });

  it("reports git's own message when the clone fails, and leaves no folder behind", async () => {
    const folder = NodePath.join(root, "missing");
    await expect(
      cloneRepositoryInAgent(exec, { remoteUrl: NodePath.join(root, "nope.git"), folder }),
    ).rejects.toThrow(/does not exist|not a git repository|Could not read/i);
    await expect(NodeFSP.stat(folder)).rejects.toThrow();
  });
});

describe("createRepositoryInAgent", () => {
  let root: string;

  beforeEach(async () => {
    root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "padcode-new-repository-"));
  });

  afterEach(async () => {
    await NodeFSP.rm(root, { recursive: true, force: true });
  });

  it("names the folder after the workspace, next to the folders already there", () => {
    expect(agentNewRepositoryFolder("My App!")).toBe("/home/user/workspace/my-app");
    expect(agentNewRepositoryFolder("我的项目", new Set(["project", "project-2"]))).toBe(
      "/home/user/workspace/project-3",
    );
  });

  it("creates a repository on main whose first commit is by the user", async () => {
    const exec = localExec(root, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
    const folder = NodePath.join(root, "nested", "app");
    await expect(
      createRepositoryInAgent(exec, {
        folder,
        identity: { name: "ada", email: "ada@padcode.invalid" },
      }),
    ).resolves.toEqual({ folder, commitError: null });
    const log = await exec({
      command: ["git", "-C", folder, "log", "--format=%an <%ae> %s", "main"],
    });
    expect(log.stdout.trim()).toBe("ada <ada@padcode.invalid> Initial commit");
  });

  it("takes over the repository an earlier attempt left, and goes next to anything else", async () => {
    const exec = localExec(root);
    const folder = NodePath.join(root, "app");
    await createRepositoryInAgent(exec, { folder });
    await expect(createRepositoryInAgent(exec, { folder })).resolves.toEqual({
      folder,
      commitError: null,
    });

    await NodeFSP.writeFile(NodePath.join(folder, "notes.txt"), "mine\n");
    await expect(createRepositoryInAgent(exec, { folder })).resolves.toEqual({
      folder: `${folder}-2`,
      commitError: null,
    });
    const taken = NodePath.join(root, "taken");
    await NodeFSP.mkdir(taken);
    await NodeFSP.writeFile(NodePath.join(taken, "notes.txt"), "mine\n");
    await expect(createRepositoryInAgent(exec, { folder: taken })).resolves.toMatchObject({
      folder: `${taken}-2`,
    });
  });

  it("publishes to GitHub as the connected account only", () => {
    expect(
      agentNewRepositoryPublishTargets({
        connected: true,
        needsReconnect: false,
        login: "ada",
      }).map((target) => [target.definition.kind, target.owner]),
    ).toEqual([["github", "ada"]]);
    expect(
      agentNewRepositoryPublishTargets({ connected: true, needsReconnect: true, login: "ada" }),
    ).toEqual([]);
    expect(agentNewRepositoryPublishTargets(null)).toEqual([]);
  });
});

describe("agent workspace commands", () => {
  function setup(result: Partial<ExecResult> = {}) {
    const requests: ExecRequest[] = [];
    const added: Array<{ environmentId: EnvironmentId; folder: string }> = [];
    const acted: EnvironmentId[] = [];
    const commands = createAgentWorkspaceCommands({
      exec: () => async (request) => {
        requests.push(request);
        return {
          exitCode: 0,
          signal: null,
          stdout: "",
          stderr: "",
          truncated: false,
          durationMs: 0,
          ...result,
        };
      },
      addFolder: {
        label: "add",
        run: (_registry, input) =>
          Effect.sync(() => {
            added.push(input);
            return ProjectId.make(input.folder);
          }),
      },
      userAction: (environmentId) => acted.push(environmentId),
      commitIdentity: () => ({ name: "ada", email: "ada@padcode.invalid" }),
    });
    return { commands, requests, added, acted, registry: AtomRegistry.make() };
  }

  it("clones the credential-free URL into the repository's folder, then keeps that folder", async () => {
    const { commands, requests, added, acted, registry } = setup();
    const result = await runAtomCommand(registry, commands.clone, {
      environmentId: agent,
      remoteUrl: "https://me:secret@github.com/acme/app.git",
    });
    expect(result).toMatchObject({ _tag: "Success", value: "/home/user/workspace/app" });
    expect(requests[0]?.command.slice(-2)).toEqual([
      "https://github.com/acme/app.git",
      "/home/user/workspace/app",
    ]);
    expect(added).toEqual([{ environmentId: agent, folder: "/home/user/workspace/app" }]);
    expect(acted).toEqual([agent]);
  });

  it("clones into a chosen folder given from home", async () => {
    const { commands, requests, added, registry } = setup();
    await runAtomCommand(registry, commands.clone, {
      environmentId: agent,
      remoteUrl: "https://github.com/acme/app.git",
      folder: "~/src/app/",
    });
    expect(requests[0]?.command.at(-1)).toBe("/home/user/src/app");
    expect(added.map((entry) => entry.folder)).toEqual(["/home/user/src/app"]);
  });

  it("keeps no folder when the clone fails", async () => {
    const { commands, added, registry } = setup({
      exitCode: 128,
      stderr: "fatal: repository 'https://github.com/acme/app.git/' not found\n",
    });
    const result = await runAtomCommand(
      registry,
      commands.clone,
      { environmentId: agent, remoteUrl: "https://github.com/acme/app.git" },
      { reportFailure: false },
    );
    expect(result._tag).toBe("Failure");
    expect(added).toEqual([]);
  });

  it("creates a new workspace's repository in its folder, then keeps that folder", async () => {
    const { commands, requests, added, registry } = setup({
      stdout: "/home/user/workspace/launch-plan\n",
    });
    const result = await runAtomCommand(registry, commands.createRepository, {
      environmentId: agent,
      name: "Launch Plan",
    });
    expect(result).toMatchObject({
      _tag: "Success",
      value: {
        projectId: "/home/user/workspace/launch-plan",
        folder: "/home/user/workspace/launch-plan",
        commitError: null,
      },
    });
    expect(requests[0]?.command.slice(-3)).toEqual([
      "/home/user/workspace/launch-plan",
      "ada",
      "ada@padcode.invalid",
    ]);
    expect(added).toEqual([{ environmentId: agent, folder: "/home/user/workspace/launch-plan" }]);
  });

  it("looks a GitHub repository up with gh in the agent", async () => {
    const { commands, requests, registry } = setup({
      stdout: JSON.stringify({
        nameWithOwner: "acme/app",
        url: "https://github.com/acme/app",
        sshUrl: "git@github.com:acme/app.git",
      }),
    });
    const result = await runAtomCommand(registry, commands.lookupGitHubRepository, {
      environmentId: agent,
      repository: " acme/app ",
    });
    expect(result).toMatchObject({
      _tag: "Success",
      value: { provider: "github", nameWithOwner: "acme/app", url: "https://github.com/acme/app" },
    });
    expect(requests[0]?.command).toEqual([
      "gh",
      "repo",
      "view",
      "--json",
      "nameWithOwner,url,sshUrl",
      "--",
      "acme/app",
    ]);
  });
});
