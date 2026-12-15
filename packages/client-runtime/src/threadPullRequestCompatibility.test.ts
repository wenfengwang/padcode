import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import {
  canStartThreadPullRequestWatch,
  threadPullRequestLinkMode,
} from "./threadPullRequestCompatibility.ts";

const threadId = ThreadId.make("thread");

describe("thread pull request capability negotiation", () => {
  it("links nothing before the server config loads, or where linking is off", () => {
    expect(threadPullRequestLinkMode(undefined)).toBe("unsupported");
    expect(
      threadPullRequestLinkMode({ repositoryIdentity: true, threadPullRequestLinking: false }),
    ).toBe("unsupported");
    expect(
      threadPullRequestLinkMode({ repositoryIdentity: true, threadPullRequestLinking: true }),
    ).toBe("multiple");
  });

  it("offers a new watch only where the server accepts one", () => {
    const active = {
      archivedAt: null,
      settledAt: null,
      settledOverride: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    } as const;
    expect(canStartThreadPullRequestWatch(active)).toBe(true);
    expect(canStartThreadPullRequestWatch({ ...active, settledOverride: "active" })).toBe(true);
    expect(canStartThreadPullRequestWatch({ ...active, settledOverride: "settled" })).toBe(false);
    expect(canStartThreadPullRequestWatch({ ...active, settledAt: "2026-01-01T00:00:00Z" })).toBe(
      false,
    );
    expect(canStartThreadPullRequestWatch({ ...active, archivedAt: "2026-01-01T00:00:00Z" })).toBe(
      false,
    );
    expect(
      canStartThreadPullRequestWatch({
        ...active,
        lineage: { ...active.lineage, relationshipToParent: "subagent" },
      }),
    ).toBe(false);
  });
});
