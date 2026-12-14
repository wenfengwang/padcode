import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { PullRequestStatus } from "@t3tools/padcode-api/contract/github";
import { type Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  statuses: undefined as unknown as Atom.Writable<ReadonlyMap<string, PullRequestStatus>>,
  reads: 0,
}));

vi.mock("./github", async () => {
  const { Atom } = await import("effect/reactivity");
  fixture.statuses = Atom.make<ReadonlyMap<string, PullRequestStatus>>(new Map());
  return {
    pullRequestStatusesAtom: Atom.make((get) => {
      fixture.reads += 1;
      return get(fixture.statuses);
    }),
  };
});
vi.mock("./threads", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentThreadShells: { threadShellsAtom: Atom.make([]) } };
});
vi.mock("../lib/appState", () => ({ useAppActive: () => true }));

import { ThreadPrDemandContext } from "./thread-pr-demand";
import { type ThreadPrPresentation, useThreadPr } from "./use-thread-pr";

const thread = { id: "ses_1" } as unknown as EnvironmentThreadShell;

function status(overrides: Partial<PullRequestStatus> = {}): PullRequestStatus {
  return {
    sessionId: "ses_1",
    agentId: "agt_1",
    url: "https://github.com/acme/app/pull/12",
    repository: "acme/app",
    number: 12,
    title: "Fix the thing",
    state: "open",
    draft: false,
    headBranch: "fix",
    baseBranch: "main",
    checks: null,
    review: null,
    mergeable: "unknown",
    updatedAt: "2026-12-09T00:00:00.000Z",
    closedAt: null,
    syncedAt: "2026-12-09T00:00:00.000Z",
    ...overrides,
  };
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const unmounts: Array<() => void> = [];
afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
  fixture.reads = 0;
});

async function renderBadge(demand: boolean) {
  const registry = AtomRegistry.make();
  const seen: { current: ThreadPrPresentation | null } = { current: null };
  function Probe() {
    seen.current = useThreadPr(thread);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => {
    root.render(
      <RegistryContext value={registry}>
        <ThreadPrDemandContext value={demand}>
          <Probe />
        </ThreadPrDemandContext>
      </RegistryContext>,
    );
  });
  unmounts.push(() => act(() => root.unmount()));
  return { registry, seen };
}

it("reads no pull request statuses while the list has no demand", async () => {
  const { registry, seen } = await renderBadge(false);
  await act(async () => registry.set(fixture.statuses, new Map([["ses_1", status()]])));
  expect(fixture.reads).toBe(0);
  expect(seen.current).toBeNull();
});

it("presents the tracked pull request of the thread and follows its updates", async () => {
  const { registry, seen } = await renderBadge(true);
  expect(seen.current).toBeNull();
  await act(async () => registry.set(fixture.statuses, new Map([["ses_1", status()]])));
  expect(seen.current).toMatchObject({
    number: 12,
    state: "open",
    isDraft: false,
    url: "https://github.com/acme/app/pull/12",
  });
  await act(async () =>
    registry.set(fixture.statuses, new Map([["ses_1", status({ draft: true })]])),
  );
  expect(seen.current).toMatchObject({ state: "open", isDraft: true });
  await act(async () =>
    registry.set(fixture.statuses, new Map([["ses_1", status({ state: "merged" })]])),
  );
  expect(seen.current).toMatchObject({ state: "merged" });
  await act(async () => registry.set(fixture.statuses, new Map()));
  expect(seen.current).toBeNull();
});
