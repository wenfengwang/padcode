import type { Session } from "@paddockai/client";
import type { AgentSessionList } from "@t3tools/client-runtime/agents/session-lists";
import type { EnvironmentListState } from "@t3tools/client-runtime/state/connections";
import { EnvironmentId } from "@t3tools/contracts";
import { type Atom, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { agentListAtom } from "./agents";
import { agentSessionListAtom } from "./paddockSessions";
import { environmentUnreachableAtom } from "./presentation";
import { defaultProjectFallbackReadyAtom, defaultProjectWaitFailureAtom } from "./projects";

/** The tests stand in for the list's driver, the only writer of a session list. */
const listOf = (environmentId: EnvironmentId) =>
  agentSessionListAtom(environmentId) as unknown as Atom.Writable<AgentSessionList>;

const FIRST = EnvironmentId.make("agt_first");
const SECOND = EnvironmentId.make("agt_second");
const NO_SESSIONS: ReadonlyArray<Session> = [];

function agents(isReady: boolean, ids: ReadonlyArray<EnvironmentId> = []): EnvironmentListState {
  return { isReady, entries: new Map(ids.map((id) => [id, { enabled: true }])) };
}

function registryWith(list: EnvironmentListState) {
  return AtomRegistry.make({ initialValues: [[agentListAtom, list]] });
}

it("calls an environment unreachable once the agents are read without it", () => {
  const unreachable = (list: EnvironmentListState, environmentId: EnvironmentId) => {
    const registry = registryWith(list);
    try {
      return registry.get(environmentUnreachableAtom(environmentId));
    } finally {
      registry.dispose();
    }
  };
  expect(unreachable(agents(false), FIRST)).toBe(false);
  expect(unreachable(agents(true, [FIRST]), FIRST)).toBe(false);
  expect(unreachable(agents(true, [FIRST]), SECOND)).toBe(true);
});

it("falls back from the remembered project only once its agent's sessions are read in full, and says why it waits", () => {
  const key = `${FIRST}:/home/user/workspace`;
  const settled = (list: EnvironmentListState) => {
    const registry = registryWith(list);
    try {
      return registry.get(defaultProjectFallbackReadyAtom(key));
    } finally {
      registry.dispose();
    }
  };
  expect(settled(agents(false))).toBe(false);
  expect(settled(agents(true, [SECOND]))).toBe(true);
  expect(settled(agents(true, [FIRST]))).toBe(false);
  const registry = registryWith(agents(true, [FIRST]));
  try {
    registry.set(listOf(FIRST), {
      sessions: NO_SESSIONS,
      read: { state: "reading" },
    });
    expect(registry.get(defaultProjectFallbackReadyAtom(key))).toBe(false);
    expect(registry.get(defaultProjectWaitFailureAtom(key))).toBeNull();
    registry.set(listOf(FIRST), {
      sessions: NO_SESSIONS,
      read: { state: "failed", error: "offline" },
    });
    expect(registry.get(defaultProjectFallbackReadyAtom(key))).toBe(false);
    expect(registry.get(defaultProjectWaitFailureAtom(key))).toMatchObject({
      environmentId: FIRST,
      error: "offline",
    });
    registry.set(listOf(FIRST), { sessions: NO_SESSIONS, read: { state: "read" } });
    expect(registry.get(defaultProjectFallbackReadyAtom(key))).toBe(true);
    expect(registry.get(defaultProjectWaitFailureAtom(key))).toBeNull();
  } finally {
    registry.dispose();
  }
});
