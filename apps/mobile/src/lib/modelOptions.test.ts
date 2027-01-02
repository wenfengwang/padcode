import { describe, expect, it } from "vite-plus/test";

import type { Model } from "@paddockai/client";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { agentSessionProviders } from "@t3tools/client-runtime/agents/models";
import { paddockProvider } from "@t3tools/client-runtime/paddock-session-config";
import { paddockTestModel } from "@t3tools/client-runtime/testing/paddock-model";
import { applyProviderOptionSelection, resolveProviderOptionDescriptors } from "./providerOptions";

import {
  buildModelOptions,
  describeUnavailableModelSelection,
  groupByProvider,
  isModelSelectionUnavailable,
  resolveDefaultableModelSelection,
  resolveNewTaskModelSelection,
  resolveSelectableModelSelection,
  withStoredThreadModelOptions,
  withUnavailableProviders,
  type ModelOption,
} from "./modelOptions";
import { groupModelsBySubProvider } from "@t3tools/client-runtime/providerSubProviders";
import { canCommitPendingModel } from "../features/threads/thread-settings-sheet-state";

describe("mobile model options", () => {
  it("distinguishes same-name OpenCode models without changing their routing", () => {
    const sources = [
      { id: "anthropic", label: "Anthropic" },
      { id: "github-copilot", label: "GitHub Copilot" },
      { id: "opencode", label: "OpenCode Zen" },
    ];
    const config = {
      providers: [
        {
          instanceId: "opencode_work",
          driver: "opencode",
          displayName: "OpenCode Work",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: sources.map((source) => ({
            slug: `${source.id}/claude-fable-5`,
            name: "Claude Fable 5",
            subProvider: source.label,
            isCustom: false,
            capabilities: null,
          })),
        },
      ],
    } as unknown as ServerConfig;
    const selection = {
      instanceId: ProviderInstanceId.make("opencode_work"),
      model: "github-copilot/claude-fable-5",
    };

    const options = buildModelOptions(config, selection, undefined);

    expect(options).toMatchObject(
      sources.map((source) => ({
        key: `opencode_work:${source.id}/claude-fable-5`,
        label: "Claude Fable 5",
        subtitle: source.label,
        providerLabel: "OpenCode Work",
        selection: {
          instanceId: "opencode_work",
          model: `${source.id}/claude-fable-5`,
        },
      })),
    );
    expect(groupByProvider(options)).toEqual([
      { providerKey: "opencode_work", providerLabel: "OpenCode Work", models: options },
    ]);
  });

  it("groups fx's models under its backends, keeping a signed-out backend", () => {
    const subProviders = [
      { name: "Codex subscription" },
      { name: "Grok subscription", unavailableReason: "Signed out." },
    ];
    const config = {
      providers: [
        {
          instanceId: "fx",
          driver: "fx",
          displayName: "fx",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          subProviders,
          models: [
            { slug: "default", name: "Default (gpt-5.5)", isCustom: false, capabilities: null },
            {
              slug: "codex:gpt-5.5",
              name: "gpt-5.5",
              subProvider: "Codex subscription",
              isCustom: false,
              capabilities: null,
            },
          ],
        },
      ],
    } as unknown as ServerConfig;

    const [group] = groupByProvider(buildModelOptions(config, null, undefined));
    expect(group?.subProviders).toEqual(subProviders);
    const { ungrouped, groups } = groupModelsBySubProvider(
      group?.models ?? [],
      group?.subProviders ?? [],
      (option) => option.subtitle,
    );
    expect(ungrouped.map((option) => option.key)).toEqual(["fx:default"]);
    expect(groups.map(({ subProvider, models }) => [subProvider.name, models.length])).toEqual([
      ["Codex subscription", 1],
      ["Grok subscription", 0],
    ]);
  });

  it("does not materialize catalog defaults for missing stored options", () => {
    const config = {
      providers: [
        {
          instanceId: "codex",
          driver: "codex",
          displayName: "Codex",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [
            {
              slug: "gpt-test",
              name: "GPT Test",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "serviceTier",
                    label: "Service Tier",
                    type: "select",
                    options: [
                      { id: "default", label: "Standard", isDefault: true },
                      { id: "priority", label: "Fast" },
                    ],
                    currentValue: "default",
                  },
                ],
              },
            },
          ],
        },
      ],
    } as unknown as ServerConfig;

    const [option] = buildModelOptions(
      config,
      {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-test",
      },
      undefined,
    );

    expect(option?.capabilities?.optionDescriptors?.[0]?.id).toBe("serviceTier");
    expect(option?.selection.options).toBeUndefined();

    const [emptyOption] = buildModelOptions(
      config,
      {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-test",
        options: [],
      },
      undefined,
    );
    expect(emptyOption?.selection).toEqual(option?.selection);

    const [explicitOption] = buildModelOptions(
      config,
      {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-test",
        options: [{ id: "serviceTier", value: "priority" }],
      },
      undefined,
    );
    expect(explicitOption?.selection.options).toEqual([{ id: "serviceTier", value: "priority" }]);
  });

  it("carries a thread's stored options onto an optionless pick of its own model", () => {
    const claude = ProviderInstanceId.make("claudeAgent");
    const stored: ModelSelection = {
      instanceId: claude,
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "high" }],
    };
    expect(
      withStoredThreadModelOptions({ instanceId: claude, model: stored.model }, stored),
    ).toEqual(stored);
    const remembered: ModelSelection = { ...stored, options: [{ id: "effort", value: "low" }] };
    expect(withStoredThreadModelOptions(remembered, stored)).toBe(remembered);
    const otherInstance: ModelSelection = {
      instanceId: ProviderInstanceId.make("claude_work"),
      model: stored.model,
    };
    expect(withStoredThreadModelOptions(otherInstance, stored)).toBe(otherInstance);
    const otherModel: ModelSelection = { instanceId: claude, model: "claude-sonnet-5-5" };
    expect(withStoredThreadModelOptions(otherModel, stored)).toBe(otherModel);
  });

  it("limits existing threads to their provider while new tasks keep every provider", () => {
    const providers = ["codex", "claudeAgent"].map((instanceId) => ({
      instanceId,
      driver: instanceId,
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      models: [{ slug: "test", name: instanceId, capabilities: null }],
    }));
    const config = { providers } as unknown as ServerConfig;
    const selection = { instanceId: ProviderInstanceId.make("codex"), model: "test" };

    expect(
      buildModelOptions(config, selection, undefined).map((option) => option.providerKey),
    ).toEqual(["codex", "claudeAgent"]);
    expect(buildModelOptions(config, selection, selection.instanceId)).toEqual(
      buildModelOptions(config, selection, undefined).filter(
        (option) => option.providerKey === "codex",
      ),
    );
  });

  it("keeps accounts in the continuation group and excludes other providers", () => {
    const config = {
      providers: [
        { instanceId: "codex", driver: "codex", continuation: { groupKey: "shared" } },
        { instanceId: "codex_work", driver: "codex", continuation: { groupKey: "shared" } },
        { instanceId: "codex_other", driver: "codex", continuation: { groupKey: "other" } },
        { instanceId: "claude", driver: "claudeAgent", continuation: { groupKey: "shared" } },
      ].map((provider) => ({
        ...provider,
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "test", name: "Test", capabilities: null }],
      })),
    } as unknown as ServerConfig;
    expect(
      buildModelOptions(config, null, ProviderInstanceId.make("codex")).map(
        (option) => option.providerKey,
      ),
    ).toEqual(["codex", "codex_work"]);
  });

  it("carries account badges into catalog and saved fallback models", () => {
    const config = {
      providers: [
        { instanceId: "codex", driver: "codex", displayName: "Personal" },
        { instanceId: "codex_work", driver: "codex", displayName: "Work", accentColor: "#123456" },
      ].map((provider) => ({
        ...provider,
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "test", name: "Test", capabilities: null }],
      })),
    } as unknown as ServerConfig;
    const selection = { instanceId: ProviderInstanceId.make("codex_work"), model: "saved" };
    const options = buildModelOptions(config, selection, undefined);
    expect(options[0]?.providerBadge).toEqual({ displayName: "Personal", showBadge: true });
    expect(options[1]?.providerBadge).toEqual({
      displayName: "Work",
      accentColor: "#123456",
      showBadge: true,
    });
    expect(options[2]?.providerBadge).toEqual(options[1]?.providerBadge);
    expect(
      buildModelOptions({ ...config, providers: config.providers.slice(0, 1) }, null, undefined)[0]
        ?.providerBadge?.showBadge,
    ).toBe(false);
  });

  it("draws Paddock instances with their harness icon and keeps their badges off", () => {
    const config = {
      providers: [
        { instanceId: "paddock-claude", iconDriverKind: "claudeAgent" },
        { instanceId: "paddock-codex", iconDriverKind: "codex" },
        { instanceId: "paddock-pi", iconDriverKind: "pi" },
      ].map((provider) => ({
        ...provider,
        driver: "paddock",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "test", name: "Test", capabilities: null }],
      })),
    } as unknown as ServerConfig;
    const options = buildModelOptions(config, null, undefined);
    expect(options.map((option) => option.providerDriver)).toEqual([
      "paddock",
      "paddock",
      "paddock",
    ]);
    expect(options.map((option) => option.providerIconDriver)).toEqual([
      "claudeAgent",
      "codex",
      "pi",
    ]);
    expect(options.map((option) => option.providerBadge?.showBadge)).toEqual([false, false, false]);
  });

  it.each(["disabled", "unavailable"] as const)(
    "retains the selected %s provider's fallback in a filtered catalog",
    (state) => {
      const selection = {
        instanceId: ProviderInstanceId.make("work"),
        model: "saved-model",
        options: [{ id: "native-option", value: "saved-choice" }],
      };
      const provider = {
        instanceId: selection.instanceId,
        driver: "opencode",
        displayName: "Work",
        enabled: state !== "disabled",
        installed: true,
        availability: state === "unavailable" ? "unavailable" : "available",
        auth: { status: "authenticated" },
        models: [{ slug: selection.model, name: "Saved model", capabilities: null }],
      };
      const config = {
        providers: [provider],
        settings: { providerInstances: { work: { driver: "opencode" } } },
      } as unknown as ServerConfig;
      const options = buildModelOptions(config, selection, selection.instanceId);
      expect(options).toEqual(buildModelOptions(config, selection, undefined));
      expect(options).toHaveLength(1);
      expect(options[0]).toMatchObject({ selection, isUnavailable: true });
    },
  );

  it("rejects stored selections whose provider is not usable", () => {
    const config = {
      providers: [
        {
          instanceId: "codex",
          driver: "codex",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [
            { slug: "gpt-5.6-sol", name: "GPT-5.6 Sol", isCustom: false, capabilities: null },
          ],
        },
        {
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          enabled: false,
          installed: true,
          auth: { status: "authenticated" },
          models: [],
        },
      ],
    } as unknown as ServerConfig;

    const usable = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.6-sol",
    };
    const disabled = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-5",
    };
    const removed = {
      instanceId: ProviderInstanceId.make("codex_personal"),
      model: "gpt-5.6-sol",
    };

    expect(resolveSelectableModelSelection(config, usable)).toBe(usable);
    expect(resolveSelectableModelSelection(config, disabled)).toBeNull();
    expect(resolveSelectableModelSelection(config, removed)).toBeNull();
    expect(isModelSelectionUnavailable(config, disabled)).toBe(true);
    expect(isModelSelectionUnavailable(config, removed)).toBe(false);
    expect(resolveSelectableModelSelection(null, disabled)).toBe(disabled);
  });

  it("keeps legacy and unlisted models out of implicit defaults", () => {
    const config = {
      providers: [
        {
          instanceId: "codex",
          driver: "codex",
          displayName: "Codex",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [
            { slug: "gpt-5.6-sol", name: "GPT-5.6 Sol", isCustom: false, capabilities: null },
            {
              slug: "gpt-5.4",
              name: "GPT-5.4",
              isCustom: false,
              isLegacy: true,
              capabilities: null,
            },
          ],
        },
      ],
    } as unknown as ServerConfig;

    const current = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" };
    const legacy = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

    expect(resolveDefaultableModelSelection(config, current)).toBe(current);
    expect(resolveDefaultableModelSelection(config, legacy)).toBeNull();
    expect(
      resolveDefaultableModelSelection(config, {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-4.1",
      }),
    ).toBeNull();
    expect(resolveDefaultableModelSelection(null, legacy)).toBe(legacy);
  });

  it("resolves new tasks from draft, project, sticky, then provider defaults", () => {
    const draft = { instanceId: ProviderInstanceId.make("codex"), model: "draft" };
    const project = { instanceId: ProviderInstanceId.make("codex"), model: "project" };
    const sticky = { instanceId: ProviderInstanceId.make("codex"), model: "sticky" };
    const providerDefault = {
      selection: { instanceId: ProviderInstanceId.make("codex"), model: "default" },
      isDefault: true,
    } as ModelOption;
    const resolve = (
      draftSelection: ModelSelection | null,
      projectDefaultSelection: ModelSelection | null,
      stickySelection: ModelSelection | null,
    ) =>
      resolveNewTaskModelSelection({
        draftSelection,
        projectDefaultSelection,
        stickySelection,
        modelOptions: [providerDefault],
      });

    expect(resolve(draft, project, sticky)).toBe(draft);
    expect(resolve(null, project, sticky)).toBe(project);
    expect(resolve(null, null, sticky)).toBe(sticky);
    expect(resolve(null, null, null)).toBe(providerDefault.selection);

    const unavailable = { ...providerDefault, isUnavailable: true };
    expect(
      resolveNewTaskModelSelection({
        draftSelection: null,
        projectDefaultSelection: null,
        stickySelection: null,
        modelOptions: [unavailable],
      }),
    ).toBeNull();
  });

  describe("an agent's harness providers", () => {
    const checkedAt = "2026-12-14T00:00:00.000Z";
    const models: ReadonlyArray<Model> = [
      paddockTestModel("claude-opus-5-5", "anthropic"),
      paddockTestModel("claude-sonnet-5-5", "anthropic"),
      paddockTestModel("gpt-5.5", "openai"),
      paddockTestModel("kimi-k2", "moonshot"),
    ];
    const names = models.map((model) => model.name);

    function agentConfig(harness: string, provider: Partial<ServerProvider> = {}): ServerConfig {
      return {
        providers: [
          {
            ...paddockProvider({ harness, models, live: null, checkedAt }),
            ...provider,
          },
        ],
        settings: DEFAULT_SERVER_SETTINGS,
      } as unknown as ServerConfig;
    }

    it.each([
      ["claude-code", "claude-opus-5-5"],
      ["codex", "gpt-5.5"],
      ["codex", "claude-opus-5-5"],
      ["pi", "kimi-k2"],
    ])("lets the composer send on a %s thread's model %s", (harness, model) => {
      const selection = { instanceId: ProviderInstanceId.make(harness), model };

      expect(isModelSelectionUnavailable(agentConfig(harness), selection)).toBe(false);
      expect(resolveSelectableModelSelection(agentConfig(harness), selection)).toBe(selection);
    });

    it("lets a thread on its harness's default send, and leaves that default to a new task", () => {
      const instanceId = ProviderInstanceId.make("claude-code");
      const selection = { instanceId, model: "claude-code" };

      expect(isModelSelectionUnavailable(agentConfig("claude-code"), selection)).toBe(false);
      expect(resolveSelectableModelSelection(agentConfig("claude-code"), selection)).toBeNull();
    });

    it("lists the whole catalog in the settings sheet and lets another be picked", () => {
      const selection = {
        instanceId: ProviderInstanceId.make("claude-code"),
        model: "claude-opus-5-5",
      };
      const groups = groupByProvider(
        buildModelOptions(agentConfig("claude-code"), selection, selection.instanceId),
      );

      expect(groups.map((group) => group.providerLabel)).toEqual(["Claude Code"]);
      expect(
        groups[0]?.models.map((option) => [option.selection.model, option.isUnavailable]),
      ).toEqual(names.map((name) => [name, undefined]));
      expect(canCommitPendingModel(groups[0]!.models[1]!, groups)).toBe(true);
    });

    it("starts a new task on the harness's first model", () => {
      expect(
        resolveNewTaskModelSelection({
          draftSelection: null,
          projectDefaultSelection: null,
          stickySelection: null,
          modelOptions: buildModelOptions(agentConfig("claude-code"), null, undefined),
        }),
      ).toEqual({ instanceId: "claude-code", model: "claude-opus-5-5" });
    });

    function catalogConfig(
      harness: string,
      catalog: ReadonlyArray<Model> = models,
      sessionModel: string | null = null,
    ): ServerConfig {
      return {
        providers: agentSessionProviders(
          {
            harnesses: ["claude-code", "codex", "pi"].map((name) => ({
              harness: name,
              probe: null,
            })),
            models: catalog,
            defaultModel: "claude-opus-5-5",
            failingProviders: [],
          },
          { harness, live: null, sessionModel },
        ),
        settings: DEFAULT_SERVER_SETTINGS,
      } as unknown as ServerConfig;
    }

    it("offers only writable vendor choices in a custom model's settings sheet", () => {
      const model = paddockTestModel("custom/limited", "custom", "project");
      const config = catalogConfig("codex", [{ ...model, efforts: ["minimal", "low", "high"] }]);
      const instanceId = ProviderInstanceId.make("codex");
      const [option] = buildModelOptions(config, null, instanceId);
      const descriptors = resolveProviderOptionDescriptors({
        capabilities: option?.capabilities,
        selections: option?.selection.options,
      });
      expect(applyProviderOptionSelection(descriptors, { id: "effort", value: "max" })).toBeNull();
      expect(applyProviderOptionSelection(descriptors, { id: "effort", value: "high" })).toEqual([
        { id: "effort", value: "high" },
      ]);
    });

    it("offers a model only under the harnesses that run it, and keeps a session's own", () => {
      const catalog = [
        { ...models[0]!, harnesses: ["claude-code", "pi"] },
        { ...models[2]!, harnesses: ["codex", "pi"] },
      ];
      const listed = (config: ServerConfig) =>
        groupByProvider(buildModelOptions(config, null, undefined)).map((group) => [
          group.providerKey,
          group.models.map((option) => option.selection.model),
        ]);
      expect(listed(catalogConfig("claude-code", catalog))).toEqual([
        ["claude-code", ["claude-opus-5-5"]],
        ["codex", ["gpt-5.5"]],
        ["pi", ["claude-opus-5-5", "gpt-5.5"]],
      ]);

      const started = catalogConfig("codex", catalog, "claude-opus-5-5");
      const selection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "claude-opus-5-5",
      };
      expect(isModelSelectionUnavailable(started, selection)).toBe(false);
      expect(resolveSelectableModelSelection(started, selection)).toBe(selection);
      expect(
        resolveSelectableModelSelection(catalogConfig("claude-code", catalog), selection),
      ).toBeNull();
      expect(listed(started)[1]).toEqual(["codex", ["claude-opus-5-5", "gpt-5.5"]]);
    });

    it("offers a new task every harness, each with the models it runs", () => {
      const config = catalogConfig("claude-code");
      const groups = withUnavailableProviders(
        groupByProvider(buildModelOptions(config, null, undefined)),
        config,
      );

      expect(
        groups.map((group) => [
          group.providerLabel,
          group.models.map((option) => option.selection.model),
          group.unavailableReason,
        ]),
      ).toEqual([
        ["Claude Code", names, undefined],
        ["Codex", names, undefined],
        ["Pi", names, undefined],
      ]);
      expect(
        resolveNewTaskModelSelection({
          draftSelection: null,
          projectDefaultSelection: null,
          stickySelection: null,
          modelOptions: buildModelOptions(config, null, undefined),
        }),
      ).toEqual({ instanceId: "claude-code", model: "claude-opus-5-5" });
    });

    it("offers a new task only the agent config's model, the rest with why, while the catalog is empty", () => {
      const config = catalogConfig("claude-code", []);
      const groups = withUnavailableProviders(
        groupByProvider(buildModelOptions(config, null, undefined)),
        config,
      );
      expect(
        groups.map((group) => [
          group.providerLabel,
          group.models.map((option) => option.selection.model),
          group.unavailableReason,
        ]),
      ).toEqual([
        ["Claude Code", ["claude-opus-5-5"], undefined],
        ["Codex", [], "Paddock offers no models for this harness."],
        ["Pi", [], "Paddock offers no models for this harness."],
      ]);
      expect(groups[2]?.providerIconDriver).toBe("pi");
    });

    it("keeps a started thread's sheet on its own harness", () => {
      const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
      expect(
        groupByProvider(
          buildModelOptions(catalogConfig("codex"), selection, selection.instanceId),
        ).map((group) => group.providerKey),
      ).toEqual(["codex"]);
    });

    it("blocks a harness whose provider is disabled", () => {
      const selection = {
        instanceId: ProviderInstanceId.make("claude-code"),
        model: "claude-opus-5-5",
      };
      const config = agentConfig("claude-code", { enabled: false });

      expect(isModelSelectionUnavailable(config, selection)).toBe(true);
      expect(resolveSelectableModelSelection(config, selection)).toBeNull();
      expect(buildModelOptions(config, selection, selection.instanceId)).toMatchObject([
        { selection, isUnavailable: true },
      ]);
    });
  });
});

describe("synchronized mobile model visibility", () => {
  const provider = ProviderInstanceId.make("codex_work");
  const other = ProviderInstanceId.make("codex_personal");
  const models = [
    { slug: "hidden", name: "Hidden", isCustom: false, capabilities: null },
    { slug: "first", name: "First", isCustom: false, capabilities: null },
    { slug: "second", name: "Second", isCustom: false, capabilities: null },
    { slug: "custom", name: "Custom", isCustom: true, capabilities: null },
  ];
  const config = {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [provider]: { driver: ProviderDriverKind.make("codex"), enabled: true },
        [other]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      providerModelPreferences: {
        [provider]: {
          hiddenModels: ["hidden", "custom", "missing"],
          modelOrder: ["second", "first"],
        },
      },
    },
    providers: [provider, other].map((instanceId) => ({
      instanceId,
      continuation: { groupKey: instanceId },
      driver: "codex",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      models,
    })),
  } as unknown as ServerConfig;

  it("applies server visibility and ordering independently to each provider instance", () => {
    const options = buildModelOptions(config, null, undefined);
    expect(
      options
        .filter((option) => option.providerKey === provider)
        .map((option) => option.selection.model),
    ).toEqual(["second", "first", "custom"]);
    expect(
      options
        .filter((option) => option.providerKey === other)
        .map((option) => option.selection.model),
    ).toEqual(["hidden", "first", "second", "custom"]);
  });

  it("exposes hidden built-ins for management without offering custom visibility controls", () => {
    const options = buildModelOptions(
      config,
      { instanceId: provider, model: "hidden" },
      provider,
      true,
    );
    expect(options.map((option) => option.selection.model)).toEqual([
      "second",
      "first",
      "hidden",
      "custom",
    ]);
    expect(options.find((option) => option.selection.model === "hidden")).toMatchObject({
      isHidden: true,
      canHide: true,
    });
    expect(options.find((option) => option.selection.model === "custom")).toMatchObject({
      isHidden: false,
      canHide: false,
    });
  });

  it.each(["hidden", "missing"])("does not resurrect the hidden fallback %s", (model) => {
    expect(
      buildModelOptions(config, { instanceId: provider, model }, provider).map(
        (option) => option.selection.model,
      ),
    ).toEqual(["second", "first", "custom"]);
  });

  // regression: #16816 sync model favorites and visibility across clients
  it("keeps custom models visible and restores built-in models when the server clears hidden models", () => {
    expect(
      buildModelOptions(config, { instanceId: provider, model: "custom" }, provider).map(
        (option) => option.selection.model,
      ),
    ).toContain("custom");
    const cleared = { ...config, settings: { ...config.settings, providerModelPreferences: {} } };
    expect(
      buildModelOptions(cleared, null, provider).map((option) => option.selection.model),
    ).toEqual(["hidden", "first", "second", "custom"]);
  });

  it("offers the fallback on an instance named constructor without model preferences", () => {
    const instanceId = ProviderInstanceId.make("constructor");
    const named = {
      ...config,
      settings: {
        ...config.settings,
        providerInstances: {
          [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
        },
      },
      providers: [{ ...config.providers[0], instanceId }],
    } as unknown as ServerConfig;
    expect(
      buildModelOptions(named, { instanceId, model: "fallback" }, instanceId).map(
        (option) => option.selection.model,
      ),
    ).toContain("fallback");
  });

  describe("managed provider policy", () => {
    const config = {
      providers: [
        {
          instanceId: "codex",
          driver: "codex",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [{ slug: "gpt-5.6-sol", name: "GPT", isCustom: false, capabilities: null }],
        },
        {
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [
            { slug: "claude-sonnet-5", name: "Sonnet", isCustom: false, capabilities: null },
          ],
        },
      ],
      managedPolicy: {
        organization: "Example Corp",
        lockedSettings: [],
        limits: { providers: { allowedDrivers: [ProviderDriverKind.make("codex")] } },
      },
    } as unknown as ServerConfig;
    const disallowed = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-5",
    };

    it("leaves drivers the policy does not allow out of the picker", () => {
      expect(
        buildModelOptions(config, null, undefined).map((option) => option.providerKey),
      ).toEqual(["codex"]);
    });

    it("marks a thread's selection on a disallowed driver unavailable with the policy reason", () => {
      expect(
        buildModelOptions(config, disallowed, undefined).find(
          (option) => option.providerKey === "claudeAgent",
        )?.isUnavailable,
      ).toBe(true);
      expect(isModelSelectionUnavailable(config, disallowed)).toBe(true);
      expect(describeUnavailableModelSelection(config, disallowed)).toEqual({
        title: "Provider not allowed",
        detail: "Example Corp's policy does not allow the Claude provider. Choose another model.",
      });
    });
  });
});
