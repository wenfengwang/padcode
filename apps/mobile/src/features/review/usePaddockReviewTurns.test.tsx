import { PaddockError } from "@paddockai/client";
import { paddockTurnChanges } from "@t3tools/client-runtime/paddock-turn-changes";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import { usePaddockReviewTurns } from "./usePaddockReviewTurns";

const harness = vi.hoisted(() => ({
  session: null as { readonly cwd: string } | null,
  connection: "live" as string,
  error: null as Error | null,
  reconnect: () => {},
  timeline: {
    loading: true,
    error: null as string | null,
    notFound: false,
    loadMore: async () => {},
  },
  timelineThreadIds: [] as Array<string | undefined>,
}));
const changes = paddockTurnChanges(null);

vi.mock("@paddockai/react", () => ({
  useSession: () => ({
    session: harness.session,
    connection: harness.connection,
    error: harness.error,
    reconnect: harness.reconnect,
  }),
}));
vi.mock("../../state/paddockThread", () => ({
  usePaddockThreadTimeline: (threadId: string | undefined) => {
    harness.timelineThreadIds.push(threadId);
    return { ...harness.timeline, visibleTurnItems: [], sources: null };
  },
  usePaddockTurnChanges: () => changes,
}));

function renderReview(childThreadId?: string) {
  let result: ReturnType<typeof usePaddockReviewTurns> | undefined;
  function Consumer() {
    result = usePaddockReviewTurns(childThreadId);
    return null;
  }
  renderToStaticMarkup(<Consumer />);
  return result!;
}

function loadSession(cwd: string) {
  harness.session = { cwd };
  harness.timeline = { ...harness.timeline, loading: false };
}

beforeEach(() => {
  harness.session = null;
  harness.connection = "live";
  harness.error = null;
  harness.reconnect = () => {};
  harness.timeline = { loading: true, error: null, notFound: false, loadMore: async () => {} };
  harness.timelineThreadIds = [];
});

it("reviews a child thread in its session's folder", () => {
  loadSession("/home/user/workspace/project");

  const { cwd, turns } = renderReview("thread-2");

  expect(cwd).toBe("/home/user/workspace/project");
  expect(turns).toMatchObject({ changes, isLoading: false, error: null, retry: null });
  expect(harness.timelineThreadIds).toEqual(["thread-2"]);
});

it("loads until the session and its timeline arrive", () => {
  harness.connection = "connecting";
  expect(renderReview()).toMatchObject({ cwd: null, turns: { isLoading: true, error: null } });

  harness.session = { cwd: "project" };
  harness.connection = "live";
  expect(renderReview()).toMatchObject({
    cwd: "/home/user/workspace/project",
    turns: { isLoading: true },
  });
});

it("reports a deleted session, a lost connection and a timeline error", () => {
  harness.error = new PaddockError({ status: 404, code: "not_found", message: "gone" });
  expect(renderReview().turns).toMatchObject({
    isLoading: false,
    error: "This session was deleted or is no longer available.",
  });

  harness.error = null;
  harness.connection = "error";
  harness.reconnect = vi.fn();
  expect(renderReview().turns).toMatchObject({
    isLoading: false,
    error: "Reconnect to load the conversation.",
    retry: harness.reconnect,
  });

  harness.session = { cwd: "project" };
  harness.connection = "live";
  harness.timeline = { ...harness.timeline, error: "service unavailable" };
  expect(renderReview("thread-2").turns).toMatchObject({
    isLoading: false,
    error: "service unavailable",
  });
});

it("reports a child thread its session no longer has as deleted, as its thread page does", () => {
  harness.session = { cwd: "project" };
  harness.timeline = { ...harness.timeline, error: "thread not found", notFound: true };

  expect(renderReview("thread-2").turns).toMatchObject({
    isLoading: false,
    error: "This session was deleted or is no longer available.",
  });
});

it("retries a child thread's failed first load on a live connection", () => {
  const loadMore = vi.fn(async () => {});
  harness.session = { cwd: "project" };
  harness.timeline = { ...harness.timeline, error: "service unavailable", loadMore };

  renderReview("thread-2").turns.retry?.();

  expect(loadMore).toHaveBeenCalledOnce();
});

it("lets a missing pick retry a failed history page without failing the other turns", async () => {
  loadSession("project");
  const loadMore = vi.fn(async () => {});
  harness.timeline = { ...harness.timeline, error: "could not load older messages", loadMore };

  const { turns } = renderReview();
  expect(turns).toMatchObject({
    isLoading: false,
    error: null,
    retry: null,
    historyError: "could not load older messages",
  });
  expect(loadMore).not.toHaveBeenCalled();
  await turns.loadMore();
  expect(loadMore).toHaveBeenCalledOnce();
});

it("reports a session deleted while its review is open, with its turns still loaded", () => {
  loadSession("project");
  harness.connection = "deleted";

  expect(renderReview().turns).toMatchObject({
    isLoading: false,
    error: "This session was deleted or is no longer available.",
    retry: null,
  });
});
