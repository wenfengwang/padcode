import type { LiveFacts, Marker, Model, PaddockClient } from "@paddockai/client";
import { ProviderInstanceId, type RuntimeMode } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  draftSessionConfig,
  draftSessionHarness,
  isPaddockProviderAvailable,
  paddockComposerModel,
  paddockDefaultModelSelection,
  paddockEffort,
  paddockModelConfig,
  paddockPermissionMode,
  paddockProvider,
  paddockUnlistedEffortStatus,
  pendingPaddockModelWrite,
  savePaddockModelPick,
} from "./paddockSessionConfig.ts";
import { paddockRuntimeMode } from "./paddockSessions.ts";
import { paddockTestModel } from "./testing/paddockModel.ts";

const instanceId = ProviderInstanceId.make("claude-code");

const models: ReadonlyArray<Model> = [
  paddockTestModel("claude-opus-5-5", "anthropic"),
  paddockTestModel("claude-sonnet-5-5", "anthropic"),
  paddockTestModel("my-proxy-model", "proxy", "project"),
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
  subagents: null,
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

  it("leaves the model unset when the pick is the session's default", () => {
    expect(
      paddockModelConfig({
        instanceId,
        model: instanceId,
        options: [{ id: "effort", value: "low" }],
      }),
    ).toEqual({ effort: "low" });
  });
});

describe("existing session picks", () => {
  const model = "gpt-6.3-astra";
  const session = { harness: "claude-code", config: { model, effort: "max" as const } };
  const requested = { session, draft: null, nodes: [] };
  const marker = {
    scope: "session",
    turnId: null,
    at: { occurredAt: null, recordedAt: null },
    position: null,
  } as const;
  const applied = (to: string, error: string | null) => ({
    kind: "marker" as const,
    marker: {
      ...marker,
      id: `applied_${to}`,
      kind: "config_applied",
      data: {
        configRevision: 2,
        changes: [
          { change: "model", from: live.model, to: model, action: "changed", error: null },
          { change: "effort", from: "low", to, action: "changed", error },
        ],
      },
    } satisfies Marker,
  });

  it("keeps the new model through a late report, refresh and reopen without borrowing an effort", () => {
    const picking = paddockComposerModel({
      session: { harness: session.harness, config: live },
      live,
      draft: { instanceId, model, options: [{ id: "effort", value: "max" }] },
      nodes: [],
    });
    expect(picking).toEqual({ selection: { instanceId, model }, status: "Unconfirmed" });
    for (const facts of [live, null]) {
      expect(paddockComposerModel({ ...requested, live: facts })).toEqual({
        selection: { instanceId, model },
        status: "Unconfirmed",
      });
    }
    const switched = { ...requested, live: { model, effort: null } };
    expect(paddockComposerModel(switched)).toEqual({
      selection: { instanceId, model },
      status: "Unconfirmed: Max",
    });
    const nodes = [applied("max", "unsupported")];
    expect(paddockComposerModel({ ...switched, nodes })).toEqual({
      selection: { instanceId, model },
      status: "Effort unknown",
    });
    expect(paddockComposerModel({ ...requested, nodes, live: { model, effort: "low" } })).toEqual({
      selection: { instanceId, model, options: [{ id: "effort", value: "low" }] },
      status: null,
    });
  });

  it("does not use an old rejection or a late application for another effort as confirmation", () => {
    const update = (id: string, from: string, to: string) => ({
      kind: "marker" as const,
      marker: {
        ...marker,
        id,
        kind: "config_updated",
        data: {
          layer: "session",
          resetSessions: null,
          configRevision: null,
          changes: { effort: { from, to } },
        },
      } satisfies Marker,
    });
    const requestMax = update("requested_max", "low", "max");
    const nodes = [applied("max", "unsupported"), requestMax, applied("low", null)];
    const next = { ...requested, nodes, live: { model, effort: "low" as const } };
    expect(paddockComposerModel(next)).toEqual({
      selection: { instanceId, model, options: [{ id: "effort", value: "low" }] },
      status: "Unconfirmed: Max",
    });
    const repeated = [
      requestMax,
      update("requested_low", "max", "low"),
      update("requested_max_again", "low", "max"),
      applied("max", null),
    ];
    expect(paddockComposerModel({ ...next, nodes: repeated })).toEqual({
      selection: { instanceId, model, options: [{ id: "effort", value: "low" }] },
      status: "Unconfirmed: Max",
    });
    expect(paddockComposerModel({ ...next, live: { model, effort: "max" } })).toEqual({
      selection: { instanceId, model, options: [{ id: "effort", value: "max" }] },
      status: null,
    });
  });

  it("orders even equal picks per session and lets a new pick proceed after a failure", async () => {
    const first = Promise.withResolvers<void>();
    const writes: Array<[string, unknown]> = [];
    const client = {
      session: (id: string) => ({
        config: {
          update: (patch: unknown) => {
            writes.push([id, patch]);
            return writes.length === 1 ? first.promise : Promise.resolve();
          },
        },
      }),
    } as unknown as PaddockClient;
    const save = (id: string, value: string) =>
      savePaddockModelPick(
        client,
        id,
        {
          instanceId,
          model,
          options: [{ id: "effort", value }],
        },
        "effort",
      );
    const one = save("ses_a", "max");
    const two = save("ses_a", "low");
    const three = save("ses_a", "max");
    await save("ses_b", "high");
    expect(writes).toEqual([
      ["ses_a", { effort: "max" }],
      ["ses_b", { effort: "high" }],
    ]);
    expect(pendingPaddockModelWrite("ses_a")).toBe(three);
    first.reject(new Error("not saved"));
    await expect(one).rejects.toThrow("not saved");
    await Promise.all([two, three]);
    expect(writes.slice(2)).toEqual([
      ["ses_a", { effort: "low" }],
      ["ses_a", { effort: "max" }],
    ]);
    expect(pendingPaddockModelWrite("ses_a")).toBeUndefined();
  });
});

describe("draftSessionHarness", () => {
  const agents = [
    { environmentId: "bare", agent: { template: null } },
    { environmentId: "configured", agent: { template: { name: "padcode", version: 2 } } },
  ];

  it("leaves the template's harness to the template, except on a bare agent", () => {
    for (const selection of [null, { instanceId }]) {
      expect(draftSessionHarness(agents, "bare", selection)).toStrictEqual({
        harness: "claude-code",
      });
      expect(draftSessionHarness(agents, "configured", selection)).toStrictEqual({});
      expect(draftSessionHarness(agents, "unknown", selection)).toStrictEqual({});
    }
  });

  it("names any other harness the picked model is on, whatever the agent", () => {
    for (const harness of ["codex", "pi"]) {
      const selection = { instanceId: ProviderInstanceId.make(harness) };
      for (const environmentId of ["bare", "configured", "unknown"]) {
        expect(draftSessionHarness(agents, environmentId, selection)).toStrictEqual({ harness });
      }
      expect(draftSessionHarness([], "configured", selection)).toStrictEqual({ harness });
    }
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
      continuation: { groupKey: "claude-code" },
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
    expect(provider.models.map((model) => model.subProvider)).toEqual([
      undefined,
      undefined,
      "proxy",
    ]);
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

  it("does not treat empty vendor choices or unrepresentable levels as missing data", () => {
    const provider = paddockProvider({
      harness: "codex",
      models: [
        { ...paddockTestModel("empty", "vendor"), efforts: [] },
        { ...paddockTestModel("other", "vendor"), efforts: ["none", "minimal"] },
        { ...paddockTestModel("fixed", "vendor"), efforts: ["none", "medium", "xhigh"] },
      ],
      live: null,
      checkedAt,
    });
    const choices = provider.models.map((model) =>
      model.capabilities?.optionDescriptors?.flatMap((option) =>
        option.type === "select" ? option.options.map(({ id }) => id) : [],
      ),
    );
    expect(choices).toEqual([[], [], ["medium", "xhigh"]]);
  });

  it("keeps an excluded saved effort visible without treating it as active or changing the draft", () => {
    const model = "custom/limited";
    const selection = { instanceId, model, options: [{ id: "effort", value: "max" }] };
    const provider = paddockProvider({
      harness: instanceId,
      models: [{ ...paddockTestModel(model, "custom", "project"), efforts: ["high"] }],
      live: null,
      checkedAt,
    });
    const providers = [provider];
    const draft = paddockDefaultModelSelection(providers, selection);
    expect(draftSessionConfig({ modelSelection: draft, runtimeMode: null })).toEqual({
      model,
      effort: "max",
    });
    expect(paddockUnlistedEffortStatus(providers, draft, null)).toBe("Unconfirmed: Max");
    expect(paddockUnlistedEffortStatus(providers, draft, { model: "old", effort: "max" })).toBe(
      "Unconfirmed: Max",
    );
    expect(paddockUnlistedEffortStatus(providers, draft, { model, effort: "max" })).toBe("Max");
    expect(paddockUnlistedEffortStatus(providers, { instanceId, model }, null)).toBeNull();
    const changed = { ...selection, options: [{ id: "effort", value: "high" }] };
    expect(paddockUnlistedEffortStatus(providers, changed, null)).toBeNull();
    expect(paddockUnlistedEffortStatus([], selection, null)).toBeNull();
  });

  it("lists what the harness runs, models of other harnesses included", () => {
    const pi = paddockProvider({
      harness: "pi",
      models: [...models, paddockTestModel("gpt-5.5", "openai")],
      live: null,
      checkedAt,
    });
    expect(pi.models.map((model) => model.slug)).toEqual([
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "my-proxy-model",
      "gpt-5.5",
    ]);
  });

  it("offers the harness probe's commands until the session reports its own", () => {
    const commands = [
      { name: "/review", description: "Review", argumentHint: null, scope: "project" as const },
    ];
    expect(
      paddockProvider({ harness: "claude-code", models, live: null, checkedAt, commands })
        .slashCommands,
    ).toEqual([{ name: "review", description: "Review" }]);
    expect(
      paddockProvider({ harness: "claude-code", models, live, checkedAt, commands }).slashCommands,
    ).toEqual([
      { name: "compact", description: "Compact the context" },
      { name: "init", input: { hint: "[path]" } },
    ]);
  });

  it("takes the current model, effort, commands and skills from the live facts", () => {
    const provider = paddockProvider({ harness: "claude-code", models, live, checkedAt });
    expect(provider.models.find((model) => model.isDefault)?.slug).toBe("claude-sonnet-5-5");
    expect(
      provider.models.map((model) => model.capabilities?.optionDescriptors?.[0]?.currentValue),
    ).toEqual([undefined, "high", undefined]);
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

  it("keeps a deployment provider's models built in, whatever the provider is named", () => {
    const provider = paddockProvider({
      harness: "claude-code",
      models: [
        paddockTestModel("claude-opus-5-5", "proxy"),
        paddockTestModel("claude-opus-5-5-p", "anthropic", "project"),
      ],
      live: null,
      checkedAt,
    });
    expect(
      provider.models.map((model) => [model.slug, model.isCustom, model.subProvider ?? null]),
    ).toEqual([
      ["claude-opus-5-5", false, null],
      ["claude-opus-5-5-p", true, "anthropic"],
    ]);
  });

  it("keeps the session's running model with its effort levels when the catalog lacks it", () => {
    const provider = paddockProvider({
      harness: "claude-code",
      models,
      live: { ...live, model: "claude-opus-5-5[1m]" },
      checkedAt,
    });
    const running = provider.models.find((model) => model.slug === "claude-opus-5-5[1m]");
    expect(running).toMatchObject({ isCustom: false, isDefault: true });
    expect(running?.capabilities?.optionDescriptors?.[0]).toMatchObject({
      id: "effort",
      currentValue: "high",
    });
    expect(provider.models.filter((model) => model.slug === "claude-sonnet-5-5")).toHaveLength(1);
  });

  it("lists the session's configured model with its effort levels when the catalog lacks it", () => {
    const provider = paddockProvider({
      harness: "claude-code",
      models,
      live: null,
      sessionModel: "claude-opus-4-1",
      checkedAt,
    });
    const own = provider.models.find((model) => model.slug === "claude-opus-4-1");
    expect(own).toMatchObject({ isCustom: false });
    expect(own?.subProvider).toBeUndefined();
    expect(own?.capabilities?.optionDescriptors?.[0]).toMatchObject({ id: "effort" });
  });

  it("marks the agent config's model as the default before the harness reports one", () => {
    const provider = paddockProvider({
      harness: "claude-code",
      models,
      live: null,
      defaultModel: "claude-sonnet-5-5",
      checkedAt,
    });
    expect(
      provider.models.filter((model) => model.isDefault === true).map((model) => model.slug),
    ).toEqual(["claude-sonnet-5-5"]);
    const ownDefault = paddockProvider({
      harness: "claude-code",
      models,
      live: null,
      defaultModel: "claude-opus-4-1",
      checkedAt,
    }).models.find((model) => model.slug === "claude-opus-4-1");
    expect(ownDefault).toMatchObject({ isCustom: false, isDefault: true });
  });

  it("prefers the running model, then the session's model, over the agent config's", () => {
    const running = paddockProvider({
      harness: "claude-code",
      models,
      live,
      sessionModel: "claude-opus-5-5",
      defaultModel: "my-proxy-model",
      checkedAt,
    });
    expect(running.models.filter((model) => model.isDefault).map((model) => model.slug)).toEqual([
      "claude-sonnet-5-5",
    ]);
    const configured = paddockProvider({
      harness: "claude-code",
      models,
      live: null,
      sessionModel: "claude-opus-5-5",
      defaultModel: "my-proxy-model",
      checkedAt,
    });
    expect(configured.models.filter((model) => model.isDefault).map((model) => model.slug)).toEqual(
      ["claude-opus-5-5"],
    );
  });

  it("offers Pi bypass only", () => {
    expect(
      paddockProvider({ harness: "pi", models, live: null, checkedAt }).supportedRuntimeModes,
    ).toEqual(["full-access"]);
  });
});

describe("isPaddockProviderAvailable", () => {
  const checkedAt = "2026-12-09T00:00:00.000Z";
  const providers = ["claude-code", "codex", "pi"].map((harness) =>
    paddockProvider({ harness, models, live: null, checkedAt }),
  );

  it.each(["claude-code", "codex", "pi"])("offers the agent's %s harness", (harness) => {
    expect(isPaddockProviderAvailable(providers, harness)).toBe(true);
  });

  it("refuses a harness whose provider is disabled or unavailable", () => {
    const [claude] = providers;
    expect(isPaddockProviderAvailable([{ ...claude!, enabled: false }], "claude-code")).toBe(false);
    expect(
      isPaddockProviderAvailable([{ ...claude!, availability: "unavailable" }], "claude-code"),
    ).toBe(false);
  });

  it("refuses a harness the agent does not list", () => {
    expect(isPaddockProviderAvailable(providers, "opencode")).toBe(false);
    expect(isPaddockProviderAvailable([], "claude-code")).toBe(false);
  });
});

describe("paddockDefaultModelSelection", () => {
  const checkedAt = "2026-12-09T00:00:00.000Z";
  const claude = paddockProvider({ harness: "claude-code", models, live: null, checkedAt });
  const codex = {
    ...paddockProvider({ harness: "codex", models, live: null, checkedAt }),
    enabled: false,
  };
  const selection = (instanceId: string, model: string) => ({
    instanceId: ProviderInstanceId.make(instanceId),
    model,
  });

  it("keeps a default the agent runs on an available harness that lists it", () => {
    const sonnet = selection("claude-code", "claude-sonnet-5-5");
    expect(paddockDefaultModelSelection([claude, codex], sonnet)).toBe(sonnet);
    const gpt = selection("codex", "gpt-5.5");
    const onCodex = paddockProvider({
      harness: "codex",
      models: [paddockTestModel("gpt-5.5", "openai")],
      live: null,
      checkedAt,
    });
    expect(paddockDefaultModelSelection([claude, onCodex], gpt)).toBe(gpt);
  });

  it("leaves the agent's own model when the harness is off, missing, or does not list the model", () => {
    expect(
      paddockDefaultModelSelection([claude, codex], selection("codex", "claude-opus-5-5")),
    ).toBeNull();
    expect(
      paddockDefaultModelSelection([claude], selection("opencode", "claude-opus-5-5")),
    ).toBeNull();
    expect(
      paddockDefaultModelSelection([claude], selection("claude-code", "claude-retired-1")),
    ).toBeNull();
    expect(paddockDefaultModelSelection([claude], null)).toBeNull();
  });
});
