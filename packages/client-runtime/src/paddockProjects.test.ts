import type { ExecResult, Session } from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { agentFolderPath, agentSessionCwd } from "./agentFiles.ts";
import {
  agentAddedFolders,
  agentFolders,
  agentWorkspaceKey,
  type AgentWorkspaces,
  createAgentProjectAtoms,
  createAgentProjectCommands,
  decodeAgentWorkspaces,
  repositoryIdentityOf,
} from "./paddockProjects.ts";
import { runAtomCommand } from "./state/runtime.ts";
import type { PaddockSandboxActivity } from "./state/paddockSandbox.ts";

describe("agent folders", () => {
  it("reads Session.cwd as relative to the workspace, or absolute; null is the workspace", () => {
    expect(agentFolderPath(null)).toBe("/home/user/workspace");
    expect(agentFolderPath("")).toBe("/home/user/workspace");
    expect(agentFolderPath(".")).toBe("/home/user/workspace");
    expect(agentFolderPath("api/")).toBe("/home/user/workspace/api");
    expect(agentFolderPath("./api/../web")).toBe("/home/user/workspace/web");
    expect(agentFolderPath("/srv//repo/")).toBe("/srv/repo");
  });

  it("gives a new session's cwd relative inside the workspace and absolute outside it", () => {
    expect(agentSessionCwd("/home/user/workspace")).toBeUndefined();
    expect(agentSessionCwd("/home/user/workspace/api/")).toBe("api");
    expect(agentSessionCwd("/home/user/workspace-other")).toBe("/home/user/workspace-other");
    expect(agentSessionCwd("/srv/repo")).toBe("/srv/repo");
  });

  it("lists the workspace first, then each folder once, dated by its first session", () => {
    const session = (cwd: string | null, createdAt: string, deleted = false) =>
      ({ cwd, metadata: {}, createdAt, deleted }) as Pick<
        Session,
        "cwd" | "metadata" | "createdAt" | "deleted"
      >;
    expect(
      agentFolders({ createdAt: "2026-01-01", folders: [] }, [
        session("web", "2026-01-05"),
        session(null, "2026-01-02"),
        session("/home/user/workspace/api", "2026-01-04"),
        session("api", "2026-01-03"),
        session("old", "2026-01-01", true),
      ]),
    ).toEqual([
      { path: "/home/user/workspace", createdAt: "2026-01-01" },
      { path: "/home/user/workspace/api", createdAt: "2026-01-03" },
      { path: "/home/user/workspace/web", createdAt: "2026-01-05" },
    ]);
    expect(agentFolders({ createdAt: "2026-01-01", folders: [] }, null)).toEqual([
      { path: "/home/user/workspace", createdAt: "2026-01-01" },
    ]);
  });

  it("reads the folders an agent keeps without threads from its metadata", () => {
    expect(
      agentAddedFolders({
        projects: JSON.stringify(["/home/user/workspace/a/", "/srv/b", "c", 4]),
      }),
    ).toEqual(["/home/user/workspace/a", "/srv/b"]);
    expect(agentAddedFolders({ projects: "not json" })).toEqual([]);
    expect(agentAddedFolders({ projects: JSON.stringify({ a: 1 }) })).toEqual([]);
    expect(agentAddedFolders({})).toEqual([]);
  });

  it("lists added folders with no threads, dated by the agent, next to the session folders", () => {
    const session = (cwd: string | null, createdAt: string) =>
      ({ cwd, metadata: {}, createdAt, deleted: false }) as Pick<
        Session,
        "cwd" | "metadata" | "createdAt" | "deleted"
      >;
    expect(
      agentFolders(
        { createdAt: "2026-01-01", folders: ["/srv/empty", "/home/user/workspace/api"] },
        [session("api", "2026-01-03")],
      ),
    ).toEqual([
      { path: "/home/user/workspace", createdAt: "2026-01-01" },
      { path: "/home/user/workspace/api", createdAt: "2026-01-01" },
      { path: "/srv/empty", createdAt: "2026-01-01" },
    ]);
  });
});

describe("repository identity", () => {
  it("keys the primary remote like T3, keeps the written path and drops credentials", () => {
    expect(
      repositoryIdentityOf({
        root: "/home/user/workspace/api",
        remote: { name: "origin", url: "https://token@github.com/Acme/API.git" },
        originUrl: null,
      }),
    ).toEqual({
      canonicalKey: "github.com/acme/api",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/Acme/API.git",
      },
      rootPath: "/home/user/workspace/api",
      displayName: "Acme/API",
      provider: "github",
      owner: "Acme",
      name: "API",
    });
  });

  it("groups a fork by its origin, as T3 does", () => {
    const identity = repositoryIdentityOf({
      root: "/home/user/workspace/x",
      remote: { name: "upstream", url: "git@github.com:acme/x.git" },
      originUrl: "git@github.com:me/x.git",
    });
    expect(identity?.canonicalKey).toBe("github.com/acme/x");
    expect(identity?.origin).toEqual({
      canonicalKey: "github.com/me/x",
      remoteUrl: "git@github.com:me/x.git",
      displayName: "me/x",
    });
  });

  it("has no identity without a hosted remote", () => {
    expect(
      repositoryIdentityOf({ root: "/home/user/workspace/api", remote: null, originUrl: null }),
    ).toBeNull();
    expect(
      repositoryIdentityOf({
        root: "/home/user/workspace/api",
        remote: { name: "origin", url: "/srv/mirror/api.git" },
        originUrl: null,
      }),
    ).toBeNull();
    expect(repositoryIdentityOf(null)).toBeNull();
  });
});

describe("agent folders of worktree sessions", () => {
  it("lists a worktree session under the folder its worktree was made from", () => {
    const sessions = [
      { cwd: "app", metadata: {}, createdAt: "2026-01-02", deleted: false },
      {
        cwd: ".worktrees/app/t3-1234abcd-0011",
        metadata: { worktreeOf: "/home/user/workspace/app" },
        createdAt: "2026-01-03",
        deleted: false,
      },
    ] as unknown as ReadonlyArray<Session>;
    expect(
      agentFolders({ createdAt: "2026-01-01", folders: [] }, sessions).map((folder) => folder.path),
    ).toEqual(["/home/user/workspace", "/home/user/workspace/app"]);
  });
});

describe("createAgentProjectAtoms", () => {
  const environmentId = EnvironmentId.make("agt_one");
  const sandbox = (awake: boolean): PaddockSandboxActivity => ({
    isAwake: vi.fn(async () => awake),
    onAwake: () => () => undefined,
    sawAsleep: () => undefined,
    userAction: () => undefined,
    isAsleep: () => !awake,
    reportFailure: () => false,
    wakeFailure: () => null,
    subscribe: () => () => undefined,
    lastValue: () => Option.none(),
    keepValue: () => undefined,
    isActive: () => true,
  });

  function setup(awake: boolean, stdout: string, workspaces: AgentWorkspaces = {}) {
    const sessions = Atom.make<ReadonlyArray<Session> | null>([
      { cwd: "api", metadata: {}, createdAt: "2026-01-02", deleted: false } as Session,
    ]);
    const activity = sandbox(awake);
    const exec = vi.fn(
      async (): Promise<ExecResult> => ({ exitCode: 0, stdout, stderr: "" }) as ExecResult,
    );
    const atoms = createAgentProjectAtoms({
      label: "test",
      agentsAtom: Atom.make([
        { environmentId, title: "Laptop", createdAt: "2026-01-01", folders: [] },
      ]),
      workspacesAtom: Atom.make(workspaces),
      sessionsAtom: () => sessions,
      exec: () => exec,
      sandbox: activity,
    });
    return { atoms, exec, registry: AtomRegistry.make(), sandbox: activity };
  }

  it("reads each folder's repository in the sandbox while it is awake", async () => {
    const { atoms, exec, registry } = setup(
      true,
      "/home/user/workspace/api\u0001origin\u0001git@github.com:acme/api.git\n\u0001",
    );
    registry.mount(atoms.projectsAtom);
    await vi.waitFor(() =>
      expect(
        registry.get(atoms.projectsAtom).map((project) => project.repositoryIdentity?.canonicalKey),
      ).toEqual(["github.com/acme/api", "github.com/acme/api"]),
    );
    expect(exec).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/home/user/workspace/api" }));
  });

  it("never reads a sleeping sandbox: its folders stay without a repository", async () => {
    const { atoms, exec, registry, sandbox: activity } = setup(false, "");
    registry.mount(atoms.projectsAtom);
    await vi.waitFor(() => expect(activity.isAwake).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(registry.get(atoms.projectsAtom).map((project) => project.repositoryIdentity)).toEqual([
      null,
      null,
    ]);
    expect(exec).not.toHaveBeenCalled();
  });
});

describe("agent workspace records", () => {
  const environmentId = EnvironmentId.make("agt_records");
  const folder = "/home/user/workspace/api";
  const key = agentWorkspaceKey(environmentId, folder);

  it("reads the stored record and leaves out a field that does not decode", () => {
    expect(
      decodeAgentWorkspaces({
        [key]: {
          title: "API",
          projectIcon: { kind: "emoji", emoji: "🚀" },
          pinnedAt: "2026-12-15T10:00:00.000Z",
          scripts: [
            {
              id: "test",
              name: "Test",
              command: "pnpm test",
              icon: "test",
              runOnWorktreeCreate: false,
            },
          ],
          defaultModelSelection: { instanceId: "claude-code", model: "claude-sonnet-5" },
          defaultThreadEnvMode: "nowhere",
        },
      }),
    ).toEqual({
      [key]: {
        title: "API",
        projectIcon: { kind: "emoji", emoji: "🚀" },
        pinnedAt: "2026-12-15T10:00:00.000Z",
        scripts: [
          {
            id: "test",
            name: "Test",
            command: "pnpm test",
            icon: "test",
            runOnWorktreeCreate: false,
          },
        ],
        defaultModelSelection: { instanceId: "claude-code", model: "claude-sonnet-5" },
      },
    });
  });

  it("shows a folder's project with the user's name, icon, pin, archive, scripts and defaults", () => {
    const sessions = Atom.make<ReadonlyArray<Session> | null>([
      { cwd: "api", metadata: {}, createdAt: "2026-01-02", deleted: false } as Session,
    ]);
    const atoms = createAgentProjectAtoms({
      label: "test-records",
      agentsAtom: Atom.make([
        { environmentId, title: "Laptop", createdAt: "2026-01-01", folders: [] },
      ]),
      workspacesAtom: Atom.make<AgentWorkspaces>({
        [key]: {
          title: "Backend",
          pinnedAt: "2026-12-15T10:00:00.000Z",
          archivedAt: "2026-12-15T11:00:00.000Z",
          defaultThreadEnvMode: "local",
        },
      }),
      sessionsAtom: () => sessions,
      exec: () => vi.fn(),
      sandbox: {
        isAwake: async () => false,
        onAwake: () => () => undefined,
        isAsleep: () => true,
        reportFailure: () => false,
        wakeFailure: () => null,
        subscribe: () => () => undefined,
        lastValue: () => Option.none(),
        keepValue: () => undefined,
        isActive: () => true,
      } as unknown as PaddockSandboxActivity,
    });
    const registry = AtomRegistry.make();
    const api = registry
      .get(atoms.projectsAtom)
      .find((project) => project.workspaceRoot === folder);
    expect(api).toMatchObject({
      title: "Backend",
      hasCustomTitle: true,
      pinnedAt: "2026-12-15T10:00:00.000Z",
      archivedAt: "2026-12-15T11:00:00.000Z",
      defaultThreadEnvMode: "local",
      scripts: [],
    });
    registry.dispose();
  });

  function commands(initial: AgentWorkspaces) {
    const workspacesAtom = Atom.make(initial).pipe(Atom.keepAlive);
    const update = vi.fn(async () => undefined);
    const refreshAgents = vi.fn();
    const registry = AtomRegistry.make();
    const saved: AgentWorkspaces[] = [];
    const built = createAgentProjectCommands({
      update,
      refreshAgents,
      workspacesAtom,
      saveWorkspaces: async (target, next) => {
        saved.push(next);
        target.set(workspacesAtom, next);
      },
    });
    return { built, registry, saved, update, refreshAgents, workspacesAtom };
  }

  it("renames, pins and unarchives through the record, keeping other workspaces", async () => {
    const other = agentWorkspaceKey(environmentId, "/home/user/workspace/web");
    const { built, registry, workspacesAtom } = commands({
      [key]: { archivedAt: "2026-12-14T00:00:00.000Z" },
      [other]: { title: "Web" },
    });
    const result = await runAtomCommand(registry, built.updateWorkspace, {
      environmentId,
      input: { projectId: folder as never, title: " Backend ", pinned: true, archived: false },
    });
    expect(result._tag).toBe("Success");
    const next = registry.get(workspacesAtom);
    expect(next[other]).toEqual({ title: "Web" });
    expect(next[key]?.title).toBe("Backend");
    expect(next[key]?.pinnedAt).toMatch(/^\d{4}-/);
    expect(next[key]?.archivedAt).toBeUndefined();

    await runAtomCommand(registry, built.updateWorkspace, {
      environmentId,
      input: { projectId: folder as never, pinned: false },
    });
    await runAtomCommand(registry, built.updateWorkspace, {
      environmentId,
      input: { projectId: folder as never, title: "" },
    });
    expect(registry.get(workspacesAtom)[key]).toBeUndefined();
  });

  it("saves quick edits one after another, each on top of the last", async () => {
    const workspacesAtom = Atom.make<AgentWorkspaces>({}).pipe(Atom.keepAlive);
    const registry = AtomRegistry.make();
    const sent: AgentWorkspaces[] = [];
    let release: () => void = () => undefined;
    const built = createAgentProjectCommands({
      update: vi.fn(async () => undefined),
      refreshAgents: vi.fn(),
      workspacesAtom,
      saveWorkspaces: async (target, next) => {
        sent.push(next);
        target.set(workspacesAtom, next);
        if (sent.length === 1) await new Promise<void>((resolve) => (release = resolve));
      },
    });
    const rename = runAtomCommand(registry, built.updateWorkspace, {
      environmentId,
      input: { projectId: folder as never, title: "Backend" },
    });
    const pin = runAtomCommand(registry, built.updateWorkspace, {
      environmentId,
      input: { projectId: folder as never, pinned: true },
    });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    release();
    await Promise.all([rename, pin]);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.[key]).toMatchObject({ title: "Backend", pinnedAt: expect.any(String) });
  });

  it("refuses what an agent folder cannot change, and removing the agent's own workspace", async () => {
    const { built, registry, update } = commands({});
    const moved = await runAtomCommand(registry, built.updateWorkspace, {
      environmentId,
      input: { projectId: folder as never, workspaceRoot: "/elsewhere" },
    });
    expect(moved._tag).toBe("Failure");
    const home = await runAtomCommand(registry, built.removeWorkspace, {
      environmentId,
      input: { projectId: "/home/user/workspace" as never },
    });
    expect(home._tag).toBe("Failure");
    expect(update).not.toHaveBeenCalled();
  });

  it("removes a folder from the agent and drops its record", async () => {
    const { built, registry, update, refreshAgents, workspacesAtom } = commands({
      [key]: { title: "Backend" },
    });
    const result = await runAtomCommand(registry, built.removeWorkspace, {
      environmentId,
      input: { projectId: folder as never },
    });
    expect(result._tag).toBe("Success");
    expect(update).toHaveBeenCalledWith(environmentId, { remove: [folder] });
    expect(registry.get(workspacesAtom)).toEqual({});
    expect(refreshAgents).toHaveBeenCalled();
  });
});
