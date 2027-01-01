import { createAgentClient } from "@t3tools/client-runtime/agents/client";
import { createAgentDirectory, type AgentEntry } from "@t3tools/client-runtime/agents/directory";
import { createAgentSessionLists } from "@t3tools/client-runtime/agents/session-lists";
import { createPaddockSandboxActivity } from "@t3tools/client-runtime/state/paddock-sandbox";
import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  createAgent,
  fetchAgents,
  fetchMe,
  fetchPaddockToken,
  fetchQueuedAttachment,
  fetchSettings,
  fetchVoiceConfig,
  signAgentFileUrl,
  signGitHubMediaUrl,
} from "./padcodeApi";

const AGENT = EnvironmentId.make("agt_one");
const SCOPE = { agentIds: [AGENT] };
/** The Paddock SDK gives a connection up after this long, its credential included. */
const SDK_IDLE_MS = 45_000;

const fetchMock = vi.fn<typeof fetch>();
const never = () => new Promise<Response>(() => {});

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("EXPO_PUBLIC_PADCODE_API_URL", "https://api.padcode.test");
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const outcome = (call: Promise<unknown>) => {
  const seen = { state: "pending", error: null as unknown };
  call.then(
    () => (seen.state = "resolved"),
    (error: unknown) => {
      seen.state = "rejected";
      seen.error = error;
    },
  );
  return seen;
};

it.each([
  ["the agent token", () => fetchPaddockToken(SCOPE)],
  ["the agents", fetchAgents],
  ["the account", fetchMe],
  ["the settings", fetchSettings],
  ["a signed file URL", () => signAgentFileUrl(AGENT, { path: "/a.txt" })],
  ["a signed media URL", () => signGitHubMediaUrl({ url: "https://github.test/a.png" })],
])("gives up reading %s when fetch never settles, before the SDK does", async (_name, read) => {
  fetchMock.mockImplementation(never);
  const result = outcome(read());
  await vi.advanceTimersByTimeAsync(20_000);
  expect(result.state).toBe("pending");
  await vi.advanceTimersByTimeAsync(SDK_IDLE_MS - 20_000 - 1);
  expect(result).toMatchObject({
    state: "rejected",
    error: { _tag: "PadcodeApiError", status: 0, code: "network_error" },
  });
  expect(fetchMock.mock.lastCall![1]?.signal?.aborted).toBe(true);
});

it("gives up a read whose body never ends", async () => {
  fetchMock.mockResolvedValue(new Response(new ReadableStream({ start() {} })));
  const result = outcome(fetchAgents());
  await vi.advanceTimersByTimeAsync(SDK_IDLE_MS - 1);
  expect(result.state).toBe("rejected");
});

it("still ends a read when its caller aborts", async () => {
  fetchMock.mockImplementation(never);
  const caller = new AbortController();
  const result = outcome(fetchVoiceConfig(caller.signal));
  caller.abort(new Error("left the screen"));
  await vi.advanceTimersByTimeAsync(0);
  expect(result).toMatchObject({ state: "rejected", error: { message: "left the screen" } });
  expect(fetchMock.mock.lastCall![1]?.signal?.aborted).toBe(true);
});

it("leaves no timer behind once a read is answered", async () => {
  fetchMock.mockResolvedValue(Response.json({ data: [], unavailableAgentIds: [] }));
  await fetchAgents();
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("puts no deadline on a write or a download", async () => {
  fetchMock.mockImplementation(never);
  const write = outcome(createAgent("work", "gke"));
  const download = outcome(fetchQueuedAttachment("ses_1", "msg_1", 0));
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect([write.state, download.state]).toEqual(["pending", "pending"]);
});

it("reads the agents again after one listing never settled", async () => {
  const agent = {
    id: AGENT,
    role: "owner",
    grants: [],
    metadata: { name: "work" },
    sandbox: { state: "awake" },
  };
  fetchMock.mockImplementationOnce(never);
  fetchMock.mockImplementation(async () =>
    Response.json({ data: [agent], unavailableAgentIds: [] }),
  );
  const directory = createAgentDirectory({
    label: "test",
    sandbox: createPaddockSandboxActivity({ readAgents: fetchAgents }),
    toError: String,
  });
  const registry = AtomRegistry.make();
  registry.mount(directory.agentDirectoryAtom);
  for (let foreground = 0; foreground < 5; foreground += 1) {
    await vi.advanceTimersByTimeAsync(10_000);
    directory.refreshAgentDirectory(registry);
  }
  await vi.advanceTimersByTimeAsync(0);
  expect(AsyncResult.isSuccess(registry.get(directory.agentDirectoryAtom))).toBe(true);
  registry.dispose();
});

it("resumes a session list whose token request never settled, without restarting the app", async () => {
  let hangs = false;
  let tokens = 0;
  let watches = 0;
  fetchMock.mockImplementation(async () => {
    tokens += 1;
    if (hangs) return never();
    return Response.json({
      token: `token-${tokens}`,
      author: { id: "user" },
      agents: [AGENT],
      session: null,
      grants: [],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
  });
  const synced = new TextEncoder().encode('id: c1\nevent: synced\ndata: {"hasMore":false}\n\n');
  const watch = async (_url: unknown, init?: RequestInit) => {
    watches += 1;
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(synced);
          const beat = setInterval(
            () => controller.enqueue(new TextEncoder().encode(": beat\n\n")),
            15_000,
          );
          init?.signal?.addEventListener("abort", () => {
            clearInterval(beat);
            controller.error(init.signal?.reason);
          });
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  };
  const scope = {
    userId: "user",
    environmentId: AGENT,
    sessions: new Set<string>(),
    role: "owner" as const,
    signal: new AbortController().signal,
  };
  const client = createAgentClient({
    baseUrl: "https://paddock.test",
    userId: "user",
    token: fetchPaddockToken,
    scopeFor: () => scope,
    fetch: watch as typeof fetch,
  });
  const lists = createAgentSessionLists({
    client: () => client,
    directory: {
      agentListAtom: Atom.make({
        isReady: true,
        entries: new Map([[AGENT, { enabled: true }]]),
      }),
      agentEntryAtom: () => Atom.make({ displayName: "work" } as AgentEntry | null),
      agentScopeAtom: () => Atom.make(scope),
      agentUnavailableAtom: () => Atom.make(false),
    },
    onSessions: () => {},
    sandbox: { observe: () => {} },
    label: "test",
  });
  const registry = AtomRegistry.make();
  registry.mount(lists.agentSessionListsAtom);
  const read = () => registry.get(lists.agentSessionListAtom(AGENT)).read.state;
  await vi.advanceTimersByTimeAsync(60_000);
  expect({ read: read(), watches, tokens }).toEqual({ read: "read", watches: 1, tokens: 1 });

  await vi.advanceTimersByTimeAsync(2 * 3_600_000);
  hangs = true;
  const before = { watches, tokens };
  lists.reconnectAgentSessionLists();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(tokens).toBe(before.tokens + 1);
  expect(read()).toBe("read");
  hangs = false;
  lists.reconnectAgentSessionLists();
  await vi.advanceTimersByTimeAsync(6_000);
  expect(read()).toBe("failed");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(watches).toBeGreaterThan(before.watches);
  expect(read()).toBe("read");

  for (let foreground = 0; foreground < 5; foreground += 1) {
    const last = watches;
    lists.reconnectAgentSessionLists();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(watches).toBeGreaterThan(last);
    expect(read()).toBe("read");
  }
  registry.dispose();
});
