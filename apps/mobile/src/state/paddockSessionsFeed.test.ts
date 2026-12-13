import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: vi.fn() },
}));
vi.mock("@paddockai/react", () => ({ useSessions: vi.fn() }));
vi.mock("./agents", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return { agentEnvironmentsAtom: Atom.make(AsyncResult.success([])) };
});
vi.mock("./paddockClient", () => ({ readPaddockClient: vi.fn() }));

const { sessionsRetryDelayMs } = await import("./paddockSessionsFeed");

describe("sessionsRetryDelayMs", () => {
  it("doubles the wait per failure up to a minute", () => {
    expect([0, 1, 2, 5, 6, 10].map(sessionsRetryDelayMs)).toEqual([
      1_000, 2_000, 4_000, 32_000, 60_000, 60_000,
    ]);
  });
});
