import { UsageDay, type UsageSummaryInput } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

const fake = vi.hoisted(() => ({ usage: vi.fn() }));

vi.mock("./paddockClient", () => ({
  readPaddockClient: () => ({
    agent: (agentId: string) => ({
      usage: (period: unknown, options: unknown) => fake.usage(agentId, period, options),
    }),
  }),
}));
vi.mock("./agents", async () => {
  const reactivity = await import("effect/reactivity");
  const agent = (id: string, name: string) => ({
    environmentId: id,
    agent: { id, metadata: { name } },
  });
  return {
    agentDisplayName: (agent: { readonly metadata: { readonly name: string } }) =>
      agent.metadata.name,
    agentEnvironmentsAtom: reactivity.Atom.make(
      reactivity.AsyncResult.success([agent("agt_a", "Alpha"), agent("agt_b", "Beta")]),
    ),
  };
});
vi.mock("../rpc/atomRegistry", async () => {
  const reactivity = await import("effect/reactivity");
  return { appAtomRegistry: reactivity.AtomRegistry.make() };
});

import { appAtomRegistry } from "../rpc/atomRegistry";
import { paddockUsageStatusesAtom } from "./paddockUsage";

const window: UsageSummaryInput = {
  sinceDay: UsageDay.make("2026-01-01"),
  untilDay: UsageDay.make("2026-01-02"),
  timeZone: "UTC",
  resolution: "day",
};

describe("paddockUsageStatusesAtom", () => {
  it("reads each agent's usage per day and reports a failing agent by itself", async () => {
    fake.usage.mockImplementation(async (agentId: string) => {
      if (agentId === "agt_b") throw new Error("403 forbidden");
      return {
        usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
        requests: 1,
        durationMs: 5,
        models: [
          {
            provider: "anthropic",
            scope: "deployment",
            model: "claude-sonnet-4-5",
            mode: null,
            usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
            requests: 1,
            errors: 0,
            durationMs: 5,
          },
        ],
        sandboxes: [],
      };
    });
    const atom = paddockUsageStatusesAtom(JSON.stringify(window));
    const release = appAtomRegistry.mount(atom);
    await vi.waitFor(() => {
      expect(appAtomRegistry.get(atom).every((status) => !status.isPending)).toBe(true);
    });
    const [alpha, beta] = appAtomRegistry.get(atom);
    expect(alpha).toMatchObject({ label: "Alpha", error: null, isConnected: true });
    expect(alpha?.summary?.buckets.map((bucket) => bucket.day)).toEqual([
      "2026-01-01",
      "2026-01-02",
    ]);
    expect(beta).toMatchObject({ label: "Beta", error: "403 forbidden", summary: null });
    expect(fake.usage).toHaveBeenCalledWith(
      "agt_a",
      { from: "2026-01-01T00:00:00.000Z", to: "2026-01-02T00:00:00.000Z" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    release();
  });
});
