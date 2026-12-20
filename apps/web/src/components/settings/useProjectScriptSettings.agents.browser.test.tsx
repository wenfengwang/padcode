import { installAgentDirectory } from "../../../test/paddockApp";
import type { ListedAgent } from "@t3tools/client-runtime/agents/directory";
import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  applyWorkspacesPatch,
  type SettingsPatch,
  type WorkspacesPatch,
} from "@t3tools/padcode-api/contract/settings";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const paddock = vi.hoisted(() => ({
  agent: {
    id: "agt_settings_actions",
    projectId: "prj_actions",
    template: null,
    templateStatus: null,
    metadata: { name: "Actions agent" },
    sandboxProvider: "local",
    sandboxOptions: {},
    createdAt: "2026-12-09T09:00:00.000Z",
    sandbox: { state: "awake" },
  },
  saves: [] as Array<{ settings: SettingsPatch } | { workspaces: WorkspacesPatch }>,
  cursor: 0,
}));

vi.mock(import("~/padcodeApi"), async (original) => ({
  ...(await original()),
  fetchAgents: async () => [
    { ...paddock.agent, grants: ["sessions:manage"] } as unknown as ListedAgent,
  ],
  fetchPaddockToken: async () =>
    ({
      token: "token",
      expiresAt: "2099-01-01T00:00:00.000Z",
      grants: ["sessions:manage"],
    }) as never,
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

import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { agentDirectoryAtom, fetchAgentToken } from "~/state/agents";
import { __setUserSettingsForTests, clearUserSettings } from "~/state/userSettings";
import type { NewProjectScriptInput } from "../projectScriptEditor";
import { useProjectScriptSettings } from "./useProjectScriptSettings";

const AGENT = EnvironmentId.make(paddock.agent.id);
const WORKSPACE = ProjectId.make("/home/user/workspace");
const RECORD_KEY = `${AGENT}:${WORKSPACE}`;
const input: NewProjectScriptInput = {
  name: "Build",
  command: "vp build",
  icon: "build",
  runOnWorktreeCreate: false,
  waitForSetup: false,
  runOnSettle: false,
  keybinding: "mod+shift+b",
  previewUrl: null,
  autoOpenPreview: false,
};

type ProjectScriptSettings = ReturnType<typeof useProjectScriptSettings>;

function Probe(props: { onResult: (settings: ProjectScriptSettings) => void }) {
  props.onResult(
    useProjectScriptSettings([
      {
        environmentId: AGENT,
        settings: DEFAULT_SERVER_SETTINGS,
        keybindings: [],
        project: { id: WORKSPACE, scripts: [] },
      },
    ]),
  );
  return null;
}

describe("useProjectScriptSettings on an agent workspace", () => {
  it("adds and removes an action in the workspace record, with its shortcut", async () => {
    using _directory = await installAgentDirectory();
    paddock.saves.length = 0;
    clearUserSettings();
    __setUserSettingsForTests({});
    await fetchAgentToken({ agentIds: [paddock.agent.id] } as never);
    let settings: ProjectScriptSettings | undefined;
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <Probe onResult={(next) => (settings = next)} />
      </AppAtomRegistryProvider>,
    );
    await vi.waitFor(() => expect(appAtomRegistry.get(agentDirectoryAtom)._tag).toBe("Success"));
    const onActionCreated = vi.fn<(scriptId: string) => void>();

    await act(async () => {
      expect((await settings!.submit(null, input, onActionCreated))._tag).toBe("Success");
    });
    expect(onActionCreated).toHaveBeenCalledExactlyOnceWith("build");
    await act(async () => {
      expect((await settings!.remove("build"))._tag).toBe("Success");
    });

    expect(paddock.saves).toEqual([
      {
        workspaces: {
          [RECORD_KEY]: {
            scripts: [
              {
                id: "build",
                name: "Build",
                command: "vp build",
                icon: "build",
                runOnWorktreeCreate: false,
              },
            ],
          },
        },
      },
      { settings: { keybindings: [{ key: "mod+shift+b", command: "script.build.run" }] } },
      { workspaces: { [RECORD_KEY]: { scripts: null } } },
      { settings: { keybindings: [] } },
    ]);
    clearUserSettings();
  });
});
