import type { Grant, TokenScope } from "@paddockai/client";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  EnvironmentId,
  sessionGrantsScope,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { agentSessionState, createAgentAccess } from "./access.ts";
import type { AgentEntry } from "./directory.ts";
import type { EnvironmentListState } from "../state/connections.ts";

const AGENT = EnvironmentId.make("agt_1");
const ALL_GRANTS: Array<Grant> = [
  "sessions:manage",
  "files:read",
  "files:write",
  "terminal",
  "usage:read",
];

function harness() {
  const directory = Atom.make<AsyncResult.AsyncResult<ReadonlyArray<AgentEntry>, string>>(
    AsyncResult.initial(true),
  );
  const agentListAtom = Atom.make((get): EnvironmentListState => ({
    isReady: AsyncResult.isSuccess(get(directory)),
    entries: new Map(
      AsyncResult.getOrElse(get(directory), () => []).map((entry) => [
        entry.environmentId,
        { enabled: true },
      ]),
    ),
  }));
  const refreshes: Array<AtomRegistry.AtomRegistry> = [];
  const access = createAgentAccess({
    directory: {
      agentDirectoryAtom: directory,
      agentListAtom,
      refreshAgentDirectory: (registry) => refreshes.push(registry),
    },
    label: "test",
  });
  return { directory, access, refreshes, registry: AtomRegistry.make() };
}

const listed = [{ environmentId: AGENT } as AgentEntry];

describe("agent access", () => {
  it("maps the agent token's grants", () => {
    const h = harness();
    h.registry.set(h.directory, AsyncResult.success(listed));
    expect(h.registry.get(h.access.agentAccessAtom(AGENT))).toMatchObject({
      canReadFiles: false,
      isPending: true,
    });
    h.access.recordToken(h.registry, { agentIds: [AGENT] }, { grants: ALL_GRANTS });
    expect(h.registry.get(h.access.agentAccessAtom(AGENT))).toEqual({
      canReadFiles: true,
      canWriteFiles: true,
      canOperateThreads: true,
      canUseTerminal: true,
      canReadUsage: true,
      isPending: false,
      error: null,
    });
    h.access.recordToken(h.registry, { agentIds: [AGENT] }, { grants: ["files:read"] });
    expect(h.registry.get(h.access.agentAccessAtom(AGENT))).toMatchObject({
      canReadFiles: true,
      canWriteFiles: false,
      canOperateThreads: false,
    });
  });

  it("ignores session tokens, and tells a failed list from an agent that is gone", () => {
    const h = harness();
    h.access.recordToken(h.registry, { sessionId: "ses_1" }, { grants: ["sessions:manage"] });
    h.registry.set(h.directory, AsyncResult.fail("down"));
    expect(h.registry.get(h.access.agentAccessAtom(AGENT)).error).toBe(
      "The agents could not be loaded.",
    );
    h.registry.set(h.directory, AsyncResult.success([]));
    expect(h.registry.get(h.access.agentAccessAtom(AGENT)).error).toBe(
      "This agent is not available.",
    );
    expect(h.registry.get(h.access.agentAccessAtom(null)).isPending).toBe(false);
  });

  it("records the grants the token callback fetches, and reads the agents again on a missing agent", async () => {
    const h = harness();
    h.registry.set(h.directory, AsyncResult.success(listed));
    const notFound = new Error("not found");
    const fetchToken = (scope: TokenScope): Promise<{ readonly grants: Array<Grant> }> =>
      "agentIds" in scope && scope.agentIds.includes(AGENT)
        ? Promise.resolve({ grants: ["files:read"] })
        : Promise.reject(notFound);
    const callback = h.access.tokenCallback({
      registry: h.registry,
      fetchToken,
      isNotFound: (cause) => cause === notFound,
    });
    await expect(callback({ agentIds: [AGENT] })).resolves.toEqual({ grants: ["files:read"] });
    expect(h.registry.get(h.access.agentAccessAtom(AGENT))).toMatchObject({
      canReadFiles: true,
      isPending: false,
    });
    await expect(callback({ sessionId: "ses_1" })).rejects.toBe(notFound);
    expect(h.refreshes).toEqual([]);
    await expect(callback({ agentIds: ["agt_gone"] })).rejects.toBe(notFound);
    expect(h.refreshes).toEqual([h.registry]);
  });

  it("answers T3 session lookups for listed agents only", () => {
    const h = harness();
    expect(h.registry.get(h.access.agentSessionStateAtom(AGENT))).toBeNull();
    h.registry.set(h.directory, AsyncResult.success(listed));
    expect(AsyncResult.isInitial(h.registry.get(h.access.agentSessionStateAtom(AGENT))!)).toBe(
      true,
    );
    h.access.recordToken(h.registry, { agentIds: [AGENT] }, { grants: ALL_GRANTS });
    const state = AsyncResult.getOrThrow(h.registry.get(h.access.agentSessionStateAtom(AGENT))!);
    expect(sessionGrantsScope(state, AuthOrchestrationOperateScope)).toBe(true);
    expect(sessionGrantsScope(state, AuthFilesystemReadScope)).toBe(true);
    expect(sessionGrantsScope(state, AuthFilesystemWriteScope)).toBe(true);
    expect(sessionGrantsScope(state, "settings:write")).toBe(false);
    expect(sessionGrantsScope(state, "preview:operate")).toBe(false);
  });
});

it("grants T3 scopes only for grants with a Paddock path", () => {
  const state = agentSessionState({
    canReadFiles: true,
    canWriteFiles: false,
    canOperateThreads: false,
    canUseTerminal: true,
    canReadUsage: true,
    isPending: false,
    error: null,
  });
  expect(state.permissions).toEqual([AuthFilesystemReadScope]);
});
