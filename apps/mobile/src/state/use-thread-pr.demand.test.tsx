import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ThreadPullRequestLink, ThreadPullRequestSnapshot } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("./threads", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentThreadShells: { threadShellsAtom: Atom.make([]) } };
});
vi.mock("../lib/appState", () => ({ useAppActive: () => true }));

import { ThreadPrDemandContext } from "./thread-pr-demand";
import { type ThreadPrPresentation, useThreadPr } from "./use-thread-pr";

function snapshot(overrides: Partial<ThreadPullRequestSnapshot> = {}): ThreadPullRequestSnapshot {
  return {
    state: "open",
    title: "Fix the thing",
    headBranch: "fix",
    baseBranch: "main",
    isDraft: false,
    updatedAt: "2026-12-09T00:00:00.000Z",
    syncedAt: "2026-12-09T00:00:00.000Z",
    ...overrides,
  };
}

function threadWith(linkSnapshot: ThreadPullRequestSnapshot | null | undefined) {
  const pullRequests: ThreadPullRequestLink[] =
    linkSnapshot === undefined
      ? []
      : [
          {
            host: "github.com",
            repository: "acme/app",
            number: 12,
            url: "https://github.com/acme/app/pull/12",
            source: "manual",
            linkedAt: "2026-12-09T00:00:00.000Z",
            snapshot: linkSnapshot,
            stack: null,
          },
        ];
  return { id: "ses_1", pullRequests } as unknown as EnvironmentThreadShell;
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const unmounts: Array<() => void> = [];
afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
});

async function renderBadge(demand: boolean, initial: EnvironmentThreadShell) {
  const registry = AtomRegistry.make();
  const seen: { current: ThreadPrPresentation | null } = { current: null };
  function Probe(props: { readonly thread: EnvironmentThreadShell }) {
    seen.current = useThreadPr(props.thread);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const render = (thread: EnvironmentThreadShell) =>
    act(async () => {
      root.render(
        <RegistryContext value={registry}>
          <ThreadPrDemandContext value={demand}>
            <Probe thread={thread} />
          </ThreadPrDemandContext>
        </RegistryContext>,
      );
    });
  await render(initial);
  unmounts.push(() => act(() => root.unmount()));
  return { render, seen };
}

it("shows no badge while the list has no demand", async () => {
  const { seen } = await renderBadge(false, threadWith(snapshot()));
  expect(seen.current).toBeNull();
});

it("presents the thread's linked pull request from its tracked snapshot", async () => {
  const { render, seen } = await renderBadge(true, threadWith(snapshot()));
  expect(seen.current).toMatchObject({
    number: 12,
    state: "open",
    isDraft: false,
    url: "https://github.com/acme/app/pull/12",
  });
  await render(threadWith(snapshot({ isDraft: true })));
  expect(seen.current).toMatchObject({ state: "open", isDraft: true });
  await render(threadWith(snapshot({ state: "merged" })));
  expect(seen.current).toMatchObject({ state: "merged" });
  await render(threadWith(null));
  expect(seen.current).toBeNull();
  await render(threadWith(undefined));
  expect(seen.current).toBeNull();
});
