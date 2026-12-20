import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, FilesystemBrowseError, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { CommandPalette } from "./CommandPalette";
import { openThreadWorkspaceDialog } from "../state/threadWorkspace";

const browse = vi.hoisted(() => ({ failure: null as unknown }));

vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: () => async () => ({ _tag: "Success", value: undefined }),
}));
vi.mock("../state/environments", async (original) => ({
  ...(await original<typeof import("../state/environments")>()),
  useEnvironments: () => ({
    environments: [
      {
        environmentId: "local",
        label: "Local",
        connection: { phase: "connected" },
        entry: { target: { _tag: "PrimaryConnectionTarget" } },
        serverConfig: {
          environment: { platform: { os: "linux" }, capabilities: {} },
          settings: { addProjectBaseDirectory: "/workspace/" },
        },
      },
    ],
  }),
  usePrimaryEnvironmentId: () => "local",
}));
vi.mock("../state/agents", async (original) => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    ...(await original<typeof import("../state/agents")>()),
    agentDirectoryAtom: Atom.make(
      AsyncResult.success([
        {
          environmentId: "local",
          agent: { id: "local", metadata: { name: "Local" }, createdAt: "2026-03-01T00:00:00Z" },
          displayName: "Local",
          machineLabel: "Local",
        },
      ]),
    ),
  };
});
vi.mock("../state/agentFiles", async (original) => ({
  ...(await original<typeof import("../state/agentFiles")>()),
  useAgentFilesAccess: () => ({
    canReadFiles: true,
    canWriteFiles: true,
    isPending: false,
    error: null,
  }),
}));
vi.mock("../state/filesystem", async (original) => {
  const actual = await original<typeof import("../state/filesystem")>();
  const Cause = await import("effect/Cause");
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const failed = new Map<unknown, unknown>();
  return {
    ...actual,
    filesystemEnvironment: {
      ...actual.filesystemEnvironment,
      browse: () => {
        if (!failed.has(browse.failure))
          failed.set(browse.failure, Atom.make(AsyncResult.failure(Cause.fail(browse.failure))));
        return failed.get(browse.failure);
      },
    },
  };
});

const thread = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread"));
const folderField = () => page.getByPlaceholder("Choose a folder");
const agentMissing = "Padcode could not read your Paddock agent: agent agt_x not found.";

it("shows why the folders could not be listed", async () => {
  browse.failure = new FilesystemBrowseError({
    partialPath: "/workspace/",
    failure: "read_directory_failed",
    message: agentMissing,
  });
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openThreadWorkspaceDialog(thread, "project-directory"));
  await folderField().fill("/workspace/");

  await expect.element(page.getByRole("alert")).toHaveTextContent(agentMissing);
});

it("lists a missing folder as one to create, not as an error", async () => {
  browse.failure = new FilesystemBrowseError({
    partialPath: "/workspace/",
    failure: "read_directory_failed",
    pathMissing: true,
    message: agentMissing,
  });
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openThreadWorkspaceDialog(thread, "project-directory"));
  await folderField().fill("/workspace/");

  await expect.element(folderField()).toBeVisible();
  await expect.element(page.getByText(agentMissing)).not.toBeInTheDocument();
});
