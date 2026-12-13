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
vi.mock("./paddockSessions", async () => {
  const reactivity = await import("effect/reactivity");
  const none = reactivity.Atom.make(null);
  return { agentSessionsAtom: () => none };
});
vi.mock("../rpc/atomRegistry", async () => {
  const reactivity = await import("effect/reactivity");
  return { appAtomRegistry: reactivity.AtomRegistry.make() };
});

import { appAtomRegistry } from "../rpc/atomRegistry";
import { AGENT_LIST_ONLY, paddockUsageStatusesAtom, refreshPaddockUsage } from "./paddockUsage";

const window: UsageSummaryInput = {
  sinceDay: UsageDay.make("2026-01-01"),
  untilDay: UsageDay.make("2026-01-02"),
  timeZone: "UTC",
  resolution: "day",
};

async function usageOf(agentId: string, _period: unknown, options: { signal: AbortSignal }) {
  await Promise.resolve();
  options.signal.throwIfAborted();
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
}

describe("paddockUsageStatusesAtom", () => {
  it("reads each agent's usage per day and reports a failing agent by itself", async () => {
    fake.usage.mockImplementation(usageOf);
    const atom = paddockUsageStatusesAtom(JSON.stringify(window));
    const release = appAtomRegistry.mount(atom);
    await vi.waitFor(() => {
      expect(appAtomRegistry.get(atom).environments.every((status) => !status.isPending)).toBe(
        true,
      );
    });
    const [alpha, beta] = appAtomRegistry.get(atom).environments;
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

  it("keeps closed days across a refresh that interrupts a read", async () => {
    fake.usage.mockReset();
    fake.usage.mockImplementation(usageOf);
    const key = JSON.stringify({ ...window, untilDay: "2026-01-03", sinceDay: "2026-01-03" });
    const atom = paddockUsageStatusesAtom(key);
    const release = appAtomRegistry.mount(atom);
    refreshPaddockUsage(key);
    await vi.waitFor(() => {
      expect(appAtomRegistry.get(atom).environments.every((status) => !status.isPending)).toBe(
        true,
      );
    });
    expect(appAtomRegistry.get(atom).environments[0]).toMatchObject({ error: null });
    const calls = fake.usage.mock.calls.length;
    refreshPaddockUsage(key);
    await vi.waitFor(() => {
      expect(appAtomRegistry.get(atom).environments.every((status) => !status.isPending)).toBe(
        true,
      );
    });
    expect(fake.usage.mock.calls.length).toBe(calls + 1);
    release();
  });

  it("reads a range once and splits only the parts that had model calls", async () => {
    fake.usage.mockReset();
    fake.usage.mockImplementation(
      async (agentId: string, period: { from: string; to: string }, options) => {
        const usage = await usageOf(agentId, period, options);
        const busy =
          period.from <= "2026-02-10T00:00:00.000Z" && period.to > "2026-02-10T00:00:00.000Z";
        return busy ? usage : { ...usage, models: [] };
      },
    );
    const key = JSON.stringify({ ...window, sinceDay: "2026-02-01", untilDay: "2026-02-28" });
    const atom = paddockUsageStatusesAtom(key);
    const release = appAtomRegistry.mount(atom);
    await vi.waitFor(() => {
      expect(appAtomRegistry.get(atom).environments.every((status) => !status.isPending)).toBe(
        true,
      );
    });
    const [alpha] = appAtomRegistry.get(atom).environments;
    expect(alpha?.summary?.buckets.map((bucket) => bucket.day)).toEqual(["2026-02-10"]);
    const alphaReads = fake.usage.mock.calls.filter(([agentId]) => agentId === "agt_a").length;
    expect(alphaReads).toBeLessThan(14);
    release();
  });

  it("lists agents without reading usage for the limits view", () => {
    fake.usage.mockReset();
    const atom = paddockUsageStatusesAtom(AGENT_LIST_ONLY);
    const release = appAtomRegistry.mount(atom);
    expect(appAtomRegistry.get(atom)).toMatchObject({
      agentsLoading: false,
      environments: [
        { label: "Alpha", isPending: false, summary: null },
        { label: "Beta", isPending: false, summary: null },
      ],
    });
    expect(fake.usage).not.toHaveBeenCalled();
    release();
  });
});
