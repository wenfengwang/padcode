import type { Agent, Session } from "@paddockai/client";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { type Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({ fetchAgents: vi.fn() }));

vi.mock("../padcodeApi", () => ({
  fetchAgents: api.fetchAgents,
  fetchPaddockToken: vi.fn(),
  fetchAgentConfig: vi.fn(),
  fetchModelProviders: vi.fn(),
  createAgent: vi.fn(),
  renameAgent: vi.fn(),
  deleteAgent: vi.fn(),
  upgradeAgent: vi.fn(),
  toPadcodeApiError: (cause: unknown) => cause,
}));
vi.mock("../padcodeEvents", () => ({ subscribePadcodeEvents: () => () => undefined }));
vi.mock("./padcodeAuthState", async () => {
  const reactivity = await import("effect/reactivity");
  return {
    padcodeAuthAtom: reactivity.Atom.make({ status: "signedOut" as const }),
    padcodeUserIdAtom: reactivity.Atom.make<string | null>(null),
  };
});
vi.mock("./paddockSessions", async () => {
  const reactivity = await import("effect/reactivity");
  return {
    agentSessionsAtom: reactivity.Atom.family((_environmentId: string) =>
      reactivity.Atom.make<ReadonlyArray<Session> | null>(null),
    ),
    agentSessionsReadAtom: reactivity.Atom.family((_environmentId: string) =>
      reactivity.Atom.make(false),
    ),
  };
});
vi.mock("expo-constants", () => ({ default: { expoConfig: {} } }));
vi.mock("./sandboxActivity", () => ({
  sandboxActivity: {
    isAwake: async () => false,
    onAwake: () => () => undefined,
    lastValue: () => ({ _tag: "None" }),
    keepValue: () => undefined,
    reportFailure: () => false,
    observe: () => undefined,
    listing: () => api.fetchAgents(),
    reset: () => {},
    isActive: () => true,
    onListing: () => () => undefined,
    status: () => ({ state: "awake" }),
    watchStatus: () => () => undefined,
    subscribe: () => () => undefined,
    queueRead: (_environmentId: string, read: unknown) => read,
  },
}));
vi.mock("./use-composer-drafts", async () => {
  const { Atom } = await import("effect/reactivity");
  return { newTaskComposerDraftsAtom: Atom.make({}) };
});
vi.mock("./vcs", () => ({ agentGitExec: () => vi.fn() }));
vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("@t3tools/client-runtime/state/projects", () => ({
  createProjectEnvironmentAtoms: () => ({}),
}));
vi.mock("./atom-registry", async () => {
  const reactivity = await import("effect/reactivity");
  return { appAtomRegistry: reactivity.AtomRegistry.make() };
});

import { padcodeUserIdAtom } from "./padcodeAuthState";
import { agentSessionsAtom } from "./paddockSessions";
import { newTaskComposerDraftsAtom } from "./use-composer-drafts";
import { agentAddedProjectKeysAtom, environmentProjects } from "./projects";

const agent = (id: string, name: string) =>
  ({
    id,
    metadata: { name },
    grants: id === "agt_one" ? ["files:read", "sessions:manage"] : [],
    createdAt: "2026-12-01T00:00:00.000Z",
    sandbox: { state: "awake" },
  }) as unknown as Agent;

const session = (cwd: string | null, createdAt: string, deleted = false) =>
  ({ cwd, metadata: {}, createdAt, deleted }) as unknown as Session;

it("lists each agent's workspace and every folder its threads work in as projects", async () => {
  const registry = AtomRegistry.make();
  const environmentId = EnvironmentId.make("agt_one");
  api.fetchAgents.mockResolvedValue([agent("agt_one", "Laptop"), agent("agt_two", "Server")]);
  registry.mount(environmentProjects.projectsAtom);
  registry.set(padcodeUserIdAtom as Atom.Writable<string | null>, "user-1");
  await vi.waitFor(() => expect(registry.get(environmentProjects.projectsAtom)).toHaveLength(2));

  registry.set(agentSessionsAtom(environmentId) as Atom.Writable<ReadonlyArray<Session> | null>, [
    session(null, "2026-12-02T00:00:00.000Z"),
    session("api", "2026-12-04T00:00:00.000Z"),
    session("/home/user/workspace/api/", "2026-12-03T00:00:00.000Z"),
    session("./web", "2026-12-05T00:00:00.000Z"),
    session("gone", "2026-12-05T00:00:00.000Z", true),
  ]);

  expect(
    registry
      .get(environmentProjects.projectsAtom)
      .map(({ environmentId, id, title, workspaceRoot, createdAt }) => ({
        environmentId,
        id,
        title,
        workspaceRoot,
        createdAt,
      })),
  ).toEqual([
    {
      environmentId: "agt_one",
      id: "/home/user/workspace",
      title: "Laptop",
      workspaceRoot: "/home/user/workspace",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
    {
      environmentId: "agt_one",
      id: "/home/user/workspace/api",
      title: "api",
      workspaceRoot: "/home/user/workspace/api",
      createdAt: "2026-12-03T00:00:00.000Z",
    },
    {
      environmentId: "agt_one",
      id: "/home/user/workspace/web",
      title: "web",
      workspaceRoot: "/home/user/workspace/web",
      createdAt: "2026-12-05T00:00:00.000Z",
    },
    {
      environmentId: "agt_two",
      id: "/home/user/workspace",
      title: "Server",
      workspaceRoot: "/home/user/workspace",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
  ]);
  expect(
    registry.get(
      environmentProjects.projectAtom({
        environmentId,
        projectId: ProjectId.make("/home/user/workspace/api"),
      }),
    ),
  ).toMatchObject({ title: "api", repositoryIdentity: null });
  expect(
    registry.get(
      environmentProjects.projectAtom({
        environmentId,
        projectId: ProjectId.make("/home/user/workspace/gone"),
      }),
    ),
  ).toBeNull();
});

it("projects a draft folder only for its authorized server until a session takes it over", async () => {
  const registry = AtomRegistry.make();
  const environmentId = EnvironmentId.make("agt_one");
  api.fetchAgents.mockResolvedValue([agent("agt_one", "First"), agent("agt_two", "Second")]);
  registry.mount(environmentProjects.projectsAtom);
  registry.set(padcodeUserIdAtom as Atom.Writable<string | null>, "user-1");
  await vi.waitFor(() => expect(registry.get(environmentProjects.projectsAtom)).toHaveLength(2));
  const drafts = newTaskComposerDraftsAtom as Atom.Writable<unknown>;
  const paths = () =>
    registry
      .get(environmentProjects.projectsAtom)
      .filter((project) => project.workspaceRoot === "/src/app")
      .map((project) => project.environmentId);
  const draft = (server: string) => ({ project: { environmentId: server, projectId: "/src/app" } });
  registry.set(drafts, {
    first: draft("agt_one"),
    other: draft("agt_two"),
    removed: draft("missing"),
  });
  expect(paths()).toEqual([environmentId]);
  expect(registry.get(agentAddedProjectKeysAtom).has(`${environmentId}:/src/app`)).toBe(false);
  registry.set(drafts, {});
  expect(paths()).toEqual([]);
  registry.set(drafts, { first: draft("agt_one") });
  registry.set(agentSessionsAtom(environmentId) as Atom.Writable<ReadonlyArray<Session> | null>, [
    session("/src/app", "2026-12-04T00:00:00.000Z"),
  ]);
  registry.set(drafts, {});
  expect(paths()).toEqual([environmentId]);
  expect(registry.get(agentAddedProjectKeysAtom).has(`${environmentId}:/src/app`)).toBe(false);
  registry.dispose();
});
