import type { Agent, Session } from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { agentEnvironmentsAtom } from "./agents";
import { agentConnectionPhaseAtom, agentSessionsAtom, sessionQueuedAtom } from "./paddockSessions";
import { sandboxActivity } from "./sandboxActivity";

const AGENT = EnvironmentId.make("agt_w1_test");

const registries: AtomRegistry.AtomRegistry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
});

function registry() {
  const made = AtomRegistry.make({
    initialValues: [
      [
        agentEnvironmentsAtom,
        AsyncResult.success([{ environmentId: AGENT, agent: { id: AGENT } as unknown as Agent }]),
      ],
    ],
  });
  registries.push(made);
  return made;
}

describe("sessionQueuedAtom", () => {
  it("reads the queued input count Paddock lists for the session", () => {
    const atoms = registry();
    expect(atoms.get(sessionQueuedAtom(AGENT, "ses_1"))).toBe(0);
    atoms.set(agentSessionsAtom(AGENT), [
      { id: "ses_1", summary: { queued: 2 } } as Session,
      { id: "ses_2", summary: { queued: 0 } } as Session,
    ]);
    expect(atoms.get(sessionQueuedAtom(AGENT, "ses_1"))).toBe(2);
    expect(atoms.get(sessionQueuedAtom(AGENT, "ses_2"))).toBe(0);
  });
});

describe("agentConnectionPhaseAtom", () => {
  it("follows what background reads know of the sandbox, without asking it", () => {
    const atoms = registry();
    const phases: Array<string | undefined> = [];
    const stop = atoms.subscribe(agentConnectionPhaseAtom(AGENT), (phase) => phases.push(phase), {
      immediate: true,
    });
    sandboxActivity.reportFailure(AGENT, {
      status: 503,
      reason: "wake_failed",
      message: "the sandbox did not wake",
      details: { retryAt: "2099-01-01T00:00:00.000Z" },
    });
    sandboxActivity.userAction(AGENT);
    stop();
    expect(phases).toEqual(["connected", "error", "connected"]);
    expect(atoms.get(agentConnectionPhaseAtom(EnvironmentId.make("agt_unknown")))).toBeUndefined();
  });
});
