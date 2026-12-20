import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { agentServerConfig } from "../agents/capabilities.ts";
import { agentConnectionPhase } from "../agents/sandboxStatus.ts";
import type { AgentEntry } from "../agents/directory.ts";
import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { AVAILABLE_CONNECTION_STATE, PrimaryConnectionTarget } from "../connection/model.ts";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
} from "./presentation.ts";
import type { EnvironmentCatalogState, EnvironmentListState } from "./connections.ts";

const FIRST = EnvironmentId.make("first");
const SECOND = EnvironmentId.make("second");
const AGENT = EnvironmentId.make("agt_1");
function entry(environmentId: EnvironmentId, label = environmentId as string) {
  return {
    target: new PrimaryConnectionTarget({
      environmentId,
      label,
      httpBaseUrl: "https://example.test",
      wsBaseUrl: "wss://example.test",
    }),
    enabled: true,
    profile: Option.none(),
  };
}
function config(cwd = "/workspace"): ServerConfig {
  return {
    cwd,
    environment: { capabilities: { pullRequests: true }, platform: { machine: "desktop" } },
  } as ServerConfig;
}
function harness() {
  const catalog = Atom.make<EnvironmentCatalogState>({
    isReady: true,
    entries: new Map([
      [FIRST, entry(FIRST)],
      [SECOND, entry(SECOND)],
    ]),
  });
  const configs = Atom.family((_id: EnvironmentId) => Atom.make<ServerConfig | null>(config()));
  const state = Atom.make(AsyncResult.success(AVAILABLE_CONNECTION_STATE));
  const agents = Atom.make<ReadonlyArray<AgentEntry>>([]);
  const agentListAtom = Atom.make((get): EnvironmentListState => ({
    isReady: true,
    entries: new Map(get(agents).map((agent) => [agent.environmentId, { enabled: true }])),
  }));
  const agentEntryAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(agents).find((agent) => agent.environmentId === environmentId) ?? null),
  );
  const phases = Atom.make<ReadonlyMap<EnvironmentId, EnvironmentConnectionPhase>>(new Map());
  const agentConnectionPhaseAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      get(agentEntryAtom(environmentId)) === null
        ? undefined
        : (get(phases).get(environmentId) ?? "connected"),
    ),
  );
  const serverConfigValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const agent = get(agentEntryAtom(environmentId));
      return agent === null
        ? get(configs(environmentId))
        : agentServerConfig({ agent, providers: [], version: "1.0.0" });
    }),
  );
  const stateAtoms = new Set<EnvironmentId>();
  const full = createEnvironmentPresentationAtoms({
    catalogValueAtom: catalog,
    stateAtom: (environmentId) => {
      stateAtoms.add(environmentId);
      return state;
    },
    serverConfigValueAtom,
    agents: { agentListAtom, agentEntryAtom, agentConnectionPhaseAtom },
  });
  const summaries = createEnvironmentSummaryAtoms({
    environmentIdsAtom: full.environmentIdsAtom,
    presentationAtom: full.presentationAtom,
  });
  return {
    catalog,
    configs,
    state,
    agents,
    phases,
    stateAtoms,
    full,
    ...summaries,
    registry: AtomRegistry.make(),
  };
}

describe("environment summary subscriptions", () => {
  it("tracks loaded configs across environments, config loss and removal", () => {
    const h = harness();
    const stop = h.registry.subscribe(h.pullRequestsSupportedAtom, () => {});
    try {
      h.registry.set(h.configs(FIRST), null);
      h.registry.set(h.configs(SECOND), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      h.registry.set(h.configs(FIRST), config());
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.configs(SECOND), config());
      h.registry.set(h.configs(FIRST), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.catalog, { isReady: true, entries: new Map([[FIRST, entry(FIRST)]]) });
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([FIRST]);
      expect(h.registry.get(h.identitiesAtom)).toEqual([{ environmentId: FIRST, label: "first" }]);
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([
          [SECOND, entry(SECOND)],
          [FIRST, entry(FIRST)],
        ]),
      });
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([SECOND, FIRST]);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.configs(SECOND), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      h.registry.set(h.catalog, { isReady: true, entries: new Map() });
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([]);
      expect(h.registry.get(h.identitiesAtom)).toEqual([]);
      expect(h.registry.get(h.environmentsAtom)).toEqual([]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("supports pull requests only where a loaded config says so", () => {
    const h = harness();
    const stop = h.registry.subscribe(h.pullRequestsSupportedAtom, () => {});
    try {
      const withoutPullRequests = (): ServerConfig =>
        ({
          ...config(),
          environment: { ...config().environment, capabilities: {} },
        }) as ServerConfig;
      h.registry.set(h.configs(FIRST), withoutPullRequests());
      h.registry.set(h.configs(SECOND), withoutPullRequests());
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      h.registry.set(h.configs(SECOND), config());
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("presentations with providers", () => {
  it("leaves out disabled connections until they are re-enabled", () => {
    const h = harness();
    const atom = h.full.presentationsWithProvidersAtom;
    const withSecond = (enabled: boolean): EnvironmentCatalogState => ({
      isReady: true,
      entries: new Map([
        [FIRST, entry(FIRST)],
        [SECOND, { ...entry(SECOND), enabled }],
      ]),
    });
    const stop = h.registry.subscribe(atom, () => {});
    try {
      h.registry.set(h.configs(SECOND), config("/second"));
      h.registry.set(h.catalog, withSecond(false));
      expect([...h.registry.get(atom).keys()]).toEqual([FIRST]);
      expect(h.registry.get(h.full.presentationsAtom).has(SECOND)).toBe(true);
      h.registry.set(h.catalog, withSecond(true));
      expect([...h.registry.get(atom).keys()]).toEqual([FIRST, SECOND]);
      expect(h.registry.get(atom).get(SECOND)?.serverConfig?.cwd).toBe("/second");
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("leaves out unsupported environments", () => {
    const h = harness();
    const atom = h.full.presentationsWithProvidersAtom;
    const stop = h.registry.subscribe(atom, () => {});
    try {
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map<EnvironmentId, ConnectionCatalogEntry>([
          [FIRST, entry(FIRST)],
          [SECOND, { ...entry(SECOND), unsupportedReason: "Server is too old." }],
        ]),
      });
      expect([...h.registry.get(atom).keys()]).toEqual([FIRST]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("follows refused routes when nothing else about the connection changes", () => {
    const h = harness();
    const atom = h.full.presentationsWithProvidersAtom;
    const stop = h.registry.subscribe(atom, () => {});
    try {
      h.registry.set(h.state, AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE }));
      expect(h.registry.get(atom).get(FIRST)?.refusedRouteIds).toEqual([]);
      h.registry.set(
        h.state,
        AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, refusedRouteIds: ["direct"] }),
      );
      expect(h.registry.get(atom).get(FIRST)?.refusedRouteIds).toEqual(["direct"]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("connection presentation", () => {
  it("presents an enabled environment as connecting until its supervisor reports", () => {
    const h = harness();
    const phase = () => h.registry.get(h.full.presentationAtom(FIRST))?.connection.phase;
    const stop = h.registry.subscribe(h.full.presentationAtom(FIRST), () => {});
    try {
      expect(phase()).toBe("connecting");
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([[FIRST, { ...entry(FIRST), enabled: false }]]),
      });
      expect(phase()).toBe("available");
      h.registry.set(h.catalog, { isReady: true, entries: new Map([[FIRST, entry(FIRST)]]) });
      h.registry.set(h.state, AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE }));
      expect(phase()).toBe("available");
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("agent presentations", () => {
  const agent = (): AgentEntry =>
    ({
      environmentId: AGENT,
      agent: { id: AGENT, metadata: {} },
      displayName: "Main",
    }) as unknown as AgentEntry;

  it("lists each agent after the catalog and follows its name without T3 streams", () => {
    const h = harness();
    const stop = h.registry.subscribe(h.environmentsAtom, () => {});
    try {
      h.registry.set(h.agents, [agent()]);
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([FIRST, SECOND, AGENT]);
      expect(h.registry.get(h.identitiesAtom).at(-1)).toEqual({
        environmentId: AGENT,
        label: "Main",
      });
      h.registry.set(h.agents, [{ ...agent(), displayName: "Renamed" }]);
      expect(h.registry.get(h.identitiesAtom).at(-1)).toEqual({
        environmentId: AGENT,
        label: "Renamed",
      });
      expect(h.registry.get(h.connectedEnvironmentIdsAtom)).toContain(AGENT);
      h.registry.set(h.phases, new Map([[AGENT, agentConnectionPhase({ state: "lost" })]]));
      expect(h.registry.get(h.connectedEnvironmentIdsAtom)).not.toContain(AGENT);
      h.registry.set(h.phases, new Map([[AGENT, agentConnectionPhase({ state: "asleep" })]]));
      expect(h.registry.get(h.connectedEnvironmentIdsAtom)).toContain(AGENT);
      expect(h.registry.get(h.machineByIdAtom).get(AGENT)).toBe("cloud");
      expect(
        h.registry.get(h.full.presentationsAtom).get(AGENT)?.serverConfig?.environment.capabilities
          .pullRequests,
      ).toBe(true);
      expect(h.registry.get(h.full.serverConfigsAtom).has(AGENT)).toBe(true);
      h.registry.set(h.configs(AGENT), { ...config(), providers: [] });
      expect(h.registry.get(h.full.providersByEnvironmentAtom).get(AGENT)).toEqual([]);
      expect(
        h.registry.get(h.full.presentationsWithProvidersAtom).get(AGENT)?.serverConfig?.cwd,
      ).toBe("/home/user/workspace");
      expect(h.stateAtoms.has(AGENT)).toBe(false);
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("follows the sandbox phase and drops an agent that is gone", () => {
    const h = harness();
    const stop = h.registry.subscribe(h.full.presentationAtom(AGENT), () => {});
    try {
      expect(h.registry.get(h.full.presentationAtom(AGENT))).toBeNull();
      h.registry.set(h.agents, [agent()]);
      const first = h.registry.get(h.full.presentationAtom(AGENT));
      expect(first?.connection.phase).toBe("connected");
      expect(first?.entry.enabled).toBe(true);
      h.registry.set(h.phases, new Map([[AGENT, "error"]]));
      const second = h.registry.get(h.full.presentationAtom(AGENT));
      expect(second?.connection.phase).toBe("error");
      expect(second?.entry).toBe(first?.entry);
      h.registry.set(h.agents, []);
      expect(h.registry.get(h.full.presentationAtom(AGENT))).toBeNull();
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([FIRST, SECOND]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});
