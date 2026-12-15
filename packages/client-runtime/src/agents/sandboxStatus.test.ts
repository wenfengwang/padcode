// @effect-diagnostics globalDate:off - The expected retry time is formatted like the label formats it.
import { describe, expect, it } from "vite-plus/test";

import { agentConnectionPhase, agentSandboxLabel } from "./sandboxStatus.ts";

const RETRY_AT = Date.parse("2030-01-01T00:00:30.000Z");

describe("agentSandboxLabel", () => {
  it("names each status with its dot", () => {
    expect(agentSandboxLabel({ state: "awake" })).toEqual({ text: "Awake", tone: "success" });
    expect(agentSandboxLabel({ state: "asleep" })).toEqual({ text: "Sleeping", tone: "muted" });
    expect(agentSandboxLabel({ state: "lost" })).toEqual({ text: "Sandbox lost", tone: "danger" });
    expect(agentSandboxLabel({ state: "unknown" })).toEqual({
      text: "Status unknown",
      tone: "none",
    });
  });

  it("gives a failed wake its reason, Paddock's message and the retry time while it is ahead", () => {
    const failed = agentSandboxLabel({
      state: "wakeFailed",
      failure: { reason: "wake_failed", message: "no capacity", retryAt: RETRY_AT },
    });
    expect(failed.tone).toBe("danger");
    expect(failed.text).toBe(
      `Wake failed · no capacity · ${new Date(RETRY_AT).toLocaleTimeString()}`,
    );
    expect(
      agentSandboxLabel({
        state: "wakeFailed",
        failure: { reason: "wake_failed", message: "no capacity", retryAt: null },
      }).text,
    ).toBe("Wake failed · no capacity");
    expect(
      agentSandboxLabel({
        state: "wakeFailed",
        failure: { reason: "forking", message: "agent is forking", retryAt: null },
      }),
    ).toEqual({ text: "Forking · agent is forking", tone: "warning" });
  });

  it("resolves its words through the app's messages", () => {
    const resolve = ((message: unknown) => `«${String(message)}»`) as never;
    expect(agentSandboxLabel({ state: "asleep" }, resolve).text).toMatch(/^«.*»$/);
  });
});

describe("agentConnectionPhase", () => {
  it("counts a failed wake as a T3 error and a lost sandbox as offline", () => {
    expect(agentConnectionPhase({ state: "awake" })).toBe("connected");
    expect(agentConnectionPhase({ state: "asleep" })).toBe("connected");
    expect(agentConnectionPhase({ state: "lost" })).toBe("offline");
    expect(agentConnectionPhase({ state: "unknown" })).toBe("connected");
    expect(
      agentConnectionPhase({
        state: "wakeFailed",
        failure: { reason: "wake_failed", message: "", retryAt: null },
      }),
    ).toBe("error");
  });
});
