import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { installAgentDirectory } from "../../../test/paddockApp";
import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { PierreEntryIcon } from "./PierreEntryIcon";
import { WorkspaceEntryIcon, WorkspaceEntryTooltip } from "./WorkspaceEntryIcon";

const listed = vi.hoisted(() => ({ folders: [] as string[] }));
// The sandbox tracker reads every agent's state from the agent list.
vi.mock(import("~/padcodeApi"), async (original) => ({
  ...(await original()),
  fetchAgents: async () =>
    [{ id: "agt_chips", metadata: {}, grants: [], sandbox: { state: "awake" } }] as never,
}));
vi.mock(import("~/state/paddockClient"), async (original) => ({
  ...(await original()),
  readPaddockClient: () =>
    ({
      agent: () => ({
        get: async () => ({ sandbox: { state: "awake" } }),
        files: {
          list: async function* ({ path }: { readonly path: string }) {
            listed.folders.push(path);
            yield* [
              { path: `${path}/src`, type: "directory", size: 4096, targetType: null },
              { path: `${path}/report.pdf`, type: "file", size: 2048, targetType: null },
            ];
          },
        },
      }),
    }) as never,
}));
vi.mock(import("~/state/agentFiles"), async (original) => ({
  ...(await original()),
  useAgentFilesAccess: () => ({
    canReadFiles: true,
    canWriteFiles: true,
    canOperateThreads: true,
    canUseTerminal: true,
    canReadUsage: true,
    isPending: false,
    error: null,
  }),
}));

it("shows an agent file's size and none for its folder, from one listing", async () => {
  using _directory = await installAgentDirectory();
  const environmentId = EnvironmentId.make("agt_chips");
  const cwd = "/home/user/workspace/app";
  await using screen = await render(
    <AppAtomRegistryProvider>
      <p data-testid="file">
        <WorkspaceEntryTooltip environmentId={environmentId} cwd={cwd} path="report.pdf" />
      </p>
      <p data-testid="folder">
        <WorkspaceEntryTooltip environmentId={environmentId} cwd={cwd} path="src" />
      </p>
      <span data-testid="folder-icon">
        <WorkspaceEntryIcon environmentId={environmentId} cwd={cwd} path="src" theme="light" />
      </span>
      <span data-testid="expected-folder-icon">
        <PierreEntryIcon pathValue="src" kind="directory" theme="light" />
      </span>
      <span data-testid="file-icon">
        <PierreEntryIcon pathValue="src" kind="file" theme="light" />
      </span>
    </AppAtomRegistryProvider>,
  );
  await expect.element(screen.getByTestId("file")).toHaveTextContent("report.pdf · 2 KB");
  await expect.element(screen.getByTestId("folder")).toHaveTextContent("src");
  await expect.element(screen.getByTestId("folder")).not.toHaveTextContent("·");
  const expectedIcon = screen.getByTestId("expected-folder-icon").element().innerHTML;
  expect(screen.getByTestId("file-icon").element().innerHTML).not.toBe(expectedIcon);
  await expect.poll(() => screen.getByTestId("folder-icon").element().innerHTML).toBe(expectedIcon);
  expect(listed.folders).toEqual([cwd]);
});
