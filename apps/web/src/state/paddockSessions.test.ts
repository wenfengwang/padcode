import type { Session } from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { agentSessionsAtom, sessionQueuedAtom } from "./paddockSessions";

const AGENT = EnvironmentId.make("agt_w1_test");

const registries: AtomRegistry.AtomRegistry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
});

function registry() {
  const made = AtomRegistry.make();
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
