import { paddockChildThreadId } from "@t3tools/client-runtime/paddock-child-threads";
import { paddockTurnChanges } from "@t3tools/client-runtime/paddock-turn-changes";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import { ReviewSheetRoute } from "./ReviewSheetRoute";

const harness = vi.hoisted(() => ({
  isAgent: null as unknown,
  agentList: null as unknown,
  scopes: [] as string[],
  childThreadIds: [] as Array<string | undefined>,
  loading: 0,
  sheets: [] as Array<{ readonly cwd: string | null; readonly paddockTurns: unknown }>,
}));
const turns = {
  changes: paddockTurnChanges([], null),
  isLoading: false,
  error: null,
  reconnect: null,
};

vi.mock("@paddockai/react", () => ({
  SessionScope: ({ sessionId, children }: { sessionId: string; children: ReactNode }) => {
    harness.scopes.push(sessionId);
    return children;
  },
}));
vi.mock("../../state/agents", () => ({
  get agentListAtom() {
    return harness.agentList;
  },
  isAgentAtom: () => harness.isAgent,
}));
vi.mock("../../components/LoadingScreen", () => ({
  LoadingScreen: () => {
    harness.loading += 1;
    return null;
  },
}));
vi.mock("./usePaddockReviewTurns", () => ({
  usePaddockReviewTurns: (childThreadId: string | undefined) => {
    harness.childThreadIds.push(childThreadId);
    return { cwd: "/home/user/workspace/project", turns, sources: null };
  },
}));
vi.mock("./ReviewSheet", () => ({
  ReviewSheet: (props: (typeof harness.sheets)[number]) => {
    harness.sheets.push({ cwd: props.cwd, paddockTurns: props.paddockTurns });
    return null;
  },
}));

function renderRoute(isAgent: boolean | null, threadId: string) {
  harness.isAgent = Atom.make(isAgent === true);
  harness.agentList = Atom.make({ isReady: isAgent !== null, entries: new Map() });
  renderToStaticMarkup(
    <ReviewSheetRoute
      route={{
        params: { environmentId: EnvironmentId.make("agent"), threadId: ThreadId.make(threadId) },
      }}
    />,
  );
}

beforeEach(() => {
  harness.scopes = [];
  harness.childThreadIds = [];
  harness.loading = 0;
  harness.sheets = [];
});

it("shows only a loading screen until the agents are read, so no review query starts", () => {
  renderRoute(null, "session");

  expect(harness.loading).toBe(1);
  expect(harness.sheets).toEqual([]);
  expect(harness.scopes).toEqual([]);
});

it("reviews a child thread in its session, with the session's folder for every section", () => {
  renderRoute(true, paddockChildThreadId({ sessionId: "session", threadId: "thread-2" }));

  expect(harness.scopes).toEqual(["session"]);
  expect(harness.childThreadIds).toEqual(["thread-2"]);
  expect(harness.sheets).toEqual([{ cwd: "/home/user/workspace/project", paddockTurns: turns }]);
});

it("reviews a thread outside the agents with no folder and no Paddock turns", () => {
  renderRoute(false, "thread");

  expect(harness.scopes).toEqual([]);
  expect(harness.sheets).toEqual([{ cwd: null, paddockTurns: null }]);
});
