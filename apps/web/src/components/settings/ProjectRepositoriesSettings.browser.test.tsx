import { installAgentDirectory } from "../../../test/paddockApp";
import type { ExecRequest } from "@paddockai/client";
import type { ListedAgent } from "@t3tools/client-runtime/agents/directory";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";

const paddock = vi.hoisted(() => {
  const agent = (id: string) => ({
    id,
    projectId: "prj_repositories",
    template: null,
    templateStatus: null,
    metadata: { name: id },
    sandboxProvider: "local",
    sandboxOptions: {},
    createdAt: "2026-12-09T09:00:00.000Z",
    sandbox: { state: id.endsWith("_asleep") ? "sleeping" : "awake" },
  });
  return {
    agents: [agent("agt_repositories"), agent("agt_repositories_asleep")],
    grants: ["sessions:manage", "files:read"],
    tokenRefused: false,
    execs: [] as { agentId: string; request: ExecRequest }[],
  };
});

vi.mock(import("~/padcodeApi"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    fetchAgents: async () =>
      paddock.agents.map(
        (agent) => ({ ...agent, grants: paddock.grants }) as unknown as ListedAgent,
      ),
    fetchPaddockToken: async () => {
      if (paddock.tokenRefused) {
        throw new actual.PadcodeApiError({ status: 403, code: "forbidden", message: "Forbidden" });
      }
      return {
        token: "token",
        expiresAt: "2099-01-01T00:00:00.000Z",
        grants: paddock.grants,
      } as never;
    },
    execInAgent: async (agentId: string, request: ExecRequest) => {
      paddock.execs.push({ agentId, request });
      return { exitCode: 0, stdout: "./web/.git\n./api/.git\n", stderr: "" } as never;
    },
  };
});

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import type { SidebarProjectGroupMember } from "~/sidebarProjectGrouping";
import { fetchAgentToken } from "~/state/agents";
import { sandboxActivity } from "~/state/sandboxActivity";
import { ProjectRepositoriesSettings } from "./ProjectRepositoriesSettings";

const AWAKE = EnvironmentId.make("agt_repositories");
const ASLEEP = EnvironmentId.make("agt_repositories_asleep");
const FOLDER = "/home/user/workspace";
const member = (environmentId: EnvironmentId) =>
  ({
    environmentId,
    id: ProjectId.make(FOLDER),
    title: "workspace",
    workspaceRoot: FOLDER,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-12-09T09:00:00.000Z",
    updatedAt: "2026-12-09T09:00:00.000Z",
    physicalProjectKey: `${environmentId}:${FOLDER}`,
    environmentLabel: environmentId,
  }) as unknown as SidebarProjectGroupMember;

async function renderRepositories(environmentId: EnvironmentId) {
  paddock.execs.length = 0;
  await fetchAgentToken({ agentIds: [environmentId] } as never).catch(() => undefined);
  return render(
    <AppAtomRegistryProvider>
      <ProjectRepositoriesSettings members={[member(environmentId)]} />
    </AppAtomRegistryProvider>,
  );
}

describe("repositories of an agent workspace", () => {
  it("lists the repositories found in the workspace folder, with nothing to add or remove", async () => {
    using _directory = await installAgentDirectory();
    sandboxActivity.userAction(AWAKE);
    await using screen = await renderRepositories(AWAKE);

    await expect.element(screen.getByRole("heading", { name: "api Git repository" })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "web Git repository" })).toBeVisible();
    expect(paddock.execs).toEqual([
      { agentId: AWAKE, request: expect.objectContaining({ cwd: FOLDER }) },
    ]);
    const add = screen.getByRole("button", { name: "Add folder" });
    await expect.element(add).toBeDisabled();
    expect(screen.getByRole("button", { name: /^Remove / }).elements()).toEqual([]);
    await userEvent.hover(page.elementLocator(add.element().parentElement!));
    await expect
      .element(screen.getByText("Folders on servers find their repositories by themselves."))
      .toBeInTheDocument();
  });

  it("says the sandbox is offline instead of reading, or saying it has no repositories", async () => {
    using _directory = await installAgentDirectory();
    sandboxActivity.observe(ASLEEP, "sleeping");
    await using screen = await renderRepositories(ASLEEP);

    await expect.element(screen.getByRole("status")).toHaveTextContent("Sleeping");
    expect(paddock.execs).toEqual([]);
    expect(screen.getByText(/as soon as they are there/).elements()).toEqual([]);
  });

  it("says when the agent's files cannot be read", async () => {
    using _directory = await installAgentDirectory();
    paddock.grants = ["sessions:manage"];
    try {
      await using screen = await renderRepositories(AWAKE);
      await expect
        .element(screen.getByRole("status"))
        .toHaveTextContent("You cannot read files on this server.");
      expect(paddock.execs).toEqual([]);
    } finally {
      paddock.grants = ["sessions:manage", "files:read"];
    }
  });

  it("says the agent is not available when its token is refused, not that its files are off limits", async () => {
    using _directory = await installAgentDirectory();
    paddock.tokenRefused = true;
    try {
      await using screen = await renderRepositories(AWAKE);
      await expect
        .element(screen.getByRole("status"))
        .toHaveTextContent("This agent is not available.");
      expect(paddock.execs).toEqual([]);
    } finally {
      paddock.tokenRefused = false;
      await fetchAgentToken({ agentIds: [AWAKE] } as never);
    }
  });
});
