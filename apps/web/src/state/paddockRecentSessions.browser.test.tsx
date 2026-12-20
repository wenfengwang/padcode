import type { PaddockClient } from "@paddockai/client";
import { PaddockProvider, useLive } from "@paddockai/react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { PaddockRecentSessions, warmPaddockSession } from "./paddockRecentSessions";

vi.mock("./paddockSessions", async () => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make("available");
  return { agentSessionTargetAtom: () => allowed };
});

const STORE_CLOSED_MS = 1_200;

function fakeClient() {
  const watch = vi.fn((_sessionId: string) => ({
    close: () => {},
    reconnect: () => {},
    [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}) }),
  }));
  const client = {
    session: (sessionId: string) => ({ watch: () => watch(sessionId) }),
  } as unknown as PaddockClient;
  return {
    client,
    watches: (sessionId: string) => watch.mock.calls.filter(([id]) => id === sessionId).length,
  };
}

function OpenThread({ threadId }: { readonly threadId: string }) {
  useLive(threadId);
  return <p>{threadId}</p>;
}

function testRouter() {
  const root = createRootRoute({
    component: () => (
      <>
        <PaddockRecentSessions />
        <Outlet />
      </>
    ),
  });
  const index = createRoute({ getParentRoute: () => root, path: "/", component: () => null });
  const thread = createRoute({
    getParentRoute: () => root,
    path: "/$environmentId/$threadId",
    component: function ThreadRoute() {
      const { threadId } = thread.useParams();
      return <OpenThread key={threadId} threadId={threadId} />;
    },
  });
  return createRouter({
    routeTree: root.addChildren([index, thread]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
}

async function renderThreads() {
  const fake = fakeClient();
  const router = testRouter();
  await router.load();
  const screen = await render(
    <AppAtomRegistryProvider>
      <PaddockProvider client={fake.client}>
        <RouterProvider router={router} />
      </PaddockProvider>
    </AppAtomRegistryProvider>,
    { router: false },
  );
  const open = async (threadId: string) => {
    await act(() =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: "agt", threadId },
      }),
    );
    await expect.element(screen.getByText(threadId)).toBeVisible();
    await act(() => vi.advanceTimersByTime(STORE_CLOSED_MS));
  };
  return { screen, open, watches: fake.watches };
}

it("keeps a recently opened thread's watch open after leaving it", async () => {
  using _timers = fakeTimers();
  const { screen: rendered, open, watches } = await renderThreads();
  await using _screen = rendered;
  await open("ses_a");
  await open("ses_b");
  await open("ses_a");
  expect(watches("ses_a")).toBe(1);
  expect(watches("ses_b")).toBe(1);
});

it("closes the least recently opened thread beyond the five it keeps", async () => {
  using _timers = fakeTimers();
  const { screen: rendered, open, watches } = await renderThreads();
  await using _screen = rendered;
  for (const id of ["ses_1", "ses_2", "ses_3", "ses_4", "ses_5", "ses_6"]) await open(id);
  await open("ses_2");
  expect(watches("ses_2")).toBe(1);
  await open("ses_1");
  expect(watches("ses_1")).toBe(2);
});

it("holds a warmed session open until its last hold lets go, so opening it reuses the watch", async () => {
  using _timers = fakeTimers();
  const { screen: rendered, open, watches } = await renderThreads();
  await using _screen = rendered;
  const release = await act(() =>
    warmPaddockSession({
      environmentId: EnvironmentId.make("agt"),
      threadId: ThreadId.make("ses_warm"),
    }),
  );
  const second = await act(() =>
    warmPaddockSession({
      environmentId: EnvironmentId.make("agt"),
      threadId: ThreadId.make("ses_warm"),
    }),
  );
  expect(watches("ses_warm")).toBe(1);
  await act(() => release());
  await act(() => release());
  await act(() => vi.advanceTimersByTime(STORE_CLOSED_MS));
  await open("ses_warm");
  expect(watches("ses_warm")).toBe(1);
  await act(() => second());
});
