import type { PaddockClient, UsageRow } from "@paddockai/client";
import {
  EnvironmentId,
  USAGE_CONTRACT_VERSION,
  UsageDay,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { mergeUsage } from "@t3tools/shared/usageMerge";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import type { AgentEntry } from "./agents/directory.ts";
import {
  AGENT_LIST_ONLY,
  createPaddockUsage,
  mergeAnsweredUsage,
  NO_USAGE_PRICES,
  paddockUsagePeriods,
  paddockUsageProvider,
  paddockUsageSummary,
  paddockUsageWithSessions,
  type PaddockUsagePrices,
  type UsageModelRate,
  type UsagePriceSettings,
} from "./paddockUsage.ts";

type ModelRow = UsageRow & { readonly provider: string; readonly model: string };

function modelUsage(overrides: Partial<ModelRow> = {}): ModelRow {
  return {
    start: null,
    agent: null,
    session: null,
    provider: "anthropic",
    scope: "deployment",
    model: "claude-sonnet-4-5",
    mode: null,
    usage: { inputTokens: 100, outputTokens: 40, cacheReadTokens: 900, cacheWriteTokens: 50 },
    requests: 3,
    errors: 0,
    durationMs: 1200,
    seconds: 0,
    vcpuSeconds: 0,
    gibSeconds: 0,
    ...overrides,
  };
}

const dayWindow: UsageSummaryInput = {
  sinceDay: UsageDay.make("2026-03-07"),
  untilDay: UsageDay.make("2026-03-09"),
  timeZone: "America/New_York",
  resolution: "day",
};

describe("paddockUsageWithSessions", () => {
  it("counts the agent's sessions active in the window per provider", () => {
    const summary = paddockUsageSummary({
      agentId: "agt_1",
      window: dayWindow,
      readings: [
        {
          period: paddockUsagePeriods(dayWindow)[0]!,
          models: [modelUsage(), modelUsage({ provider: "openai", model: "gpt-5" })],
        },
      ],
      readAt: "2026-03-10T00:00:00.000Z",
      prices: NO_USAGE_PRICES,
    });
    const session = (harness: string, createdAt: string, lastActivityAt: string) => ({
      harness,
      createdAt,
      deleted: false,
      summary: { lastActivityAt } as never,
    });
    const counted = paddockUsageWithSessions(
      summary,
      [
        session("claude-code", "2026-03-07T12:00:00.000Z", "2026-03-07T13:00:00.000Z"),
        session("claude-code", "2026-03-01T12:00:00.000Z", "2026-03-08T13:00:00.000Z"),
        session("claude-code", "2026-03-01T12:00:00.000Z", "2026-03-02T13:00:00.000Z"),
        session("claude-code", "2026-03-11T12:00:00.000Z", "2026-03-11T13:00:00.000Z"),
        session("codex", "2026-03-09T12:00:00.000Z", "2026-03-09T13:00:00.000Z"),
        {
          ...session("codex", "2026-03-09T12:00:00.000Z", "2026-03-09T13:00:00.000Z"),
          deleted: true,
        },
      ],
      dayWindow,
    );
    expect(
      counted.sources.map((source) => [source.fingerprint.provider, source.distinctSessions]),
    ).toEqual([
      ["claude", 2],
      ["codex", 1],
    ]);
    expect(
      mergeUsage(
        [{ environmentId: EnvironmentId.make("agt_1"), label: "A", summary: counted }],
        USAGE_CONTRACT_VERSION,
      ).sessions,
    ).toBe(3);
  });
});

describe("paddockUsagePeriods", () => {
  it("reads each day between the window's local midnights, across a DST change", () => {
    expect(paddockUsagePeriods(dayWindow)).toEqual([
      { day: "2026-03-07", from: "2026-03-07T05:00:00.000Z", to: "2026-03-08T05:00:00.000Z" },
      { day: "2026-03-08", from: "2026-03-08T05:00:00.000Z", to: "2026-03-09T04:00:00.000Z" },
      { day: "2026-03-09", from: "2026-03-09T04:00:00.000Z", to: "2026-03-10T04:00:00.000Z" },
    ]);
  });

  it("splits days in a half-hour zone on whole hours", () => {
    expect(
      paddockUsagePeriods({
        sinceDay: UsageDay.make("2026-01-01"),
        untilDay: UsageDay.make("2026-01-02"),
        timeZone: "Asia/Kolkata",
        resolution: "day",
      }),
    ).toEqual([
      { day: "2026-01-01", from: "2025-12-31T18:00:00.000Z", to: "2026-01-01T18:00:00.000Z" },
      { day: "2026-01-02", from: "2026-01-01T18:00:00.000Z", to: "2026-01-02T18:00:00.000Z" },
    ]);
  });

  it("reads the whole hour that starts inside each rolling hour", () => {
    const periods = paddockUsagePeriods({
      sinceDay: UsageDay.make("2026-12-12"),
      untilDay: UsageDay.make("2026-12-13"),
      timeZone: "UTC",
      resolution: "hour",
      sinceTime: "2026-12-12T10:23:00.000Z",
      untilTime: "2026-12-13T10:23:00.000Z",
    });
    expect(periods).toHaveLength(24);
    expect(periods[0]).toEqual({
      day: "2026-12-12",
      hourStart: "2026-12-12T10:23:00.000Z",
      from: "2026-12-12T11:00:00.000Z",
      to: "2026-12-12T12:00:00.000Z",
    });
    expect(periods.at(-1)).toEqual({
      day: "2026-12-13",
      hourStart: "2026-12-13T09:23:00.000Z",
      from: "2026-12-13T10:00:00.000Z",
      to: "2026-12-13T11:00:00.000Z",
    });
  });

  it("keeps whole hours when the window starts on the hour", () => {
    const [first] = paddockUsagePeriods({
      sinceDay: UsageDay.make("2026-12-12"),
      untilDay: UsageDay.make("2026-12-13"),
      timeZone: "UTC",
      resolution: "hour",
      sinceTime: "2026-12-12T10:00:00.000Z",
      untilTime: "2026-12-13T10:00:00.000Z",
    });
    expect(first).toMatchObject({
      from: "2026-12-12T10:00:00.000Z",
      to: "2026-12-12T11:00:00.000Z",
    });
  });
});

describe("paddockUsageProvider", () => {
  it("groups by harness family from the provider name, then the model id", () => {
    expect(paddockUsageProvider({ provider: "anthropic", model: "x" })).toBe("claude");
    expect(paddockUsageProvider({ provider: "custom", model: "claude-opus-4" })).toBe("claude");
    expect(paddockUsageProvider({ provider: "openai", model: "x" })).toBe("codex");
    expect(paddockUsageProvider({ provider: "gateway", model: "gpt-5" })).toBe("codex");
    expect(paddockUsageProvider({ provider: "xai", model: "x" })).toBe("grok");
    expect(paddockUsageProvider({ provider: "gateway", model: "kimi-k2" })).toBe("opencode");
  });
});

describe("paddockUsageSummary", () => {
  const [first, second] = paddockUsagePeriods(dayWindow);
  const summary = paddockUsageSummary({
    agentId: "agt_1",
    window: dayWindow,
    readAt: "2026-03-09T12:00:00.000Z",
    readings: [
      {
        period: first!,
        models: [
          modelUsage(),
          modelUsage({ mode: "fast", requests: 1 }),
          modelUsage({ provider: "openai", model: "gpt-5", requests: 2 }),
        ],
      },
      { period: second!, models: [modelUsage({ requests: 0 })] },
    ],
    prices: NO_USAGE_PRICES,
  });

  it("sums modes into one unpriced bucket per day, family and model", () => {
    expect(summary.contractVersion).toBe(USAGE_CONTRACT_VERSION);
    expect(summary.buckets).toEqual([
      {
        day: "2026-03-07",
        provider: "claude",
        model: "claude-sonnet-4-5",
        totals: {
          uncachedInputTokens: 200,
          cachedInputTokens: 1800,
          cacheCreationTokens: 100,
          outputTokens: 80,
          reasoningTokens: 0,
        },
        costUsd: 0,
        cacheSavingsUsd: 0,
        costSource: "unpriced",
        records: 4,
        unpricedRecords: 4,
        unpricedTokens: 2180,
        sessions: 0,
      },
      expect.objectContaining({ provider: "codex", model: "gpt-5", records: 2 }),
    ]);
    expect(summary.sources.map((source) => source.fingerprint.provider)).toEqual([
      "claude",
      "codex",
    ]);
  });

  it("counts every bucket when merged across agents", () => {
    const other = paddockUsageSummary({
      agentId: "agt_2",
      window: dayWindow,
      readAt: "2026-03-09T12:00:00.000Z",
      readings: [{ period: first!, models: [modelUsage()] }],
      prices: NO_USAGE_PRICES,
    });
    const merged = mergeUsage(
      [
        { environmentId: EnvironmentId.make("agt_1"), label: "one", summary },
        { environmentId: EnvironmentId.make("agt_2"), label: "two", summary: other },
      ],
      USAGE_CONTRACT_VERSION,
    );
    expect(merged.records).toBe(9);
    expect(merged.outputTokens).toBe(40 + 40 + 40 + 40);
    expect(merged.daily.find((day) => day.day === "2026-03-07")?.totalTokens).toBe(
      merged.totalTokens,
    );
  });
});

describe("paddockUsageSummary prices", () => {
  const [first] = paddockUsagePeriods(dayWindow);
  const standard = { input: 3e-6, output: 15e-6, cacheRead: 0.3e-6, cacheWrite: 3.75e-6 };
  const sonnet: UsageModelRate = {
    ...standard,
    fast: { input: 18e-6, output: 90e-6, cacheRead: 1.8e-6, cacheWrite: 22.5e-6 },
    tiers: [
      {
        aboveTokens: 200_000,
        rate: { input: 6e-6, output: 22.5e-6, cacheRead: 0.6e-6, cacheWrite: 7.5e-6, fast: null },
      },
    ],
  };
  const priced = (
    models: ReadonlyArray<ModelRow>,
    prices: Partial<PaddockUsagePrices> = {},
    agentId = "agt_1",
  ) =>
    paddockUsageSummary({
      agentId,
      window: dayWindow,
      readAt: "2026-03-09T12:00:00.000Z",
      readings: [{ period: first!, models }],
      prices: {
        ...NO_USAGE_PRICES,
        fetchedAt: "2026-03-09T00:00:00.000Z",
        rates: { "claude-sonnet-4-5": sonnet },
        ...prices,
      },
    });

  it("multiplies tokens by the list price, with the fast mode's premium", () => {
    const summary = priced([
      modelUsage(),
      modelUsage({ mode: "fast", requests: 1 }),
      modelUsage({ provider: "openai", model: "gpt-5", requests: 2 }),
    ]);
    const [claude, gpt] = summary.buckets;
    expect(claude).toMatchObject({ costSource: "modelPriced", records: 4, unpricedRecords: 0 });
    expect(claude!.costUsd).toBeCloseTo(0.0013575 + 0.008145, 9);
    expect(claude!.fastCostUsd).toBeCloseTo(0.008145, 6);
    expect(claude!.speedPremiumUsd).toBeCloseTo(0.008145 - 0.0013575, 5);
    expect(claude!.categoryCostUsd!.input).toBeCloseTo(0.0021, 6);
    expect(claude!.categoryCostUsd!.cacheRead).toBeCloseTo(0.00189, 6);
    expect(claude!.categoryCostUsd!.cacheWrite).toBeCloseTo(0.0013125, 5);
    expect(claude!.categoryCostUsd!.output).toBeCloseTo(0.0042, 6);
    expect(claude!.cacheSavingsUsd).toBeCloseTo(900 * 2.7e-6 + 900 * 16.2e-6, 9);
    expect(gpt).toMatchObject({
      model: "gpt-5",
      costUsd: 0,
      costSource: "unpriced",
      unpricedRecords: 2,
      unpricedTokens: 1090,
    });
    expect(summary.pricing).toMatchObject({ status: "fresh", knownModels: 1 });
  });

  it("bills a long prompt at its context tier", () => {
    const [bucket] = priced([
      modelUsage({
        usage: {
          inputTokens: 250_000,
          outputTokens: 1_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        requests: 1,
      }),
    ]).buckets;
    expect(bucket!.costUsd).toBeCloseTo(250_000 * 6e-6 + 1_000 * 22.5e-6, 9);
  });

  it("bills a long fast prompt at the model's fast rates when its tier has none", () => {
    const [bucket] = priced([
      modelUsage({
        mode: "fast",
        usage: {
          inputTokens: 250_000,
          outputTokens: 1_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        requests: 1,
      }),
    ]).buckets;
    expect(bucket!.costUsd).toBeCloseTo(250_000 * 18e-6 + 1_000 * 90e-6, 9);
  });

  it("bills a fast request at the user's own price, with no premium", () => {
    const [bucket] = priced([modelUsage({ model: "own-model", mode: "fast", requests: 1 })], {
      usagePriceOverrides: {
        "own-model": { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 10 },
      },
    }).buckets;
    expect(bucket!.costUsd).toBeCloseTo(100e-6 + 900e-6 + 50e-6 + 400e-6, 9);
    expect(bucket!.speedPremiumUsd).toBeUndefined();
  });

  it("leaves a model mapped into a cycle as it is", () => {
    const [bucket] = priced([modelUsage({ model: "a" })], {
      usageModelAliases: { a: "b", b: "a" },
    }).buckets;
    expect(bucket).toMatchObject({ model: "a", costSource: "unpriced" });
  });

  it("uses the user's own price and mapping over the list price", () => {
    const summary = priced(
      [
        modelUsage({ model: "my-sonnet" }),
        modelUsage(),
        modelUsage({ provider: "openai", model: "gpt-5", requests: 2 }),
      ],
      {
        usagePriceOverrides: {
          "gpt-5": { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 10 },
        },
        usageModelAliases: { "my-sonnet": "claude-sonnet-4-5", a: "b", b: "a" },
      },
    );
    expect(summary.buckets.map((bucket) => [bucket.model, bucket.records])).toEqual([
      ["claude-sonnet-4-5", 6],
      ["gpt-5", 2],
    ]);
    expect(summary.buckets[0]!.costUsd).toBeCloseTo(2 * 0.0013575, 9);
    expect(summary.buckets[1]).toMatchObject({ costSource: "modelPriced" });
    expect(summary.buckets[1]!.costUsd).toBeCloseTo(100e-6 + 900e-6 + 50e-6 + 400e-6, 9);
  });

  it("adds priced and unpriced usage across providers and agents", () => {
    const merged = mergeUsage(
      [
        {
          environmentId: EnvironmentId.make("agt_1"),
          label: "one",
          summary: priced([modelUsage(), modelUsage({ provider: "openai", model: "gpt-5" })]),
        },
        {
          environmentId: EnvironmentId.make("agt_2"),
          label: "two",
          summary: priced([modelUsage()], {}, "agt_2"),
        },
      ],
      USAGE_CONTRACT_VERSION,
    );
    expect(merged.costUsd).toBeCloseTo(2 * 0.0013575, 9);
    expect(merged.costQuality.unpricedShare).toBeCloseTo(3 / 9, 9);
    expect(
      merged.providers.find((provider) => provider.provider === "claude")?.costUsd,
    ).toBeCloseTo(2 * 0.0013575, 9);
  });
});

describe("createPaddockUsage", () => {
  const window: UsageSummaryInput = {
    sinceDay: UsageDay.make("2026-01-01"),
    untilDay: UsageDay.make("2026-01-02"),
    timeZone: "UTC",
    resolution: "day",
  };

  const entry = (id: string, name: string): AgentEntry => ({
    environmentId: EnvironmentId.make(id),
    agent: { id, metadata: { name } } as unknown as AgentEntry["agent"],
    displayName: name,
  });

  async function usageOf(agentId: string, _period: unknown, options: { signal: AbortSignal }) {
    await Promise.resolve();
    options.signal.throwIfAborted();
    if (agentId === "agt_b") throw new Error("403 forbidden");
    const model = modelUsage({
      usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
      requests: 1,
    });
    const sandbox: UsageRow = { ...model, provider: "e2b", model: null, seconds: 60 };
    return { rows: [model, sandbox] };
  }

  function setup(read: typeof usageOf = usageOf, withoutUsage: ReadonlySet<string> = new Set()) {
    const usage = vi.fn(read);
    const fetchPrices = vi.fn(async (models: ReadonlyArray<string>) => ({
      fetchedAt: "2026-01-03T00:00:00.000Z" as string | null,
      models: Object.fromEntries(
        models
          .filter((model) => model === "claude-sonnet-4-5")
          .map((model) => [
            model,
            { input: 1e-6, output: 1e-6, cacheRead: 1e-6, cacheWrite: 1e-6, fast: null, tiers: [] },
          ]),
      ),
    }));
    const priceSettingsAtom = Atom.make<UsagePriceSettings>({
      usagePriceOverrides: {},
      usageModelAliases: {},
    });
    const registry = AtomRegistry.make();
    const { usageStatusesAtom, refreshUsage } = createPaddockUsage({
      client: () =>
        ({
          agent: (agentId: string) => ({
            usage: (period: unknown, options: { signal: AbortSignal }) =>
              usage(agentId, period, options),
          }),
        }) as unknown as PaddockClient,
      agentDirectoryAtom: Atom.make(
        AsyncResult.success([entry("agt_a", "Alpha"), entry("agt_b", "Beta")]),
      ),
      agentAccessAtom: (environmentId) =>
        Atom.make({ canReadUsage: !withoutUsage.has(environmentId), isPending: false }),
      agentSessionsAtom: () => Atom.make(null),
      fetchPrices,
      priceSettingsAtom,
      label: "test-usage",
    });
    const settled = async (windowKey: string) => {
      const atom = usageStatusesAtom(windowKey);
      await vi.waitFor(() => {
        expect(registry.get(atom).environments.every((status) => !status.isPending)).toBe(true);
      });
      return registry.get(atom);
    };
    return {
      usage,
      fetchPrices,
      priceSettingsAtom,
      registry,
      usageStatusesAtom,
      refreshUsage,
      settled,
    };
  }

  it("reads each agent's usage per day and reports a failing agent by itself", async () => {
    const { usage, registry, usageStatusesAtom, settled } = setup();
    const key = JSON.stringify(window);
    const release = registry.mount(usageStatusesAtom(key));
    const [alpha, beta] = (await settled(key)).environments;
    expect(alpha).toMatchObject({ label: "Alpha", error: null, isConnected: true });
    expect(alpha?.summary?.buckets.map((bucket) => bucket.day)).toEqual([
      "2026-01-01",
      "2026-01-02",
    ]);
    expect(beta).toMatchObject({ label: "Beta", error: "403 forbidden", summary: null });
    expect(usage).toHaveBeenCalledWith(
      "agt_a",
      {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-01-02T00:00:00.000Z",
        group: ["provider", "model", "mode"],
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mergeAnsweredUsage([alpha!, beta!]).totalTokens).toBe(20);
    expect(mergeAnsweredUsage([alpha!, beta!]).costUsd).toBeCloseTo(20e-6, 12);
    release();
  });

  it("reads no usage of an agent whose grants leave out usage:read, and says so without an error", async () => {
    const { usage, registry, usageStatusesAtom, settled } = setup(usageOf, new Set(["agt_b"]));
    const key = JSON.stringify(window);
    const release = registry.mount(usageStatusesAtom(key));
    const [alpha, beta] = (await settled(key)).environments;
    expect(alpha).toMatchObject({ label: "Alpha", canReadUsage: true, error: null });
    expect(beta).toMatchObject({
      label: "Beta",
      canReadUsage: false,
      canReadDiagnostics: false,
      isPending: false,
      error: null,
      summary: null,
    });
    expect(usage.mock.calls.every(([agentId]) => agentId === "agt_a")).toBe(true);
    release();
  });

  it("asks the price list once for the mapped models and reprices when the user's prices change", async () => {
    const { fetchPrices, priceSettingsAtom, registry, usageStatusesAtom, settled } = setup();
    const key = JSON.stringify(window);
    const release = registry.mount(usageStatusesAtom(key));
    await settled(key);
    expect(fetchPrices.mock.calls).toEqual([[["claude-sonnet-4-5"]]]);

    registry.set(priceSettingsAtom, {
      usagePriceOverrides: {
        "claude-sonnet-4-5": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 2 },
      },
      usageModelAliases: {},
    });
    const [alpha] = (await settled(key)).environments;
    expect(mergeAnsweredUsage([alpha!]).costUsd).toBeCloseTo(40e-6, 12);
    expect(fetchPrices).toHaveBeenCalledTimes(1);

    registry.set(priceSettingsAtom, {
      usagePriceOverrides: {},
      usageModelAliases: { "claude-sonnet-4-5": "claude-opus-4-6" },
    });
    const [mapped] = (await settled(key)).environments;
    expect(fetchPrices.mock.calls.at(-1)).toEqual([["claude-opus-4-6"]]);
    expect(mapped?.summary?.buckets[0]).toMatchObject({
      model: "claude-opus-4-6",
      costSource: "unpriced",
    });
    release();
  });

  it("keeps closed days across a refresh that interrupts a read", async () => {
    const { usage, registry, usageStatusesAtom, refreshUsage, settled } = setup();
    const key = JSON.stringify({ ...window, untilDay: "2026-01-03", sinceDay: "2026-01-03" });
    const release = registry.mount(usageStatusesAtom(key));
    refreshUsage(registry, key);
    expect((await settled(key)).environments[0]).toMatchObject({ error: null });
    const calls = usage.mock.calls.length;
    refreshUsage(registry, key);
    await settled(key);
    expect(usage.mock.calls.length).toBe(calls + 1);
    release();
  });

  it("reads a range once and splits only the parts that had model calls", async () => {
    const { usage, registry, usageStatusesAtom, settled } = setup(
      async (agentId, period, options) => {
        const read = await usageOf(agentId, period, options);
        const { from, to } = period as { from: string; to: string };
        const busy = from <= "2026-02-10T00:00:00.000Z" && to > "2026-02-10T00:00:00.000Z";
        return busy ? read : { rows: [] };
      },
    );
    const key = JSON.stringify({ ...window, sinceDay: "2026-02-01", untilDay: "2026-02-28" });
    const release = registry.mount(usageStatusesAtom(key));
    const [alpha] = (await settled(key)).environments;
    expect(alpha?.summary?.buckets.map((bucket) => bucket.day)).toEqual(["2026-02-10"]);
    expect(usage.mock.calls.filter(([agentId]) => agentId === "agt_a")).toHaveLength(12);
    release();
  });

  it("keeps an agent's last usage when a read fails, and reads a failed agent again by itself", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let offline = false;
      const { usage, registry, usageStatusesAtom, refreshUsage, settled } = setup(
        async (agentId, period, options) => {
          if (offline) throw new Error("offline");
          return usageOf(agentId, period, options);
        },
      );
      const key = JSON.stringify({ ...window, sinceDay: "2099-01-01", untilDay: "2099-01-02" });
      const release = registry.mount(usageStatusesAtom(key));
      const [, beta] = (await settled(key)).environments;
      expect(beta).toMatchObject({ error: "403 forbidden", canReadDiagnostics: false });

      offline = true;
      refreshUsage(registry, key);
      const [alpha] = (await settled(key)).environments;
      expect(alpha).toMatchObject({ error: "offline", canReadDiagnostics: true });
      expect(alpha?.summary?.buckets).toHaveLength(2);

      offline = false;
      const reads = usage.mock.calls.length;
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.waitFor(() => {
        expect(registry.get(usageStatusesAtom(key)).environments[0]?.error).toBeNull();
      });
      expect(usage.mock.calls.length).toBeGreaterThan(reads);
      release();
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks for prices again a minute after the price list could not be read", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { fetchPrices, registry, usageStatusesAtom, settled } = setup();
      fetchPrices.mockImplementationOnce(async () => ({ fetchedAt: null, models: {} }));
      const key = JSON.stringify(window);
      const release = registry.mount(usageStatusesAtom(key));
      const [alpha] = (await settled(key)).environments;
      expect(alpha?.summary?.buckets[0]).toMatchObject({ costSource: "unpriced" });

      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        const [priced] = registry.get(usageStatusesAtom(key)).environments;
        expect(priced?.summary?.buckets[0]).toMatchObject({ costSource: "modelPriced" });
      });
      expect(fetchPrices).toHaveBeenCalledTimes(2);
      release();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows an agent's tokens while its prices load", async () => {
    const { fetchPrices, registry, usageStatusesAtom, settled } = setup();
    let answer = (_prices: Awaited<ReturnType<typeof fetchPrices>>) => {};
    fetchPrices.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const key = JSON.stringify(window);
    const release = registry.mount(usageStatusesAtom(key));
    await vi.waitFor(() => {
      const [alpha] = registry.get(usageStatusesAtom(key)).environments;
      expect(alpha).toMatchObject({ isPending: true });
      expect(alpha?.summary?.buckets[0]).toMatchObject({ costSource: "unpriced" });
    });
    expect(mergeAnsweredUsage(registry.get(usageStatusesAtom(key)).environments).totalTokens).toBe(
      20,
    );

    answer({
      fetchedAt: "2026-01-03T00:00:00.000Z",
      models: {
        "claude-sonnet-4-5": {
          input: 1e-6,
          output: 1e-6,
          cacheRead: 1e-6,
          cacheWrite: 1e-6,
          fast: null,
          tiers: [],
        },
      },
    });
    const [alpha] = (await settled(key)).environments;
    expect(alpha?.summary?.buckets[0]).toMatchObject({ costSource: "modelPriced" });
    release();
  });

  it("lists agents without reading usage for the limits view", () => {
    const { usage, registry, usageStatusesAtom } = setup();
    const release = registry.mount(usageStatusesAtom(AGENT_LIST_ONLY));
    expect(registry.get(usageStatusesAtom(AGENT_LIST_ONLY))).toMatchObject({
      agentsLoading: false,
      environments: [
        { label: "Alpha", isPending: false, summary: null },
        { label: "Beta", isPending: false, summary: null },
      ],
    });
    expect(usage).not.toHaveBeenCalled();
    release();
  });
});
