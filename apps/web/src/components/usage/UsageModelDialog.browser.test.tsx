import { EnvironmentId, USAGE_CONTRACT_VERSION, UsageSummary } from "@t3tools/contracts";
import { Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  mergeAnsweredUsage,
  type EnvironmentUsageStatus,
} from "@t3tools/client-runtime/paddock-usage";
import { UsageModelDialog } from "./UsageModelDialog";

const decodeSummary = Schema.decodeSync(UsageSummary);
const summary = (sinceDay: string, costUsd: number) =>
  decodeSummary({
    contractVersion: USAGE_CONTRACT_VERSION,
    readAt: "2026-11-30T00:00:00.000Z",
    timeZone: "UTC",
    sinceDay,
    untilDay: "2026-11-30",
    buckets: [
      {
        day: "2026-11-25",
        provider: "claude",
        model: "claude-fable-5",
        totals: {
          uncachedInputTokens: 1000,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        costUsd,
        cacheSavingsUsd: 0,
        costSource: "modelPriced",
        records: 1,
        unpricedRecords: 0,
        sessions: 1,
      },
    ],
    sources: [
      {
        fingerprint: {
          hostId: "host",
          provider: "claude",
          resolvedHomePath: "/home",
          volumeId: "",
        },
        status: "ok",
        scannedFiles: 1,
        skippedFiles: 0,
        malformedRecords: 0,
        distinctSessions: 1,
        message: null,
      },
    ],
    pricing: { status: "fresh", source: "test", fetchedAt: null, knownModels: 1 },
    scanDurationMs: 0,
  });

function environmentWithCost(costUsd: number): EnvironmentUsageStatus {
  return {
    environmentId: EnvironmentId.make("local"),
    label: "Local",
    isPending: false,
    canReadDiagnostics: true,
    accessRequests: [],
    isConnected: true,
    canReadUsage: true,
    error: null,
    summary: summary("2026-11-01", costUsd),
  };
}

describe("UsageModelDialog", () => {
  it("exposes each stat as its own label and value to screen readers", async () => {
    await using _screen = await render(
      <UsageModelDialog
        model={{
          model: "claude-sonnet-4-5",
          provider: "claude",
          costUsd: 2,
          totalTokens: 1_000_000,
          tokens: {
            uncachedInputTokens: 100_000,
            cachedInputTokens: 900_000,
            cacheCreationTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
          },
          records: 1,
          unpricedRecords: 0,
          unpricedTokens: 0,
          costShare: 1,
          tokenShare: 1,
        }}
        environments={[]}
        metric="cost"
        chartWindow={{
          days: [],
          hours: [],
          resolution: "day",
          timeZone: "UTC",
          referenceTime: undefined,
          hour12: false,
        }}
        onSetPrice={() => {}}
        onClose={() => {}}
      />,
    );

    const dialog = page.getByRole("dialog");
    for (const [label, value] of [
      ["Cost", "$2.00"],
      ["Tokens", "1M"],
      ["Per 1M tokens", "$2.00"],
      ["Cache hit", "90.0%"],
    ] as const) {
      await expect
        .element(dialog.getByRole("term").getByText(label, { exact: true }))
        .toBeVisible();
      await expect
        .element(dialog.getByRole("definition").getByText(value, { exact: true }).first())
        .toBeVisible();
    }
  });

  it("shows the trend for the given environments", async () => {
    const environments = [environmentWithCost(10)];
    const model = mergeAnsweredUsage(environments).models[0];
    if (model === undefined) throw new Error("expected a model");
    await using _screen = await render(
      <UsageModelDialog
        model={model}
        environments={environments}
        metric="cost"
        chartWindow={{
          days: ["2026-11-25"],
          hours: [],
          resolution: "day",
          timeZone: "UTC",
          referenceTime: undefined,
          hour12: false,
        }}
        onSetPrice={() => {}}
        onClose={() => {}}
      />,
      { router: false },
    );
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByRole("cell", { name: "$10.00" })).toBeVisible();
  });
});
