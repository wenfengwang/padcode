import type { Session } from "@paddockai/client";
import type { EnvironmentListState } from "@t3tools/client-runtime/state/connections";
import { EnvironmentId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { agentListAtom } from "./agents";
import {
  agentSessionsAtom,
  agentSessionsErrorAtom,
  agentSessionsPagedAtom,
} from "./paddockSessions";
import { environmentUnreachableAtom } from "./presentation";
import { defaultProjectFallbackReadyAtom } from "./projects";
import {
  agentProjectsReadAtom,
  allEnvironmentProjectSnapshotsReadyAtom,
  allEnvironmentShellsBootstrappedAtom,
  liveShellEnvironmentIdsAtom,
} from "./shell";

const FIRST = EnvironmentId.make("agt_first");
const SECOND = EnvironmentId.make("agt_second");

function agents(isReady: boolean, ids: ReadonlyArray<EnvironmentId> = []): EnvironmentListState {
  return { isReady, entries: new Map(ids.map((id) => [id, { enabled: true }])) };
}

function registryWith(list: EnvironmentListState) {
  return AtomRegistry.make({ initialValues: [[agentListAtom, list]] });
}

describe("agent readiness", () => {
  it("waits for the agent list, then for every agent's sessions to answer", () => {
    const registry = registryWith(agents(false));
    try {
      expect(registry.get(allEnvironmentShellsBootstrappedAtom)).toBe(false);
    } finally {
      registry.dispose();
    }
    const ready = registryWith(agents(true, [FIRST, SECOND]));
    try {
      expect(ready.get(allEnvironmentShellsBootstrappedAtom)).toBe(false);
      ready.set(agentSessionsAtom(FIRST), [] as ReadonlyArray<Session>);
      expect(ready.get(allEnvironmentShellsBootstrappedAtom)).toBe(false);
      ready.set(agentSessionsErrorAtom(SECOND), "offline");
      expect(ready.get(allEnvironmentShellsBootstrappedAtom)).toBe(true);
      expect([...ready.get(liveShellEnvironmentIdsAtom)]).toEqual([FIRST]);
    } finally {
      ready.dispose();
    }
  });

  it("is ready at once with no agents", () => {
    const registry = registryWith(agents(true));
    try {
      expect(registry.get(allEnvironmentShellsBootstrappedAtom)).toBe(true);
      expect(registry.get(allEnvironmentProjectSnapshotsReadyAtom)).toBe(true);
    } finally {
      registry.dispose();
    }
  });

  it("holds project pruning until every agent's sessions are paged without an error", () => {
    const registry = registryWith(agents(true, [FIRST]));
    try {
      expect(registry.get(allEnvironmentProjectSnapshotsReadyAtom)).toBe(false);
      registry.set(agentSessionsPagedAtom(FIRST), true);
      expect(registry.get(allEnvironmentProjectSnapshotsReadyAtom)).toBe(true);
      registry.set(agentSessionsErrorAtom(FIRST), "offline");
      expect(registry.get(allEnvironmentProjectSnapshotsReadyAtom)).toBe(false);
    } finally {
      registry.dispose();
    }
  });

  it("knows an agent's folders only once its whole session list is read without an error", () => {
    const registry = registryWith(agents(true, [FIRST]));
    try {
      registry.set(agentSessionsAtom(FIRST), [] as ReadonlyArray<Session>);
      expect(registry.get(agentProjectsReadAtom(FIRST))).toBe(false);
      registry.set(agentSessionsPagedAtom(FIRST), true);
      expect(registry.get(agentProjectsReadAtom(FIRST))).toBe(true);
      registry.set(agentSessionsErrorAtom(FIRST), "offline");
      expect(registry.get(agentProjectsReadAtom(FIRST))).toBe(false);
    } finally {
      registry.dispose();
    }
  });
});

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

it("settles the default project fallback once the remembered agent is known", () => {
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
    registry.set(agentSessionsAtom(FIRST), [] as ReadonlyArray<Session>);
    expect(registry.get(defaultProjectFallbackReadyAtom(key))).toBe(true);
  } finally {
    registry.dispose();
  }
});
