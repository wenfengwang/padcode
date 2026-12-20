import { ThreadId, EnvironmentId } from "@t3tools/contracts";
import { RegistryContext } from "@effect/atom-react";
import type { PaddockClient } from "@paddockai/client";
import { PaddockProvider, useLive } from "@paddockai/react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "./atom-registry";
import { padcodeAuthAtom } from "./padcodeAuthState";
import { openRecentPaddockSession, PaddockRecentSessions } from "./paddockRecentSessions";

const appState = vi.hoisted(() => ({
  memoryWarning: new Set<() => void>(),
  change: new Set<(state: string) => void>(),
}));

vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: (event: string, listener: (state: string) => void) => {
      const listeners = event === "memoryWarning" ? appState.memoryWarning : appState.change;
      listeners.add(listener as never);
      return { remove: () => listeners.delete(listener as never) };
    },
  },
}));

vi.mock("./paddockSessions", async () => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make("available");
  return { agentSessionTargetAtom: () => allowed };
});

const STORE_CLOSED_MS = 1_200;

function OpenThread({ threadId }: { readonly threadId: string }) {
  useLive(threadId);
  return null;
}

let root: ReturnType<typeof createRoot>;
let users = 0;
let userId: string;
let watch: ReturnType<typeof vi.fn<(sessionId: string) => unknown>>;
let reconnects: string[];
let failing: Set<string>;
let client: PaddockClient;

const watches = (sessionId: string) => watch.mock.calls.filter(([id]) => id === sessionId).length;

function show(threadId: string) {
  act(() =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <PaddockProvider client={client}>
          <PaddockRecentSessions userId={userId} />
          <OpenThread key={threadId} threadId={threadId} />
        </PaddockProvider>
      </RegistryContext.Provider>,
    ),
  );
}

function open(threadId: string) {
  openRecentPaddockSession({
    environmentId: EnvironmentId.make("agt"),
    threadId: ThreadId.make(threadId),
  });
  show(threadId);
  act(() => vi.advanceTimersByTime(STORE_CLOSED_MS));
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  userId = `usr_${++users}`;
  appAtomRegistry.set(padcodeAuthAtom, { status: "signedIn", me: { userId } as never });
  reconnects = [];
  failing = new Set();
  watch = vi.fn((sessionId: string) => ({
    close: () => {},
    reconnect: () => reconnects.push(sessionId),
    [Symbol.asyncIterator]: () => ({
      next: () =>
        failing.has(sessionId)
          ? Promise.reject(new Error("not found"))
          : new Promise<never>(() => {}),
    }),
  }));
  client = {
    session: (sessionId: string) => ({ watch: () => watch(sessionId) }),
  } as unknown as PaddockClient;
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

it("keeps a recently opened thread's watch open after leaving it", () => {
  open("ses_a");
  open("ses_b");
  open("ses_a");
  expect(watches("ses_a")).toBe(1);
  expect(watches("ses_b")).toBe(1);
});

it("holds a child thread's session and opens a thread tapped before its screen shows", () => {
  openRecentPaddockSession({
    environmentId: EnvironmentId.make("agt"),
    threadId: ThreadId.make("ses_c"),
  });
  show("ses_b");
  act(() => vi.advanceTimersByTime(STORE_CLOSED_MS));
  expect(watches("ses_c")).toBe(1);
  open("ses_c~thr_1");
  open("ses_c");
  expect(watches("ses_c")).toBe(1);
});

it("closes the least recently opened thread beyond the five it keeps", () => {
  for (const id of ["ses_1", "ses_2", "ses_3", "ses_4", "ses_5", "ses_6"]) open(id);
  open("ses_2");
  expect(watches("ses_2")).toBe(1);
  open("ses_1");
  expect(watches("ses_1")).toBe(2);
});

it("keeps only the thread opened last on a memory warning", () => {
  open("ses_a");
  open("ses_b");
  open("ses_c");
  act(() => {
    for (const listener of appState.memoryWarning) listener();
  });
  act(() => vi.advanceTimersByTime(STORE_CLOSED_MS));
  open("ses_b");
  open("ses_c");
  expect(watches("ses_b")).toBe(2);
  expect(watches("ses_c")).toBe(1);
});

it("lets a session whose watch failed go, so the next visit opens it afresh", async () => {
  failing.add("ses_gone");
  open("ses_gone");
  await act(async () => {});
  failing.delete("ses_gone");
  open("ses_b");
  open("ses_gone");
  expect(watches("ses_gone")).toBe(2);
});

it("reconnects the held watches when the app comes back from the background", () => {
  open("ses_a");
  open("ses_b");
  act(() => {
    for (const listener of appState.change) listener("background");
  });
  act(() => {
    for (const listener of appState.change) listener("active");
  });
  expect(reconnects.toSorted()).toEqual(["ses_a", "ses_b"]);
});
