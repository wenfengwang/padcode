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

import { agentSessionState, agentTokenRefusal, createAgentAccess } from "./access.ts";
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
  const agentEntryAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        AsyncResult.getOrElse(get(directory), () => []).find(
          (entry) => entry.environmentId === environmentId,
        ) ?? null,
    ),
  );
  const refreshes: Array<AtomRegistry.AtomRegistry> = [];
  const access = createAgentAccess({
    directory: {
      agentDirectoryAtom: directory,
      agentEntryAtom,
      agentUnavailableAtom: () => Atom.make(false),
      scopeFor: () => null,
      suspendAgent: () => {},
      agentScopeAtom: Atom.family((id: EnvironmentId) =>
        Atom.make((get) => {
          const entry = get(agentEntryAtom(id));
          if (entry === null) return null;
          const controller = new AbortController();
          get.addFinalizer(() => controller.abort());
          return {
            userId: "one",
            environmentId: id,
            sessions: new Set<string>(),
            role: entry.agent.role,
            signal: controller.signal,
          };
        }),
      ),
      agentListAtom,
      refreshAgentDirectory: (registry) => refreshes.push(registry),
    },
    label: "test",
  });
  return { directory, access, refreshes, registry: AtomRegistry.make() };
}

const listed = (grants: ReadonlyArray<Grant> = ALL_GRANTS): ReadonlyArray<AgentEntry> => [
  { environmentId: AGENT, agent: { id: AGENT, grants } } as unknown as AgentEntry,
];

describe("agent access", () => {
  it("maps the grants the agent directory lists, pending until it is read", () => {
    const h = harness();
    expect(h.registry.get(h.access.agentAccessAtom(AGENT))).toMatchObject({
      canReadFiles: false,
      isPending: true,
    });
    h.registry.set(h.directory, AsyncResult.success(listed()));
    expect(h.registry.get(h.access.agentAccessAtom(AGENT))).toEqual({
      canReadFiles: true,
      canWriteFiles: true,
      canOperateThreads: true,
      canUseTerminal: true,
      canReadUsage: true,
      isPending: false,
      error: null,
    });
    h.registry.set(h.directory, AsyncResult.success(listed(["files:read", "sessions:send"])));
    expect(h.registry.get(h.access.agentAccessAtom(AGENT))).toMatchObject({
      canReadFiles: true,
      canWriteFiles: false,
      canOperateThreads: false,
      canReadUsage: false,
    });
  });

  it("takes an agent token's grants until the agents are read again", () => {
    const h = harness();
    h.registry.set(h.directory, AsyncResult.success(listed()));
    h.access.recordToken(h.registry, { agentIds: [AGENT] }, { grants: ["files:read"] });
    expect(h.registry.get(h.access.agentAccessAtom(AGENT))).toMatchObject({
      canReadFiles: true,
      canWriteFiles: false,
    });
    h.registry.set(h.directory, AsyncResult.success(listed()));
    expect(h.registry.get(h.access.agentAccessAtom(AGENT)).canWriteFiles).toBe(true);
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
    h.registry.set(h.directory, AsyncResult.success(listed()));
    const notFound = new Error("not found");
    const fetchToken = (scope: TokenScope): Promise<{ readonly grants: Array<Grant> }> =>
      "agentIds" in scope && scope.agentIds.includes(AGENT)
        ? Promise.resolve({ grants: ["files:read"] })
        : Promise.reject(notFound);
    const callback = h.access.tokenCallback({
      registry: h.registry,
      fetchToken,
      refusal: (cause) => (cause === notFound ? "not-found" : null),
    });
    await expect(callback({ agentIds: [AGENT] })).resolves.toEqual({ grants: ["files:read"] });
    expect(h.registry.get(h.access.agentAccessAtom(AGENT))).toMatchObject({
      canReadFiles: true,
      canWriteFiles: false,
      isPending: false,
    });
    await expect(callback({ sessionId: "ses_1" })).rejects.toThrow("not available");
    expect(h.refreshes).toEqual([]);
    await expect(callback({ agentIds: ["agt_gone"] })).rejects.toThrow("not available");
    const refused = h.access.tokenCallback({
      registry: h.registry,
      fetchToken: () => Promise.reject(notFound),
      refusal: () => "not-found",
    });
    await expect(refused({ agentIds: [AGENT] })).rejects.toBe(notFound);
    expect(h.refreshes).toEqual([h.registry]);
  });

  it("is an error while the agent's token is refused, and keeps the grants through other failures", async () => {
    const h = harness();
    h.registry.set(h.directory, AsyncResult.success(listed()));
    const refused = new Error("forbidden");
    let answer: "down" | "refused" | "ok" = "down";
    const callback = h.access.tokenCallback({
      registry: h.registry,
      fetchToken: () =>
        answer === "ok"
          ? Promise.resolve({ grants: ALL_GRANTS })
          : Promise.reject(answer === "refused" ? refused : new Error("down")),
      refusal: (cause) => (cause === refused ? "denied" : null),
    });
    await expect(callback({ agentIds: [AGENT] })).rejects.toThrow("down");
    expect(h.registry.get(h.access.agentAccessAtom(AGENT))).toMatchObject({
      canOperateThreads: true,
      error: null,
    });
    answer = "refused";
    await expect(callback({ agentIds: [AGENT] })).rejects.toBe(refused);
    expect(h.registry.get(h.access.agentAccessAtom(AGENT))).toMatchObject({
      canOperateThreads: false,
      isPending: false,
      error: "This agent is not available.",
    });
    answer = "ok";
    await callback({ agentIds: [AGENT] });
    expect(h.registry.get(h.access.agentAccessAtom(AGENT))).toMatchObject({
      canOperateThreads: true,
      error: null,
    });
  });

  it("rejects delayed token answers after the same agent is listed for a new user", async () => {
    const h = harness();
    h.registry.set(h.directory, AsyncResult.success(listed()));
    const answer = Promise.withResolvers<{ grants: Grant[] }>();
    const token = h.access.tokenCallback({
      registry: h.registry,
      fetchToken: () => answer.promise,
      refusal: () => null,
    });
    const pending = token({ agentIds: [AGENT] });
    h.registry.set(h.directory, AsyncResult.success(listed(["files:read"])));
    answer.resolve({ grants: ALL_GRANTS });
    await expect(pending).rejects.toThrow();
    expect(h.registry.get(h.access.agentAccessAtom(AGENT)).canOperateThreads).toBe(false);
  });

  it("answers T3 session lookups for listed agents only", () => {
    const h = harness();
    expect(h.registry.get(h.access.agentSessionStateAtom(AGENT))).toBeNull();
    h.registry.set(h.directory, AsyncResult.success(listed()));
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

it("tells a refused agent token from other failures by status", () => {
  expect([404, 401, 403, 500, 0].map((status) => agentTokenRefusal(status))).toEqual([
    "not-found",
    "denied",
    "denied",
    null,
    null,
  ]);
});
