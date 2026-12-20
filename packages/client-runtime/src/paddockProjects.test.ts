import type { ExecResult, Session } from "@paddockai/client";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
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
import { applyWorkspacesPatch, type WorkspacesPatch } from "@t3tools/padcode-api/contract/settings";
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
    userAction: () => undefined,
    observe: () => undefined,
    listing: async () => [],
    reset: () => {},
    onListing: () => () => undefined,
    reportFailure: () => false,
    reportGone: () => undefined,
    status: () => (awake ? { state: "awake" } : { state: "asleep" }),
    watchStatus: () => () => undefined,
    subscribe: () => () => undefined,
    queueRead: (_environmentId, read) => read,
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
      },
    });
  });

  it("keeps worktree and archived sessions visible with the folder's scripts after removal", async () => {
    const sessions = Atom.make([
      {
        cwd: "/home/user/.worktrees/api-x",
        metadata: { worktreeOf: folder },
        createdAt: "2026-01-02",
        deleted: false,
      },
      {
        cwd: "api",
        metadata: { archivedAt: "2026-12-01T00:00:00.000Z" },
        createdAt: "2026-01-03",
        deleted: false,
      },
    ]);
    const owner = { environmentId, title: "Laptop", createdAt: "2026-01-01" };
    const agentsAtom = Atom.make([{ ...owner, folders: [folder] }]);
    const preferences: AgentWorkspaces = {
      [key]: {
        title: "Backend",
        pinnedAt: "2026-12-15T10:00:00.000Z",
        archivedAt: "2026-12-15T11:00:00.000Z",
        defaultThreadEnvMode: "local",
        scripts: [
          {
            id: "test",
            name: "Test",
            command: "pnpm test",
            icon: "test",
            runOnWorktreeCreate: true,
          },
        ],
      },
    };
    const { built, registry, refreshAgents, workspacesAtom, saved, update } = commands(preferences);
    refreshAgents.mockImplementation(() => registry.set(agentsAtom, [{ ...owner, folders: [] }]));
    const atoms = createAgentProjectAtoms({
      label: "test-records",
      agentsAtom,
      workspacesAtom,
      sessionsAtom: () => sessions,
      exec: () => vi.fn(),
      sandbox: {
        isAwake: async () => false,
        onAwake: () => () => undefined,
        reportFailure: () => false,
        status: () => ({ state: "asleep" }),
        subscribe: () => () => undefined,
        queueRead: (_environmentId: EnvironmentId, read: unknown) => read,
        lastValue: () => Option.none(),
        keepValue: () => undefined,
        isActive: () => true,
      } as unknown as PaddockSandboxActivity,
    });
    const projectId = ProjectId.make(folder);
    const project = atoms.projectAtom({ environmentId, projectId });
    registry.mount(project);
    expect(registry.get(project)?.createdAt).toBe(owner.createdAt);
    const result = await runAtomCommand(registry, built.removeFolder, {
      environmentId,
      input: { projectId },
    });
    expect(result._tag).toBe("Success");
    expect(update).toHaveBeenCalledExactlyOnceWith(environmentId, { remove: [folder] });
    expect(saved).toEqual([]);
    expect(registry.get(project)).toMatchObject({
      ...preferences[key],
      hasCustomTitle: true,
      createdAt: "2026-01-02",
    });
    registry.set(sessions, registry.get(sessions).slice(1));
    expect(registry.get(project)?.createdAt).toBe("2026-01-03");
    registry.set(sessions, []);
    expect(registry.get(project)).toBeNull();
    registry.dispose();
  });

  function commands(initial: AgentWorkspaces) {
    const addedProjectKeysAtom = Atom.make<ReadonlySet<string>>(
      new Set([key, agentWorkspaceKey(environmentId, "/home/user/workspace")]),
    ).pipe(Atom.keepAlive);
    const workspacesAtom = Atom.make(initial).pipe(Atom.keepAlive);
    const update = vi.fn(async () => undefined);
    const refreshAgents = vi.fn();
    const registry = AtomRegistry.make();
    const saved: WorkspacesPatch[] = [];
    const built = createAgentProjectCommands({
      update,
      refreshAgents,
      workspacesAtom,
      saveWorkspaces: async (patch) => {
        saved.push(patch);
        registry.set(workspacesAtom, applyWorkspacesPatch(registry.get(workspacesAtom), patch));
      },
      addedProjectKeysAtom,
    });
    return { built, registry, saved, update, refreshAgents, addedProjectKeysAtom, workspacesAtom };
  }

  it("sends only the fields that change, so other workspaces and unknown fields stay", async () => {
    const { built, registry, saved } = commands({
      [key]: { archivedAt: "2026-12-14T00:00:00.000Z" },
    });
    const result = await runAtomCommand(registry, built.updateWorkspace, {
      environmentId,
      input: { projectId: folder as never, title: " Backend ", pinned: true, archived: false },
    });
    expect(result._tag).toBe("Success");
    expect(saved).toEqual([
      { [key]: { title: "Backend", pinnedAt: expect.stringMatching(/^\d{4}-/), archivedAt: null } },
    ]);

    await runAtomCommand(registry, built.updateWorkspace, {
      environmentId,
      input: { projectId: folder as never, pinned: true },
    });
    await runAtomCommand(registry, built.updateWorkspace, {
      environmentId,
      input: { projectId: folder as never, title: "", pinned: false },
    });
    expect(saved).toHaveLength(2);
    expect(saved[1]).toEqual({ [key]: { title: null, pinnedAt: null } });
  });

  it("sends quick edits in order, each with only its own change", async () => {
    const { built, registry, saved } = commands({});
    await Promise.all([
      runAtomCommand(registry, built.updateWorkspace, {
        environmentId,
        input: { projectId: folder as never, title: "Backend" },
      }),
      runAtomCommand(registry, built.updateWorkspace, {
        environmentId,
        input: { projectId: folder as never, pinned: true },
      }),
    ]);
    expect(saved).toEqual([
      { [key]: { title: "Backend" } },
      { [key]: { pinnedAt: expect.any(String) } },
    ]);
  });

  it("refuses a default model, which an agent workspace does not keep", async () => {
    const { built, registry, saved } = commands({});
    const result = await runAtomCommand(registry, built.updateWorkspace, {
      environmentId,
      input: {
        projectId: folder as never,
        defaultModelSelection: { instanceId: "claude-code", model: "claude-sonnet-5" } as never,
      },
    });
    expect(result._tag).toBe("Failure");
    expect(saved).toEqual([]);
  });

  it("refuses what an agent folder cannot change, and removing the agent's own workspace", async () => {
    const { built, registry, update } = commands({});
    const moved = await runAtomCommand(registry, built.updateWorkspace, {
      environmentId,
      input: { projectId: folder as never, workspaceRoot: "/elsewhere" },
    });
    expect(moved._tag).toBe("Failure");
    const home = await runAtomCommand(registry, built.removeFolder, {
      environmentId,
      input: { projectId: "/home/user/workspace" as never },
    });
    expect(home._tag).toBe("Failure");
    expect(update).not.toHaveBeenCalled();
  });

  it("removes only a saved folder, preserving scripts and other preferences", async () => {
    const preferences: AgentWorkspaces = {
      [key]: {
        title: "Backend",
        scripts: [
          {
            id: "test",
            name: "Test",
            command: "pnpm test",
            icon: "test",
            runOnWorktreeCreate: false,
          },
        ],
      },
    };
    const { built, registry, update, refreshAgents, workspacesAtom, saved } = commands(preferences);
    const result = await runAtomCommand(registry, built.removeFolder, {
      environmentId,
      input: { projectId: ProjectId.make(folder) },
    });
    expect(result._tag).toBe("Success");
    expect(update).toHaveBeenCalledExactlyOnceWith(environmentId, { remove: [folder] });
    expect(saved).toEqual([]);
    expect(registry.get(workspacesAtom)).toEqual(preferences);
    expect(refreshAgents).toHaveBeenCalled();
  });

  it("rechecks the saved folder on the selected server before writing", async () => {
    const { built, registry, addedProjectKeysAtom, update, saved } = commands({
      [key]: { title: "B" },
    });
    registry.set(
      addedProjectKeysAtom,
      new Set([agentWorkspaceKey(EnvironmentId.make("other"), folder)]),
    );
    const result = await runAtomCommand(registry, built.removeFolder, {
      environmentId,
      input: { projectId: ProjectId.make(folder) },
    });
    expect(result._tag).toBe("Failure");
    expect(update).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
  });

  it("reports a failed folder removal and refreshes without clearing preferences", async () => {
    const { built, registry, update, saved, refreshAgents } = commands({ [key]: { title: "B" } });
    update.mockRejectedValue(new Error("offline"));
    const result = await runAtomCommand(registry, built.removeFolder, {
      environmentId,
      input: { projectId: ProjectId.make(folder) },
    });
    expect(result._tag).toBe("Failure");
    expect(saved).toEqual([]);
    expect(refreshAgents).toHaveBeenCalled();
  });
});
