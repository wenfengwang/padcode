import { PaddockError, type Session, type Thread } from "@paddockai/client";
import { describe, expect, it } from "@effect/vitest";

import {
  paddockSessionDeleted,
  paddockThreadNotFound,
  projectThreadContentPresentation,
  threadSyncStatusLabel,
} from "./threadContentPresentation";

describe("thread content presentation", () => {
  it("renders cached detail while its environment reconnects", () => {
    expect(
      projectThreadContentPresentation({
        hasDetail: true,
        detailError: null,
        detailDeleted: false,
        connectionState: "reconnecting",
      }),
    ).toEqual({ kind: "ready" });
  });

  it("explains uncached detail while disconnected instead of loading forever", () => {
    expect(
      projectThreadContentPresentation({
        hasDetail: false,
        detailError: null,
        detailDeleted: false,
        connectionState: "error",
      }),
    ).toEqual({
      kind: "unavailable",
      title: "Messages not cached",
      detail: "Reconnect to load the conversation.",
    });
  });

  it("shows a sync failure over cached messages instead of syncing forever", () => {
    expect(threadSyncStatusLabel("cached", "ready", true)).toBe("Could not sync messages");
    expect(threadSyncStatusLabel("cached", "ready", false)).toBe("Syncing messages…");
  });
});

describe("paddockSessionDeleted", () => {
  const notFound = new PaddockError({ status: 404, code: "not_found", message: "gone" });
  const unavailable = new PaddockError({ status: 503, code: "unavailable", message: "busy" });
  const session = {} as Session;

  it("counts a deleted connection, a session not found and a child thread not found", () => {
    const deleted = (input: Partial<Parameters<typeof paddockSessionDeleted>[0]>) =>
      paddockSessionDeleted({
        connection: "live",
        session: null,
        error: null,
        threadNotFound: false,
        ...input,
      });
    expect(deleted({ connection: "deleted", session })).toBe(true);
    expect(deleted({ error: notFound })).toBe(true);
    expect(deleted({ session, threadNotFound: true })).toBe(true);
    expect(deleted({ session, error: notFound })).toBe(false);
    expect(deleted({ error: unavailable })).toBe(false);
  });

  it("finds a child thread missing only when the session has no such thread and says so", () => {
    expect(paddockThreadNotFound(undefined, notFound)).toBe(true);
    expect(paddockThreadNotFound({} as Thread, notFound)).toBe(false);
    expect(paddockThreadNotFound(undefined, unavailable)).toBe(false);
  });
});
