import type { Agent, ModelUsage, PaddockClient } from "@paddockai/client";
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
  paddockUsagePeriods,
  paddockUsageProvider,
  paddockUsageSummary,
  paddockUsageWithSessions,
} from "./paddockUsage.ts";

function modelUsage(overrides: Partial<ModelUsage> = {}): ModelUsage {
  return {
    provider: "anthropic",
    scope: "deployment",
    model: "claude-sonnet-4-5",
    mode: null,
    usage: { inputTokens: 100, outputTokens: 40, cacheReadTokens: 900, cacheWriteTokens: 50 },
    requests: 3,
    errors: 0,
    durationMs: 1200,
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

describe("createPaddockUsage", () => {
  const window: UsageSummaryInput = {
    sinceDay: UsageDay.make("2026-01-01"),
    untilDay: UsageDay.make("2026-01-02"),
    timeZone: "UTC",
    resolution: "day",
  };

  const entry = (id: string, name: string): AgentEntry => ({
    environmentId: EnvironmentId.make(id),
    agent: { id, metadata: { name } } as unknown as Agent,
    displayName: name,
    machineLabel: name,
    connection: "connected",
  });

  async function usageOf(agentId: string, _period: unknown, options: { signal: AbortSignal }) {
    await Promise.resolve();
    options.signal.throwIfAborted();
    if (agentId === "agt_b") throw new Error("403 forbidden");
    return {
      usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
      requests: 1,
      durationMs: 5,
      models: [
        modelUsage({
          usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
          requests: 1,
        }),
      ],
      sandboxes: [],
    };
  }

  function setup(read: typeof usageOf = usageOf) {
    const usage = vi.fn(read);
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
      agentSessionsAtom: () => Atom.make(null),
      label: "test-usage",
    });
    const settled = async (windowKey: string) => {
      const atom = usageStatusesAtom(windowKey);
      await vi.waitFor(() => {
        expect(registry.get(atom).environments.every((status) => !status.isPending)).toBe(true);
      });
      return registry.get(atom);
    };
    return { usage, registry, usageStatusesAtom, refreshUsage, settled };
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
      { from: "2026-01-01T00:00:00.000Z", to: "2026-01-02T00:00:00.000Z" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mergeAnsweredUsage([alpha!, beta!]).totalTokens).toBe(20);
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
        return busy ? read : { ...read, models: [] };
      },
    );
    const key = JSON.stringify({ ...window, sinceDay: "2026-02-01", untilDay: "2026-02-28" });
    const release = registry.mount(usageStatusesAtom(key));
    const [alpha] = (await settled(key)).environments;
    expect(alpha?.summary?.buckets.map((bucket) => bucket.day)).toEqual(["2026-02-10"]);
    expect(usage.mock.calls.filter(([agentId]) => agentId === "agt_a")).toHaveLength(12);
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
