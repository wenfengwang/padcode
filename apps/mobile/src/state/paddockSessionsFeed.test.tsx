import { RegistryContext } from "@effect/atom-react";
import { PaddockClient, type Session } from "@paddockai/client";
import { PaddockProvider } from "@paddockai/react";
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const AGENT = EnvironmentId.make("agt_paged");

vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
}));
vi.mock("./agents", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    agentDirectoryAtom: Atom.make(AsyncResult.success([{ environmentId: "agt_paged" }])),
  };
});
vi.mock("./paddockSessions", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    agentSessionsAtom: Atom.family((_id: string) =>
      Atom.make<ReadonlyArray<Session> | null>(null).pipe(Atom.keepAlive),
    ),
    agentSessionsPagedAtom: Atom.family((_id: string) => Atom.make(false).pipe(Atom.keepAlive)),
    agentSessionsErrorAtom: Atom.family((_id: string) =>
      Atom.make<string | null>(null).pipe(Atom.keepAlive),
    ),
    paddockQuestionTimes: { read: () => undefined },
  };
});

import { appAtomRegistry } from "./atom-registry";
import {
  agentSessionsAtom,
  agentSessionsErrorAtom,
  agentSessionsPagedAtom,
} from "./paddockSessions";
import { PaddockSessionsFeed } from "./paddockSessionsFeed";

const PAGE = 50;

function pagedClient(pages: number, failFirst = false) {
  const all = Array.from(
    { length: pages * PAGE },
    (_, index) =>
      ({
        id: `ses_${String(100_000 - index)}`,
        createdAt: new Date(Date.UTC(2026, 11, 15) - index * 1_000).toISOString(),
        summary: {},
      }) as unknown as Session,
  );
  const reads = { count: 0 };
  const real = new PaddockClient({
    baseUrl: "http://paddock.invalid",
    token: async () => ({ token: "t", expiresAt: "2099-01-01T00:00:00.000Z" }) as never,
  });
  const client = {
    agent: (id: string) => {
      const handle = real.agent(id);
      Object.assign(handle.sessions, {
        list: async ({ cursor }: { readonly cursor?: string | null }) => {
          reads.count += 1;
          if (failFirst) throw new Error("Paddock is unavailable");
          const start = cursor ? Number(cursor) : 0;
          const end = start + PAGE;
          return {
            data: all.slice(start, end),
            nextCursor: end < all.length ? String(end) : null,
            watchCursor: "w",
          };
        },
        watch: () => ({
          close: () => undefined,
          reconnect: () => undefined,
          [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => undefined) }),
        }),
      });
      return handle;
    },
  } as unknown as PaddockClient;
  return { client, reads };
}

it("pages an agent's session list to its end, past the second page", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const { client, reads } = pagedClient(5);
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <PaddockProvider client={client}>
          <PaddockSessionsFeed />
        </PaddockProvider>
      </RegistryContext.Provider>,
    ),
  );
  await vi.waitFor(() => expect(appAtomRegistry.get(agentSessionsPagedAtom(AGENT))).toBe(true));
  expect(appAtomRegistry.get(agentSessionsAtom(AGENT))).toHaveLength(5 * PAGE);
  expect(reads.count).toBe(5);
  act(() => root.unmount());
});

it("does not call a list whose first page failed read in full", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  appAtomRegistry.set(agentSessionsPagedAtom(AGENT), false);
  const { client } = pagedClient(1, true);
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <PaddockProvider client={client}>
          <PaddockSessionsFeed />
        </PaddockProvider>
      </RegistryContext.Provider>,
    ),
  );
  await vi.waitFor(() => expect(appAtomRegistry.get(agentSessionsErrorAtom(AGENT))).not.toBeNull());
  expect(appAtomRegistry.get(agentSessionsPagedAtom(AGENT))).toBe(false);
  expect(appAtomRegistry.get(agentSessionsAtom(AGENT))).toBeNull();
  act(() => root.unmount());
});
