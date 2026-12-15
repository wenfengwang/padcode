import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { selectSettingsTargets } from "./sharedSettings.ts";

function environment(id: string, phase: EnvironmentConnectionPhase, loaded = true) {
  return {
    environmentId: EnvironmentId.make(id),
    connection: { phase },
    serverConfig: loaded ? { settings: {} } : null,
  };
}

describe("selectSettingsTargets", () => {
  const laptop = environment("laptop", "connected");
  const offline = environment("offline", "offline");
  const agent = environment("agent", "available");
  const loadingAgent = environment("loading-agent", "available", false);
  const agentIds = new Set([agent.environmentId, loadingAgent.environmentId]);

  it("needs a connection for a T3 environment but only a config for an agent", () => {
    expect(selectSettingsTargets([laptop, offline, agent, loadingAgent], agentIds).targets).toEqual(
      [laptop, agent],
    );
  });

  it("leaves every agent out of the T3 selection, loaded or not", () => {
    expect(selectSettingsTargets([laptop, offline, agent, loadingAgent], agentIds).t3).toEqual({
      environments: [laptop, offline],
      targets: [laptop],
    });
  });

  it("has an empty T3 selection when only agents are selected", () => {
    expect(selectSettingsTargets([agent, loadingAgent], agentIds)).toEqual({
      targets: [agent],
      t3: { environments: [], targets: [] },
      agents: { environments: [agent, loadingAgent], targets: [agent] },
    });
  });

  it("keeps only agents in the agent selection, a loading one without a config as no target", () => {
    expect(selectSettingsTargets([laptop, offline, agent, loadingAgent], agentIds).agents).toEqual({
      environments: [agent, loadingAgent],
      targets: [agent],
    });
  });
});
