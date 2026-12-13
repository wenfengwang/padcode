import type { ModelUsage } from "@paddockai/client";
import {
  EnvironmentId,
  USAGE_CONTRACT_VERSION,
  UsageDay,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { mergeUsage } from "@t3tools/shared/usageMerge";
import { describe, expect, it } from "vite-plus/test";

import {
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
