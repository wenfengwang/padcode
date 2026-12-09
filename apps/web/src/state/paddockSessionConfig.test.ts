import type { LiveFacts, Model } from "@paddockai/client";
import { paddockRuntimeMode } from "@t3tools/client-runtime/paddock-sessions";
import { ProviderInstanceId, type RuntimeMode } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  draftSessionConfig,
  paddockEffort,
  paddockModelConfig,
  paddockPermissionMode,
  paddockProvider,
} from "./paddockSessionConfig";

const instanceId = ProviderInstanceId.make("claude-code");

const models: ReadonlyArray<Model> = [
  { name: "claude-opus-5-5", harness: "claude-code", source: "platform", provider: null },
  { name: "claude-sonnet-5-5", harness: "claude-code", source: "platform", provider: null },
  { name: "my-proxy-model", harness: "claude-code", source: "project", provider: "proxy" },
  { name: "gpt-5.5", harness: "codex", source: "platform", provider: null },
];

const live: LiveFacts = {
  model: "claude-sonnet-5-5",
  smallModel: null,
  effort: "high",
  speed: null,
  permissionMode: "bypass",
  rules: null,
  mcpServers: null,
  marketplaces: null,
  plugins: null,
  skills: [
    {
      name: "review",
      description: " Reviews a diff ",
      scope: "project",
      enabled: true,
      files: null,
    },
    { name: "off", description: null, scope: null, enabled: false, files: null },
  ],
  env: null,
  context: null,
  commands: [
    { name: "/compact", description: "Compact the context", argumentHint: null, scope: "builtin" },
    { name: "init", description: null, argumentHint: " [path] ", scope: "builtin" },
    { name: "/", description: null, argumentHint: null, scope: null },
  ],
};

describe("permission modes", () => {
  it("maps each runtime mode onto a Paddock permission mode and back", () => {
    const modes: ReadonlyArray<RuntimeMode> = ["full-access", "auto", "auto-accept-edits"];
    expect(modes.map(paddockPermissionMode)).toEqual(["bypass", "auto", "workspace"]);
    expect(modes.map((mode) => paddockRuntimeMode(paddockPermissionMode(mode)))).toEqual(modes);
  });

  it("runs approval-required in workspace, Paddock's narrowest mode", () => {
    expect(paddockPermissionMode("approval-required")).toBe("workspace");
  });

  it("shows a session without a permission mode as full access", () => {
    expect(paddockRuntimeMode(null)).toBe("full-access");
  });
});

describe("effort", () => {
  it("reads the effort option and drops values Paddock does not know", () => {
    expect(paddockEffort([{ id: "effort", value: "xhigh" }])).toBe("xhigh");
    expect(paddockEffort([{ id: "effort", value: "ultrathink" }])).toBeNull();
    expect(paddockEffort([{ id: "reasoningEffort", value: "high" }])).toBeNull();
    expect(paddockEffort(undefined)).toBeNull();
  });

  it("clears the session's effort when a pick carries none", () => {
    expect(paddockModelConfig({ instanceId, model: "claude-opus-5-5" })).toEqual({
      model: "claude-opus-5-5",
      effort: null,
    });
    expect(
      paddockModelConfig({
        instanceId,
        model: "claude-opus-5-5",
        options: [{ id: "effort", value: "max" }],
      }),
    ).toEqual({ model: "claude-opus-5-5", effort: "max" });
  });
});

describe("draftSessionConfig", () => {
  it("carries the draft's model, effort and permission mode", () => {
    expect(
      draftSessionConfig({
        modelSelection: {
          instanceId,
          model: "claude-sonnet-5-5",
          options: [{ id: "effort", value: "low" }],
        },
        runtimeMode: "auto-accept-edits",
      }),
    ).toEqual({ model: "claude-sonnet-5-5", effort: "low", permissionMode: "workspace" });
  });

  it("leaves model, effort and permission mode to the agent without a pick", () => {
    expect(draftSessionConfig({ modelSelection: null, runtimeMode: "full-access" })).toEqual({
      permissionMode: "bypass",
    });
    expect(draftSessionConfig({ modelSelection: null, runtimeMode: null })).toEqual({});
  });
});

describe("paddockProvider", () => {
  const checkedAt = "2026-12-09T00:00:00.000Z";

  it("lists the harness's models with Paddock's effort levels", () => {
    const provider = paddockProvider({ harness: "claude-code", models, live: null, checkedAt });
    expect(provider).toMatchObject({
      instanceId: "claude-code",
      driver: "paddock",
      displayName: "Claude Code",
      iconDriverKind: "claudeAgent",
      supportedRuntimeModes: ["full-access", "auto", "auto-accept-edits"],
      status: "ready",
      slashCommands: [],
      skills: [],
    });
    expect(provider.models.map((model) => [model.slug, model.isCustom])).toEqual([
      ["claude-opus-5-5", false],
      ["claude-sonnet-5-5", false],
      ["my-proxy-model", true],
    ]);
    expect(provider.models[2]?.subProvider).toBe("proxy");
    const effort = provider.models[0]?.capabilities?.optionDescriptors?.[0];
    expect(effort).toMatchObject({ id: "effort", type: "select", role: "reasoning" });
    expect(effort?.type === "select" ? effort.options.map((option) => option.id) : []).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(effort?.currentValue).toBeUndefined();
  });

  it("takes the current model, effort, commands and skills from the live facts", () => {
    const provider = paddockProvider({ harness: "claude-code", models, live, checkedAt });
    expect(provider.models.find((model) => model.isDefault)?.slug).toBe("claude-sonnet-5-5");
    expect(provider.models[0]?.capabilities?.optionDescriptors?.[0]?.currentValue).toBe("high");
    expect(provider.slashCommands).toEqual([
      { name: "compact", description: "Compact the context" },
      { name: "init", input: { hint: "[path]" } },
    ]);
    expect(provider.skills).toEqual([
      {
        name: "review",
        description: "Reviews a diff",
        path: "review",
        scope: "project",
        enabled: true,
      },
      { name: "off", path: "off", enabled: false },
    ]);
  });

  it("offers Pi bypass only", () => {
    expect(
      paddockProvider({ harness: "pi", models, live: null, checkedAt }).supportedRuntimeModes,
    ).toEqual(["full-access"]);
  });
});
