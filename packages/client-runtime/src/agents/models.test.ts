import {
  type AgentHarness,
  type ConfigLayers,
  type LiveFacts,
  type Model,
  PaddockClient,
  PaddockError,
} from "@paddockai/client";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { paddockDraftModelSelection } from "../paddockSessionConfig.ts";
import { runAtomCommand } from "../state/runtime.ts";
import { paddockTestModel } from "../testing/paddockModel.ts";
import {
  agentCatalogProviders,
  agentSessionProviders,
  createAgentModelCatalog,
  EMPTY_AGENT_MODEL_CATALOG,
  type ModelProviderHealth,
} from "./models.ts";

const AGENT = EnvironmentId.make("agt_models");
const AGENT_TWO = EnvironmentId.make("agt_models_two");

const harness = (name: string, commands: AgentHarness["commands"] = null): AgentHarness => ({
  harness: name,
  commands,
  subagents: null,
  checkedAt: "2026-12-15T00:00:00.000Z",
});

const CLAUDE_MODELS: ReadonlyArray<Model> = [
  paddockTestModel("claude-opus-5-5", "anthropic"),
  paddockTestModel("acme/claude-sonnet-5-5", "acme", "project"),
];
const CODEX_MODELS: ReadonlyArray<Model> = [paddockTestModel("gpt-5.5", "openai")];
const CATALOG: ReadonlyArray<Model> = [...CLAUDE_MODELS, ...CODEX_MODELS];
const CATALOG_NAMES = CATALOG.map((model) => model.name);

function fixture(options?: {
  readonly client?: (client: PaddockClient) => Promise<PaddockClient>;
  readonly harnesses?: () => Promise<{ readonly harnesses: ReadonlyArray<AgentHarness> }>;
  readonly providers?: ReadonlyArray<ModelProviderHealth>;
  readonly defaultModel?: string | null;
}) {
  const harnesses = vi.fn(
    options?.harnesses ??
      (async () => ({
        harnesses: [
          harness("claude-code", [
            { name: "review", description: null, argumentHint: null, scope: "project" },
          ]),
          harness("codex"),
        ],
      })),
  );
  const models = vi.fn((..._params: ReadonlyArray<unknown>) => ({
    all: async (): Promise<ReadonlyArray<Model>> => CATALOG,
  }));
  const agentIds: Array<string> = [];
  const client = {
    agent: (id: string) => {
      agentIds.push(id);
      return { harnesses, models };
    },
  } as unknown as PaddockClient;
  const fetchAgentConfig = vi.fn(
    async () =>
      ({
        merged: { model: options?.defaultModel ?? "claude-opus-5-5" },
      }) as unknown as ConfigLayers,
  );
  const fetchModelProviders = vi.fn(async () => options?.providers ?? []);
  const access = Atom.make<"owner" | "member" | null>("owner");
  const scope = Atom.make((get) => {
    const role = get(access);
    return role === null
      ? null
      : {
          userId: "one",
          environmentId: AGENT,
          sessions: new Set<string>(),
          role,
          signal: new AbortController().signal,
        };
  });
  const catalog = createAgentModelCatalog({
    agentScopeAtom: () => scope,
    userIdAtom: Atom.make("one"),
    client: () => options?.client?.(client) ?? Promise.resolve(client),
    fetchAgentConfig,
    fetchModelProviders,
    toConfigError: (cause: unknown) => cause,
    label: "test",
  });
  return { catalog, harnesses, models, agentIds, fetchAgentConfig, fetchModelProviders, access };
}

async function settled<A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
): Promise<AsyncResult.AsyncResult<A, E>> {
  registry.mount(atom);
  await vi.waitFor(() => expect(AsyncResult.isInitial(registry.get(atom))).toBe(false));
  return registry.get(atom);
}

describe("agent model catalog", () => {
  it("uses the member server's harnesses and models, never the member's project health or server settings", async () => {
    const { catalog, access, harnesses, fetchAgentConfig, fetchModelProviders } = fixture({
      providers: [{ name: "acme", status: "failing", lastError: "my project" }],
    });
    const registry = AtomRegistry.make();
    registry.set(access, "member");
    const session = catalog.agentSessionCatalogAtom(AGENT, "claude-code");
    const draft = catalog.agentModelCatalogAtom(AGENT);
    for (const atom of [session, draft]) {
      const result = AsyncResult.getOrThrow(await settled(registry, atom));
      expect(result.models).toEqual(CATALOG);
      expect(result).toMatchObject({ defaultModel: null, failingProviders: [] });
    }
    const refreshed = await runAtomCommand(registry, catalog.refreshAgentModels, {
      environmentId: AGENT,
    });
    expect(refreshed._tag).toBe("Success");
    expect(harnesses).toHaveBeenCalledTimes(2);
    expect(fetchAgentConfig).not.toHaveBeenCalled();
    expect(fetchModelProviders).not.toHaveBeenCalled();
    registry.set(access, null);
    expect(registry.get(catalog.agentProvidersAtom(AGENT))).toEqual([]);
    expect(AsyncResult.isInitial(registry.get(session))).toBe(true);
    registry.dispose();
  });

  it("keeps the SDK's vendor limits through paging for drafts and open sessions", async () => {
    const known = {
      ...paddockTestModel("custom/reasoner", "custom", "project"),
      efforts: ["minimal", "low", "high"],
      defaultEffort: "high",
    };
    const sdk = new PaddockClient({
      baseUrl: "https://paddock.invalid",
      token: async () => ({
        token: "test",
        id: "tok_test",
        projectId: "prj_test",
        agents: [AGENT],
        grants: [],
        author: { kind: "user", id: "user", name: null },
        session: null,
        expiresAt: "2099-01-01T00:00:00.000Z",
      }),
      fetch: async (url) => {
        const { pathname, search } = new URL(String(url));
        if (pathname.endsWith("/harnesses")) {
          return Response.json({ harnesses: [harness("claude-code"), harness("pi")] });
        }
        return Response.json(
          search === "?cursor=next"
            ? { data: [known], nextCursor: null }
            : { data: CODEX_MODELS, nextCursor: "next" },
        );
      },
    });
    const { catalog } = fixture({ client: async () => sdk });
    const registry = AtomRegistry.make();
    const draft = AsyncResult.getOrThrow(
      await settled(registry, catalog.agentModelCatalogAtom(AGENT)),
    );
    const session = AsyncResult.getOrThrow(
      await settled(registry, catalog.agentSessionCatalogAtom(AGENT, "pi")),
    );
    const providers = [
      ...agentCatalogProviders(draft),
      ...agentSessionProviders(session, { harness: "pi", sessionModel: known.name, live: null }),
    ];
    expect(providers).toHaveLength(4);
    for (const provider of providers) {
      const row = provider.models.find((model) => model.slug === known.name);
      const descriptor = row?.capabilities?.optionDescriptors?.[0];
      expect(descriptor?.type === "select" && descriptor.options.map(({ id }) => id)).toEqual([
        "low",
        "high",
      ]);
      expect(descriptor?.currentValue).toBeUndefined();
    }
    registry.dispose();
  });

  it("lists each harness of the agent with the models it runs, read once", async () => {
    const { catalog, models, agentIds } = fixture();
    const registry = AtomRegistry.make();
    const result = await settled(registry, catalog.agentModelCatalogAtom(AGENT));
    expect(AsyncResult.isSuccess(result)).toBe(true);
    const providers = registry.get(catalog.agentProvidersAtom(AGENT));
    expect(providers.map((provider) => [provider.instanceId, provider.enabled])).toEqual([
      ["claude-code", true],
      ["codex", true],
    ]);
    expect(providers[0]?.models.map((model) => model.slug)).toEqual(CATALOG_NAMES);
    expect(providers[0]?.models.find((model) => model.isDefault)?.slug).toBe("claude-opus-5-5");
    expect(providers[0]?.slashCommands).toEqual([{ name: "review" }]);
    expect(providers[1]?.models.map((model) => model.slug)).toEqual(CATALOG_NAMES);
    expect(models.mock.calls).toEqual([[]]);
    expect(new Set(agentIds)).toEqual(new Set([AGENT]));
    registry.dispose();
  });

  it("fails when the agent's harnesses cannot be read", async () => {
    const { catalog } = fixture({
      harnesses: async () => {
        throw new Error("offline");
      },
    });
    const registry = AtomRegistry.make();
    const result = await settled(registry, catalog.agentModelCatalogAtom(AGENT));
    expect(AsyncResult.isFailure(result)).toBe(true);
    expect(registry.get(catalog.agentProvidersAtom(AGENT))).toEqual([]);
    registry.dispose();
  });

  it("is still loading, not failed, while the signed-in client does not exist yet", async () => {
    const signedIn = Promise.withResolvers<void>();
    const { catalog, harnesses } = fixture({
      client: (client) => signedIn.promise.then(() => client),
    });
    const registry = AtomRegistry.make();
    registry.mount(catalog.agentModelCatalogAtom(AGENT));
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
    expect(AsyncResult.isInitial(registry.get(catalog.agentModelCatalogAtom(AGENT)))).toBe(true);
    expect(harnesses).not.toHaveBeenCalled();

    signedIn.resolve();
    await vi.waitFor(() =>
      expect(AsyncResult.isSuccess(registry.get(catalog.agentModelCatalogAtom(AGENT)))).toBe(true),
    );
    expect(harnesses).toHaveBeenCalledOnce();
    registry.dispose();
  });

  it("stops reading again after an error Paddock does not retry, and waits longer after each failure", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const refused = fixture({
        harnesses: async () => {
          throw new PaddockError({
            status: 404,
            code: "not_found",
            message: "not found",
            retryable: false,
          });
        },
      });
      const registry = AtomRegistry.make();
      await settled(registry, refused.catalog.agentModelCatalogAtom(AGENT));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(refused.harnesses).toHaveBeenCalledTimes(1);

      const offline = fixture({
        harnesses: async () => {
          throw new Error("offline");
        },
      });
      await settled(registry, offline.catalog.agentModelCatalogAtom(AGENT_TWO));
      await vi.advanceTimersByTimeAsync(7_500);
      await vi.waitFor(() => expect(offline.harnesses).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(7_000);
      expect(offline.harnesses).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(8_000);
      await vi.waitFor(() => expect(offline.harnesses).toHaveBeenCalledTimes(3));
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits at least as long as a retryable Paddock error asks", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { catalog, harnesses } = fixture({
        harnesses: async () => {
          throw new PaddockError({
            status: 429,
            code: "rate_limited",
            message: "slow down",
            retryable: true,
            retryAfterMs: 20_000,
          });
        },
      });
      const registry = AtomRegistry.make();
      await settled(registry, catalog.agentModelCatalogAtom(AGENT));
      await vi.advanceTimersByTimeAsync(19_000);
      expect(harnesses).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(11_000);
      await vi.waitFor(() => expect(harnesses).toHaveBeenCalledTimes(2));
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts the pauses over after a refresh", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { catalog, harnesses } = fixture({
        harnesses: async () => {
          throw new Error("offline");
        },
      });
      const registry = AtomRegistry.make();
      await settled(registry, catalog.agentModelCatalogAtom(AGENT));
      await vi.advanceTimersByTimeAsync(7_500);
      await vi.waitFor(() => expect(harnesses).toHaveBeenCalledTimes(2));
      catalog.reloadAgentModels(registry, AGENT);
      await vi.waitFor(() => expect(harnesses).toHaveBeenCalledTimes(3));
      await vi.advanceTimersByTimeAsync(7_500);
      await vi.waitFor(() => expect(harnesses).toHaveBeenCalledTimes(4));
      await vi.advanceTimersByTimeAsync(7_400);
      expect(harnesses).toHaveBeenCalledTimes(4);
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops on an error Paddock marks not retryable, such as a sleeping sandbox", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { catalog, harnesses } = fixture({
        harnesses: async () => {
          throw new PaddockError({
            status: 503,
            code: "unavailable",
            reason: "sleeping",
            message: "asleep",
            retryable: false,
          });
        },
      });
      const registry = AtomRegistry.make();
      await settled(registry, catalog.agentModelCatalogAtom(AGENT));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(harnesses).toHaveBeenCalledTimes(1);
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads again after a 4xx Paddock marks retryable", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let attempts = 0;
      const { catalog, harnesses } = fixture({
        harnesses: async () => {
          attempts += 1;
          if (attempts === 1) {
            throw new PaddockError({
              status: 409,
              code: "conflict",
              reason: "request_in_progress",
              message: "busy",
              retryable: true,
            });
          }
          return { harnesses: [harness("claude-code")] };
        },
      });
      const registry = AtomRegistry.make();
      await settled(registry, catalog.agentModelCatalogAtom(AGENT));
      await vi.advanceTimersByTimeAsync(7_500);
      await vi.waitFor(() => expect(harnesses).toHaveBeenCalledTimes(2));
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits until the Padcode API's retry time", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { catalog, fetchAgentConfig } = fixture();
      fetchAgentConfig.mockImplementation(async () => {
        throw Object.assign(new Error("unavailable"), {
          status: 503,
          // @effect-diagnostics-next-line globalDate:off - The fake clock's now, as the API would stamp it.
          retryAt: new Date(Date.now() + 20_000).toISOString(),
        });
      });
      const registry = AtomRegistry.make();
      await settled(registry, catalog.agentConfigAtom(AGENT));
      await vi.advanceTimersByTimeAsync(19_000);
      expect(fetchAgentConfig).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(11_000);
      await vi.waitFor(() => expect(fetchAgentConfig).toHaveBeenCalledTimes(2));
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never waits more than five minutes between reads, however long the outage", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { catalog, harnesses } = fixture({
        harnesses: async () => {
          throw new Error("offline");
        },
      });
      const registry = AtomRegistry.make();
      await settled(registry, catalog.agentModelCatalogAtom(AGENT));
      await vi.advanceTimersByTimeAsync(500_000);
      await vi.waitFor(() => expect(harnesses).toHaveBeenCalledTimes(7));
      for (const reads of [8, 9, 10]) {
        await vi.advanceTimersByTimeAsync(300_000);
        await vi.waitFor(() => expect(harnesses).toHaveBeenCalledTimes(reads));
      }
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits as long as the Padcode API asks", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { catalog, fetchAgentConfig } = fixture();
      fetchAgentConfig.mockImplementation(async () => {
        throw Object.assign(new Error("unavailable"), { status: 503, retryAfterMs: 20_000 });
      });
      const registry = AtomRegistry.make();
      await settled(registry, catalog.agentConfigAtom(AGENT));
      await vi.advanceTimersByTimeAsync(19_000);
      expect(fetchAgentConfig).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(11_000);
      await vi.waitFor(() => expect(fetchAgentConfig).toHaveBeenCalledTimes(2));
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not read the agent config again after the Padcode API refuses it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { catalog, fetchAgentConfig } = fixture();
      fetchAgentConfig.mockImplementation(async () => {
        throw Object.assign(new Error("forbidden"), { status: 403 });
      });
      const registry = AtomRegistry.make();
      await settled(registry, catalog.agentConfigAtom(AGENT));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchAgentConfig).toHaveBeenCalledTimes(1);
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the catalog while the harnesses and the models are read again", async () => {
    let listed: ReadonlyArray<AgentHarness> = [harness("claude-code")];
    let release!: () => void;
    const { catalog, models } = fixture({
      harnesses: async () => ({ harnesses: listed }),
    });
    const registry = AtomRegistry.make();
    await settled(registry, catalog.agentModelCatalogAtom(AGENT));
    listed = [harness("claude-code"), harness("codex")];
    models.mockImplementation(() => ({
      all: () =>
        new Promise<ReadonlyArray<Model>>((resolve) => {
          release = () => resolve(CATALOG);
        }),
    }));
    catalog.reloadAgentModels(registry, AGENT);
    await vi.waitFor(() => expect(models).toHaveBeenCalledTimes(2));
    expect(AsyncResult.isSuccess(registry.get(catalog.agentModelCatalogAtom(AGENT)))).toBe(true);
    release();
    await vi.waitFor(() =>
      expect(
        registry
          .get(catalog.agentProvidersAtom(AGENT))
          .map((p) => [p.instanceId, p.models.map((model) => model.slug)]),
      ).toEqual([
        ["claude-code", CATALOG_NAMES],
        ["codex", CATALOG_NAMES],
      ]),
    );
    registry.dispose();
  });

  it("settles a session's harness with the agent's models, its harness listed or not", async () => {
    const { catalog, models } = fixture();
    const registry = AtomRegistry.make();
    const atom = catalog.agentSessionCatalogAtom(AGENT, "pi");
    const result = await settled(registry, atom);
    expect(AsyncResult.isSuccess(result)).toBe(true);
    if (AsyncResult.isSuccess(result)) {
      expect(
        result.value.harnesses.map((entry) => [entry.harness, entry.probe?.harness ?? null]),
      ).toEqual([
        ["claude-code", "claude-code"],
        ["codex", "codex"],
        ["pi", null],
      ]);
      expect(result.value.models).toEqual(CATALOG);
      const providers = agentSessionProviders(result.value, {
        harness: "pi",
        live: null,
        sessionModel: "gpt-5.5",
      });
      expect(providers[2]?.models.find((model) => model.isDefault)?.slug).toBe("gpt-5.5");
      expect(providers[0]?.models.find((model) => model.isDefault)?.slug).toBe("claude-opus-5-5");
    }
    expect(models).toHaveBeenCalledOnce();
    registry.dispose();
  });

  it("settles a session on another harness without waiting for the agent config", async () => {
    const { catalog, fetchAgentConfig } = fixture();
    fetchAgentConfig.mockImplementation(() => new Promise<ConfigLayers>(() => {}));
    const registry = AtomRegistry.make();
    const result = await settled(registry, catalog.agentSessionCatalogAtom(AGENT, "codex"));
    expect(AsyncResult.isSuccess(result)).toBe(true);
    if (AsyncResult.isSuccess(result)) {
      expect(result.value.harnesses.map((entry) => entry.harness)).toEqual([
        "claude-code",
        "codex",
      ]);
      expect(result.value.defaultModel).toBeNull();
    }
    registry.dispose();
  });

  it("refresh reads the harnesses, their models and the agent config again", async () => {
    const { catalog, harnesses, models, fetchAgentConfig } = fixture();
    const registry = AtomRegistry.make();
    await settled(registry, catalog.agentModelCatalogAtom(AGENT));
    const result = await runAtomCommand(registry, catalog.refreshAgentModels, {
      environmentId: AGENT,
    });
    expect(AsyncResult.isSuccess(result)).toBe(true);
    expect(harnesses).toHaveBeenCalledTimes(2);
    expect(models).toHaveBeenCalledTimes(2);
    expect(fetchAgentConfig).toHaveBeenCalledTimes(2);
    if (AsyncResult.isSuccess(result)) {
      expect(result.value.providers.map((provider) => provider.instanceId)).toEqual([
        "claude-code",
        "codex",
      ]);
    }
    registry.dispose();
  });

  it("warns on the harness whose running model's provider key failed", async () => {
    const { catalog } = fixture({
      defaultModel: "acme/claude-sonnet-5-5",
      providers: [{ name: "acme", status: "failing", lastError: "401 invalid key" }],
    });
    const registry = AtomRegistry.make();
    registry.mount(catalog.agentProvidersAtom(AGENT));
    await vi.waitFor(() =>
      expect(registry.get(catalog.agentProvidersAtom(AGENT))[0]?.status).toBe("warning"),
    );
    expect(registry.get(catalog.agentProvidersAtom(AGENT))[0]?.message).toContain(
      "401 invalid key",
    );
    registry.dispose();
  });
});

describe("agentSessionProviders", () => {
  const runBy = (harnesses: string[], models: ReadonlyArray<Model>) =>
    models.map((model) => ({ ...model, harnesses }));
  const catalog = {
    harnesses: ["claude-code", "codex", "pi"].map((name) => ({
      harness: name,
      probe: harness(name),
    })),
    models: [...runBy(["claude-code"], CLAUDE_MODELS), ...runBy(["codex"], CODEX_MODELS)],
    defaultModel: "claude-opus-5-5",
    failingProviders: [],
  };

  it("offers a draft every harness, the agent config's model the template harness's default", () => {
    const providers = agentSessionProviders(catalog, {
      harness: "claude-code",
      live: null,
      sessionModel: null,
    });
    expect(providers.map((provider) => [provider.instanceId, provider.enabled])).toEqual([
      ["claude-code", true],
      ["codex", true],
      ["pi", true],
    ]);
    expect(providers[0]?.models.find((model) => model.isDefault)?.slug).toBe("claude-opus-5-5");
    expect(providers[1]?.models.map((model) => [model.slug, model.isDefault])).toEqual([
      ["gpt-5.5", undefined],
    ]);
  });

  it("keeps showing the model a session runs when its harness no longer can, with its provider's failure", () => {
    const project = "acme/claude-sonnet-5-5";
    const failing = {
      ...catalog,
      failingProviders: [{ name: "acme", error: "401 invalid key" }],
    };
    const live = { model: project, effort: null } as LiveFacts;
    for (const session of [
      { harness: "codex", live: null, sessionModel: project },
      { harness: "codex", live, sessionModel: null },
      { harness: "codex", live, sessionModel: "gpt-5.5" },
    ]) {
      const codex = agentSessionProviders(failing, session)[1];
      expect(codex?.models.map((model) => [model.slug, model.subProvider])).toEqual([
        [project, "acme"],
        ["gpt-5.5", undefined],
      ]);
      expect(codex?.models.find((model) => model.isDefault)?.slug).toBe(project);
      expect([codex?.status, codex?.message]).toEqual([
        "warning",
        expect.stringContaining("401 invalid key"),
      ]);
    }
    const idle = { harness: "claude-code", live: null, sessionModel: null };
    expect(agentSessionProviders(failing, idle)[1]?.models.map((model) => model.slug)).toEqual([
      "gpt-5.5",
    ]);
  });

  it("puts each harness in its own continuation group", () => {
    expect(
      agentSessionProviders(catalog, { harness: "codex", live: null, sessionModel: null }).map(
        (provider) => provider.continuation?.groupKey,
      ),
    ).toEqual(["claude-code", "codex", "pi"]);
  });

  it("shows a harness with no models as unavailable, with why", () => {
    const draft = { harness: "claude-code", live: null, sessionModel: null };
    const states = (models: ReadonlyArray<Model> | null) =>
      agentSessionProviders({ ...catalog, models }, draft).map((provider) => [
        provider.status,
        provider.message,
      ]);
    expect(states(catalog.models)).toEqual([
      ["ready", undefined],
      ["ready", undefined],
      ["error", "Paddock offers no models for this harness."],
    ]);
    expect(states(null).slice(1)).toEqual([
      ["error", "Could not read this harness's models."],
      ["error", "Could not read this harness's models."],
    ]);
  });

  it("keeps a draft's pick only on a harness that runs it, or while the models are unread", () => {
    const draft = { harness: "claude-code", live: null, sessionModel: null };
    const keeps = (models: ReadonlyArray<Model> | null, harnessName: string, model: string) =>
      paddockDraftModelSelection(agentSessionProviders({ ...catalog, models }, draft), {
        instanceId: ProviderInstanceId.make(harnessName),
        model,
      }) !== null;
    expect(keeps(catalog.models, "codex", "gpt-5.5")).toBe(true);
    expect(keeps(catalog.models, "claude-code", "gpt-5.5")).toBe(false);
    expect(keeps(catalog.models, "opencode", "gpt-5.5")).toBe(false);
    expect(keeps(null, "claude-code", "gpt-5.5")).toBe(true);
  });

  it("puts what a session runs on its own harness only", () => {
    const providers = agentSessionProviders(catalog, {
      harness: "codex",
      live: null,
      sessionModel: "gpt-5.5",
    });
    expect(providers[1]?.models.find((model) => model.isDefault)?.slug).toBe("gpt-5.5");
    expect(providers[0]?.models.find((model) => model.isDefault)?.slug).toBe("claude-opus-5-5");
  });

  it("lists a session's harness the agent's list lacks", () => {
    expect(
      agentSessionProviders(EMPTY_AGENT_MODEL_CATALOG, {
        harness: "codex",
        live: null,
        sessionModel: "gpt-5.5",
      }).map((provider) => [provider.instanceId, provider.status]),
    ).toEqual([["codex", "ready"]]);
  });

  it("has no models before the catalog is read", () => {
    const [provider] = agentSessionProviders(EMPTY_AGENT_MODEL_CATALOG, {
      harness: "claude-code",
      live: null,
      sessionModel: null,
    });
    expect(provider?.models).toEqual([]);
    expect(provider?.status).toBe("ready");
    expect(agentCatalogProviders(EMPTY_AGENT_MODEL_CATALOG)).toEqual([]);
  });
});
