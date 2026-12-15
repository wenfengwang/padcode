import {
  type AgentHarness,
  type ConfigLayers,
  type Model,
  type PaddockClient,
  PaddockError,
} from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { runAtomCommand } from "../state/runtime.ts";
import {
  agentCatalogProviders,
  agentSessionProvider,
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
  { name: "claude-opus-5-5", harness: "claude-code", provider: "anthropic", scope: "deployment" },
  { name: "acme/claude-sonnet-5-5", harness: "claude-code", provider: "acme", scope: "project" },
];
const CODEX_MODELS: ReadonlyArray<Model> = [
  { name: "gpt-5.5", harness: "codex", provider: "openai", scope: "deployment" },
];

function fixture(options?: {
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
  const models = vi.fn((params: { readonly harness: string }) => ({
    all: async () => (params.harness === "codex" ? CODEX_MODELS : CLAUDE_MODELS),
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
  const catalog = createAgentModelCatalog({
    client: () => client,
    fetchAgentConfig,
    fetchModelProviders: async () => options?.providers ?? [],
    toConfigError: (cause: unknown) => cause,
    label: "test",
  });
  return { catalog, harnesses, models, agentIds, fetchAgentConfig };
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
  it("lists each harness of the agent with the models it runs", async () => {
    const { catalog, models, agentIds } = fixture();
    const registry = AtomRegistry.make();
    const result = await settled(registry, catalog.agentModelCatalogAtom(AGENT));
    expect(AsyncResult.isSuccess(result)).toBe(true);
    const providers = registry.get(catalog.agentProvidersAtom(AGENT));
    expect(providers.map((provider) => [provider.instanceId, provider.enabled])).toEqual([
      ["claude-code", true],
      ["codex", false],
    ]);
    expect(providers[0]?.models.map((model) => model.slug)).toEqual([
      "claude-opus-5-5",
      "acme/claude-sonnet-5-5",
    ]);
    expect(providers[0]?.models.find((model) => model.isDefault)?.slug).toBe("claude-opus-5-5");
    expect(providers[0]?.slashCommands).toEqual([{ name: "review" }]);
    expect(providers[1]?.models.map((model) => model.slug)).toEqual(["gpt-5.5"]);
    expect(models.mock.calls.map(([params]) => params.harness).toSorted()).toEqual([
      "claude-code",
      "codex",
    ]);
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

  it("reads the harnesses again after a failed read, such as one made before sign-in", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let attempts = 0;
      const { catalog } = fixture({
        harnesses: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error("The Paddock client is not ready before sign-in.");
          return { harnesses: [harness("claude-code")] };
        },
      });
      const registry = AtomRegistry.make();
      const first = await settled(registry, catalog.agentModelCatalogAtom(AGENT));
      expect(AsyncResult.isFailure(first)).toBe(true);
      await vi.advanceTimersByTimeAsync(7_500);
      await vi.waitFor(() =>
        expect(registry.get(catalog.agentProvidersAtom(AGENT)).map((p) => p.instanceId)).toEqual([
          "claude-code",
        ]),
      );
      registry.dispose();
    } finally {
      vi.useRealTimers();
    }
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

  it("keeps the catalog while a harness that showed up reads its models", async () => {
    let listed: ReadonlyArray<AgentHarness> = [harness("claude-code")];
    let releaseCodex!: () => void;
    const { catalog, models } = fixture({
      harnesses: async () => ({ harnesses: listed }),
    });
    models.mockImplementation((params: { readonly harness: string }) => ({
      all: () =>
        params.harness === "codex"
          ? new Promise<ReadonlyArray<Model>>((resolve) => {
              releaseCodex = () => resolve(CODEX_MODELS);
            })
          : Promise.resolve(CLAUDE_MODELS),
    }));
    const registry = AtomRegistry.make();
    const first = await settled(registry, catalog.agentModelCatalogAtom(AGENT));
    listed = [harness("claude-code"), harness("codex")];
    catalog.reloadAgentModels(registry, AGENT);
    await vi.waitFor(() =>
      expect(models.mock.calls.some(([params]) => params.harness === "codex")).toBe(true),
    );
    expect(registry.get(catalog.agentModelCatalogAtom(AGENT))).toBe(first);
    releaseCodex();
    await vi.waitFor(() =>
      expect(registry.get(catalog.agentProvidersAtom(AGENT)).map((p) => p.instanceId)).toEqual([
        "claude-code",
        "codex",
      ]),
    );
    registry.dispose();
  });

  it("settles a session's harness without waiting for the agent's other harnesses", async () => {
    const { catalog, models } = fixture();
    models.mockImplementation((params: { readonly harness: string }) => ({
      all: () =>
        params.harness === "codex"
          ? new Promise<ReadonlyArray<Model>>(() => {})
          : Promise.resolve(CLAUDE_MODELS),
    }));
    const registry = AtomRegistry.make();
    const result = await settled(registry, catalog.agentSessionCatalogAtom(AGENT, "claude-code"));
    expect(AsyncResult.isSuccess(result)).toBe(true);
    if (AsyncResult.isSuccess(result)) {
      expect(result.value.harnesses[0]?.probe?.commands?.map((command) => command.name)).toEqual([
        "review",
      ]);
      const provider = agentSessionProvider(result.value, {
        harness: "claude-code",
        live: null,
        sessionModel: null,
      });
      expect(provider.models.find((model) => model.isDefault)?.slug).toBe("claude-opus-5-5");
    }
    expect(AsyncResult.isInitial(registry.get(catalog.agentModelCatalogAtom(AGENT)))).toBe(true);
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
    expect(models).toHaveBeenCalledTimes(4);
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

describe("agentSessionProvider", () => {
  const catalog = {
    harnesses: [
      { harness: "claude-code", probe: harness("claude-code"), models: CLAUDE_MODELS },
      { harness: "codex", probe: harness("codex"), models: CODEX_MODELS },
    ],
    defaultModel: "claude-opus-5-5",
    failingProviders: [],
  };

  it("offers a draft the template harness with the agent config's model as the default", () => {
    const provider = agentSessionProvider(catalog, {
      harness: "claude-code",
      live: null,
      sessionModel: null,
    });
    expect(provider.enabled).toBe(true);
    expect(provider.models.find((model) => model.isDefault)?.slug).toBe("claude-opus-5-5");
  });

  it("offers a session on another harness that harness, on", () => {
    const provider = agentSessionProvider(catalog, {
      harness: "codex",
      live: null,
      sessionModel: "gpt-5.5",
    });
    expect(provider.instanceId).toBe("codex");
    expect(provider.enabled).toBe(true);
    expect(provider.models.find((model) => model.isDefault)?.slug).toBe("gpt-5.5");
  });

  it("has no models before the catalog is read", () => {
    expect(
      agentSessionProvider(EMPTY_AGENT_MODEL_CATALOG, {
        harness: "claude-code",
        live: null,
        sessionModel: null,
      }).models,
    ).toEqual([]);
    expect(agentCatalogProviders(EMPTY_AGENT_MODEL_CATALOG)).toEqual([]);
  });
});
