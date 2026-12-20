import { installAgentDirectory } from "../../test/paddockApp";
import { useAtomValue } from "@effect/atom-react";
import type { ListedAgent } from "@t3tools/client-runtime/agents/directory";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import {
  applyWorkspacesPatch,
  type SettingsPatch,
  type WorkspacesPatch,
} from "@t3tools/padcode-api/contract/settings";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { isMacPlatform } from "~/lib/utils";
import { render } from "../../test/render";

const paddock = vi.hoisted(() => ({
  agent: {
    id: "agt_actions",
    projectId: "prj_actions",
    template: null,
    templateStatus: null,
    metadata: { name: "Actions agent" },
    sandboxProvider: "local",
    sandboxOptions: {},
    createdAt: "2026-12-09T09:00:00.000Z",
    sandbox: { state: "awake" },
  },
  grants: ["sessions:manage", "terminal"],
  saves: [] as Array<{ settings: SettingsPatch } | { workspaces: WorkspacesPatch }>,
  cursor: 0,
}));

vi.mock(import("~/padcodeApi"), async (original) => ({
  ...(await original()),
  fetchAgents: async () => [{ ...paddock.agent, grants: paddock.grants } as unknown as ListedAgent],
  fetchPaddockToken: async () =>
    ({ token: "token", expiresAt: "2099-01-01T00:00:00.000Z", grants: paddock.grants }) as never,
  execInAgent: () => Promise.reject(new Error("No sandbox in this test.")),
  patchSettings: async (patch: SettingsPatch) => {
    paddock.saves.push({ settings: patch });
    const { readUserSettings } = await import("~/state/userSettings");
    return { settings: { ...readUserSettings(), ...patch }, cursor: ++paddock.cursor };
  },
  patchWorkspaces: async (patch: WorkspacesPatch) => {
    paddock.saves.push({ workspaces: patch });
    const { readUserSettings } = await import("~/state/userSettings");
    const settings = readUserSettings();
    return {
      settings: { ...settings, workspaces: applyWorkspacesPatch(settings.workspaces, patch) },
      cursor: ++paddock.cursor,
    };
  },
}));

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { fetchAgentToken } from "~/state/agents";
import { environmentProjects } from "~/state/projects";
import {
  __setUserSettingsForTests,
  clearUserSettings,
  updateUserWorkspaces,
} from "~/state/userSettings";
import { useProjectScriptEditing } from "./chat/useProjectScriptEditing";
import ProjectScriptsControl from "./ProjectScriptsControl";

const AGENT = EnvironmentId.make(paddock.agent.id);
const WORKSPACE = ProjectId.make("/home/user/workspace");
const RECORD_KEY = `${AGENT}:${WORKSPACE}`;

function AgentWorkspaceActions() {
  const project = useAtomValue(
    environmentProjects.projectAtom({ environmentId: AGENT, projectId: WORKSPACE }),
  );
  const editing = useProjectScriptEditing({
    environmentId: AGENT,
    project,
    settings: DEFAULT_UNIFIED_SETTINGS,
  });
  if (project === null) return null;
  return (
    <ProjectScriptsControl
      environmentId={AGENT}
      scripts={resolveProjectScripts(DEFAULT_UNIFIED_SETTINGS, project)}
      onRunScript={() => {}}
      onAddScript={editing.saveProjectScript}
      onUpdateScript={editing.updateProjectScript}
      onDeleteScript={editing.deleteProjectScript}
    />
  );
}

async function renderActions(settings: SettingsPatch, workspaces: WorkspacesPatch = {}) {
  clearUserSettings();
  __setUserSettingsForTests(settings);
  await updateUserWorkspaces(workspaces);
  paddock.saves.length = 0;
  await fetchAgentToken({ agentIds: [paddock.agent.id] } as never);
  const screen = await render(
    <AppAtomRegistryProvider>
      <AgentWorkspaceActions />
    </AppAtomRegistryProvider>,
  );
  return {
    async [Symbol.asyncDispose]() {
      await screen[Symbol.asyncDispose]();
      clearUserSettings();
    },
  };
}

const mod = isMacPlatform(navigator.platform) ? "Meta" : "Control";

describe("actions on an agent workspace", () => {
  it("saves a new action in the workspace record and its shortcut in the user's keybindings", async () => {
    using _directory = await installAgentDirectory();
    await using _screen = await renderActions({});
    await page.getByRole("button", { name: "Add action" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Name" }).fill("Test");
    await dialog.getByRole("textbox", { name: "Command" }).fill("vp test");
    await dialog.getByLabelText("Keybinding").click();
    await userEvent.keyboard(`{${mod}>}{Shift>}y{/Shift}{/${mod}}`);
    await dialog.getByRole("button", { name: "Save action" }).click();

    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Run Test" })).toBeVisible();
    await expect
      .poll(() => paddock.saves)
      .toEqual([
        {
          workspaces: {
            [RECORD_KEY]: {
              scripts: [
                {
                  id: "test",
                  name: "Test",
                  command: "vp test",
                  icon: "play",
                  runOnWorktreeCreate: false,
                },
              ],
            },
          },
        },
        { settings: { keybindings: [{ key: "mod+shift+y", command: "script.test.run" }] } },
      ]);
  });

  it("deletes an action from the workspace record with its shortcut", async () => {
    using _directory = await installAgentDirectory();
    await using _screen = await renderActions(
      { keybindings: [{ key: "mod+shift+l", command: "script.lint.run" }] },
      {
        [RECORD_KEY]: {
          title: "Kept",
          scripts: [
            {
              id: "lint",
              name: "Lint",
              command: "vp lint",
              icon: "lint",
              runOnWorktreeCreate: false,
            },
          ],
        },
      },
    );
    await page.getByRole("button", { name: "Script actions" }).click();
    await userEvent.hover(page.getByRole("menuitem", { name: /Lint/ }));
    await page.getByRole("button", { name: "Edit Lint" }).click();
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByLabelText("Keybinding")).toHaveValue("mod+shift+l");
    await dialog.getByRole("button", { name: "Delete" }).click();
    await page.getByRole("button", { name: "Delete action" }).click();

    await expect.element(page.getByRole("button", { name: "Add action" })).toBeVisible();
    await expect
      .poll(() => paddock.saves)
      .toEqual([
        { workspaces: { [RECORD_KEY]: { scripts: null } } },
        { settings: { keybindings: [] } },
      ]);
  });

  it("keeps an action from taking the id and shortcut of one in a workspace no longer listed", async () => {
    using _directory = await installAgentDirectory();
    const hidden = `agt_hidden:${WORKSPACE}`;
    await using _screen = await renderActions(
      { keybindings: [{ key: "mod+shift+t", command: "script.test.run" }] },
      {
        [hidden]: {
          scripts: [
            {
              id: "test",
              name: "Test",
              command: "vp test",
              icon: "test",
              runOnWorktreeCreate: false,
            },
          ],
        },
      },
    );
    await page.getByRole("button", { name: "Add action" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Name" }).fill("Test");
    await dialog.getByRole("textbox", { name: "Command" }).fill("vp test --watch");
    await dialog.getByLabelText("Keybinding").click();
    await userEvent.keyboard(`{${mod}>}{Shift>}y{/Shift}{/${mod}}`);
    await dialog.getByRole("button", { name: "Save action" }).click();

    await expect
      .poll(() => paddock.saves)
      .toEqual([
        {
          workspaces: {
            [RECORD_KEY]: { scripts: [expect.objectContaining({ id: "test-2" })] },
          },
        },
        {
          settings: {
            keybindings: [
              { key: "mod+shift+t", command: "script.test.run" },
              { key: "mod+shift+y", command: "script.test-2.run" },
            ],
          },
        },
      ]);
  });

  it("offers no worktree or settle roles, which nothing runs for an agent", async () => {
    using _directory = await installAgentDirectory();
    await using _screen = await renderActions({});
    await page.getByRole("button", { name: "Add action" }).click();
    const dialog = page.getByRole("dialog");
    await expect
      .element(
        dialog.getByText(
          "Agent workspaces don't run actions on worktree creation or when a thread settles.",
        ),
      )
      .toBeVisible();
    for (const name of [
      "Run automatically on worktree creation",
      "Run in the thread's worktree when the thread settles",
      "Stop this action when the thread settles",
    ]) {
      await expect.element(dialog.getByRole("switch", { name })).toBeDisabled();
    }
  });

  it("keeps actions closed to a user who cannot operate the agent", async () => {
    using _directory = await installAgentDirectory();
    paddock.grants = ["terminal"];
    try {
      await using _screen = await renderActions({});
      await expect.element(page.getByRole("button", { name: "Add action" })).toBeDisabled();
    } finally {
      paddock.grants = ["sessions:manage", "terminal"];
    }
  });
});
