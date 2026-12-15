import type { ExecRequest } from "@paddockai/client";
import type { ListedAgent } from "@t3tools/client-runtime/agents/directory";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";

const paddock = vi.hoisted(() => ({
  agent: {
    id: "agt_repositories",
    projectId: "prj_repositories",
    template: null,
    templateStatus: null,
    metadata: { name: "Repositories agent" },
    sandboxProvider: "local",
    sandboxOptions: {},
    createdAt: "2026-12-09T09:00:00.000Z",
  },
  grants: ["sessions:manage", "files:read"],
  execs: [] as ExecRequest[],
}));

vi.mock(import("~/padcodeApi"), async (original) => ({
  ...(await original()),
  fetchAgents: async () => [{ ...paddock.agent, grants: paddock.grants } as unknown as ListedAgent],
  fetchPaddockToken: async () =>
    ({ token: "token", expiresAt: "2099-01-01T00:00:00.000Z", grants: paddock.grants }) as never,
  execInAgent: async (_agentId: string, request: ExecRequest) => {
    paddock.execs.push(request);
    return { exitCode: 0, stdout: "./web/.git\n./api/.git\n", stderr: "" } as never;
  },
}));

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import type { SidebarProjectGroupMember } from "~/sidebarProjectGrouping";
import { fetchAgentToken } from "~/state/agents";
import { sandboxActivity } from "~/state/sandboxActivity";
import { ProjectRepositoriesSettings } from "./ProjectRepositoriesSettings";

const AGENT = EnvironmentId.make(paddock.agent.id);
const FOLDER = "/home/user/workspace";
const member = {
  environmentId: AGENT,
  id: ProjectId.make(FOLDER),
  title: "workspace",
  workspaceRoot: FOLDER,
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-12-09T09:00:00.000Z",
  updatedAt: "2026-12-09T09:00:00.000Z",
  physicalProjectKey: `${AGENT}:${FOLDER}`,
  environmentLabel: "Repositories agent",
} as unknown as SidebarProjectGroupMember;

async function renderRepositories() {
  paddock.execs.length = 0;
  await fetchAgentToken({ agentIds: [paddock.agent.id] } as never);
  sandboxActivity.userAction(AGENT);
  return render(
    <AppAtomRegistryProvider>
      <ProjectRepositoriesSettings members={[member]} />
    </AppAtomRegistryProvider>,
  );
}

describe("repositories of an agent workspace", () => {
  it("lists the repositories found in the workspace folder, with nothing to add or remove", async () => {
    await using screen = await renderRepositories();

    await expect.element(screen.getByRole("heading", { name: "api Git repository" })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "web Git repository" })).toBeVisible();
    expect(paddock.execs).toEqual([expect.objectContaining({ cwd: FOLDER })]);
    await expect.element(screen.getByRole("button", { name: "Add folder" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /^Remove / }).elements()).toEqual([]);
  });

  it("reads nothing without the agent's file access", async () => {
    paddock.grants = ["sessions:manage"];
    try {
      await using screen = await renderRepositories();
      await expect
        .element(screen.getByText(/Repositories inside this folder are part of the workspace/))
        .toBeVisible();
      expect(paddock.execs).toEqual([]);
    } finally {
      paddock.grants = ["sessions:manage", "files:read"];
    }
  });
});
