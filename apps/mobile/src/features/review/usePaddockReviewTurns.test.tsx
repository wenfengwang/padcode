import { PaddockError } from "@paddockai/client";
import { paddockTurnChanges } from "@t3tools/client-runtime/paddock-turn-changes";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import { usePaddockReviewTurns } from "./usePaddockReviewTurns";

const harness = vi.hoisted(() => ({
  session: null as { readonly cwd: string } | null,
  connection: "live" as string,
  error: null as Error | null,
  timeline: { loading: false, error: null as string | null },
  timelineThreadIds: [] as Array<string | undefined>,
}));
const changes = paddockTurnChanges([], null);

vi.mock("@paddockai/react", () => ({
  useSession: () => ({
    session: harness.session,
    connection: harness.connection,
    error: harness.error,
  }),
}));
vi.mock("../../state/paddockThread", () => ({
  usePaddockThreadTimeline: (threadId: string | undefined) => {
    harness.timelineThreadIds.push(threadId);
    return { ...harness.timeline, visibleTurnItems: [], sources: null };
  },
  usePaddockTurnChanges: () => changes,
}));

function renderTurns(childThreadId?: string) {
  let result: ReturnType<typeof usePaddockReviewTurns> | undefined;
  function Consumer() {
    result = usePaddockReviewTurns(childThreadId);
    return null;
  }
  renderToStaticMarkup(<Consumer />);
  return result!.turns;
}

beforeEach(() => {
  harness.session = null;
  harness.connection = "live";
  harness.error = null;
  harness.timeline = { loading: false, error: null };
  harness.timelineThreadIds = [];
});

it("names a child thread's files from its session's folder", () => {
  harness.session = { cwd: "/home/user/workspace/project" };

  expect(renderTurns("thread-2")).toEqual({
    changes,
    workspaceRoot: "/home/user/workspace/project",
    isLoading: false,
    error: null,
  });
  expect(harness.timelineThreadIds).toEqual(["thread-2"]);
});

it("loads until the session and its timeline arrive", () => {
  harness.connection = "connecting";
  expect(renderTurns()).toMatchObject({ workspaceRoot: null, isLoading: true, error: null });

  harness.session = { cwd: "project" };
  harness.connection = "live";
  harness.timeline = { loading: true, error: null };
  expect(renderTurns()).toMatchObject({
    workspaceRoot: "/home/user/workspace/project",
    isLoading: true,
  });
});

it("reports a deleted session, a lost connection and a timeline error", () => {
  harness.error = new PaddockError({ status: 404, code: "not_found", message: "gone" });
  expect(renderTurns()).toMatchObject({ isLoading: false, error: "This thread was deleted." });

  harness.error = null;
  harness.connection = "error";
  expect(renderTurns()).toMatchObject({ isLoading: false, error: "Connection lost" });

  harness.session = { cwd: "project" };
  harness.connection = "live";
  harness.timeline = { loading: false, error: "thread not found" };
  expect(renderTurns("thread-2")).toMatchObject({ isLoading: false, error: "thread not found" });
});
