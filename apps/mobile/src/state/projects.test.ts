import type { Agent } from "@paddockai/client";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { type Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({ fetchAgents: vi.fn() }));

vi.mock("../padcodeApi", () => ({
  fetchAgents: api.fetchAgents,
  toPadcodeApiError: (cause: unknown) => cause,
}));
vi.mock("./padcodeAuthState", async () => {
  const reactivity = await import("effect/reactivity");
  return { padcodeUserIdAtom: reactivity.Atom.make<string | null>(null) };
});
vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("@t3tools/client-runtime/state/projects", () => ({
  createProjectEnvironmentAtoms: () => ({}),
}));
vi.mock("./atom-registry", async () => {
  const reactivity = await import("effect/reactivity");
  return { appAtomRegistry: reactivity.AtomRegistry.make() };
});

import { appAtomRegistry } from "./atom-registry";
import { isAgentEnvironment } from "./agents";
import { padcodeUserIdAtom } from "./padcodeAuthState";
import { environmentProjects } from "./projects";

const agent = (id: string, name: string) =>
  ({ id, metadata: { name }, createdAt: "2026-12-01T00:00:00.000Z" }) as unknown as Agent;

async function signInWith(registry: AtomRegistry.AtomRegistry, agents: ReadonlyArray<Agent>) {
  api.fetchAgents.mockResolvedValue(agents);
  registry.mount(environmentProjects.projectsAtom);
  registry.set(padcodeUserIdAtom as Atom.Writable<string | null>, `user-${agents.length}`);
  await vi.waitFor(() =>
    expect(registry.get(environmentProjects.projectsAtom)).toHaveLength(agents.length),
  );
}

it("resolves a Paddock thread's project from its agent", async () => {
  const registry = AtomRegistry.make();
  const environmentId = EnvironmentId.make("agt_one");
  const ref = { environmentId, projectId: ProjectId.make("agt_one") };
  expect(registry.get(environmentProjects.projectAtom(ref))).toBeNull();
  expect(registry.get(environmentProjects.projectsAtom)).toEqual([]);

  await signInWith(registry, [agent("agt_one", "Laptop"), agent("agt_two", "Server")]);

  expect(registry.get(environmentProjects.projectAtom(ref))).toMatchObject({
    environmentId,
    id: "agt_one",
    title: "Laptop",
  });
  expect(registry.get(environmentProjects.projectAtom(ref))?.workspaceRoot).toBeTruthy();
  expect(registry.get(environmentProjects.projectsAtom).map((project) => project.id)).toEqual([
    "agt_one",
    "agt_two",
  ]);
  expect(
    registry.get(
      environmentProjects.projectAtom({ environmentId, projectId: ProjectId.make("agt_two") }),
    ),
  ).toBeNull();
});

it("tells an agent environment from any other", async () => {
  expect(isAgentEnvironment(EnvironmentId.make("agt_one"))).toBe(false);
  await signInWith(appAtomRegistry, [agent("agt_one", "Laptop")]);
  expect(isAgentEnvironment(EnvironmentId.make("agt_one"))).toBe(true);
  expect(isAgentEnvironment(EnvironmentId.make("env_t3"))).toBe(false);
});
