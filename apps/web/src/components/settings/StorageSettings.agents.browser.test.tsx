import { agentServerConfig } from "@t3tools/client-runtime/agents/capabilities";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";
import type { EnvironmentPresentation } from "../../state/environments";

const agentId = EnvironmentId.make("agt_storage");
const config = agentServerConfig({
  agent: { environmentId: agentId, machineLabel: "Agent" },
  providers: [],
  version: "0.2.0",
});
const environments: EnvironmentPresentation[] = [
  {
    environmentId: agentId,
    label: "Agent",
    displayUrl: "",
    relayManaged: false,
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId: agentId,
        label: "Agent",
        httpBaseUrl: "http://localhost:12345",
        wsBaseUrl: "ws://localhost:12345/ws",
      }),
      profile: Option.none(),
      enabled: true,
    },
    connection: { phase: "available", error: null, traceId: null },
    refusedRouteIds: [],
    serverConfig: config,
  },
];

vi.mock(import("../../state/agents"), async (original) => ({
  ...(await original()),
  agentEnvironmentIdsAtom: Atom.make((): ReadonlySet<EnvironmentId> => new Set([agentId])),
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments,
    presentationById: new Map(),
  }),
  usePrimaryEnvironmentId: () => null,
  readEnvironment: () => environments[0]!,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
  useServerConfigs: () => new Map([[agentId, config]]),
}));

import { SettingsScopeProvider } from "./SettingsScopeContext";
import {
  StorageCleanupSections,
  WorktreeCleanupSection,
  WorktreesDirectoryRow,
} from "./StorageSettings";

it("keeps worktree and maintenance rows read-only for an agent, without an update notice", async () => {
  await using screen = await render(
    <SettingsScopeProvider search={{ machine: agentId }} onChange={() => {}}>
      <WorktreesDirectoryRow />
      <WorktreeCleanupSection />
      <StorageCleanupSections />
    </SettingsScopeProvider>,
    { router: "/settings/worktrees" },
  );

  const controls = [
    screen.getByRole("textbox", { name: "Worktree location" }),
    screen.getByRole("switch", { name: "Delete worktrees with deleted threads" }),
    screen.getByRole("switch", { name: "Delete old browser artifacts" }),
    screen.getByRole("switch", { name: "Delete old rotated logs" }),
  ];
  for (const control of controls) {
    expect(control.element().closest("[inert]")).not.toBeNull();
  }
  expect(screen.container.textContent).not.toMatch(/Update the selected/);
});
