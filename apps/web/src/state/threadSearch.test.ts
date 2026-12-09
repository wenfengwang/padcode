import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { SessionSearchResult } from "../padcodeApi";
import { threadSearchMatches } from "./threadSearch";

const hit = (kind: "title" | "user" | "assistant", messageId: string | null, quality = 1) => ({
  kind,
  messageId,
  quality,
  snippet: `${kind} redirect`,
  ranges: [[kind.length + 1, kind.length + 9]] as const,
  at: "2026-12-09T10:00:00.000000Z",
});

const result: SessionSearchResult = {
  sessions: [
    {
      agentId: "agt_one",
      sessionId: "ses_titled",
      title: "Redirect bug",
      score: 1.25,
      latestAt: "2026-12-09T10:00:00.000000Z",
      hitCount: 3,
      hits: [hit("title", null, 1.25), hit("assistant", "msg_a", 0.8), hit("user", "msg_u", 0.3)],
    },
    {
      agentId: "agt_one",
      sessionId: "ses_title_only",
      title: "Redirect notes",
      score: 1.25,
      latestAt: "2026-12-09T09:00:00.000000Z",
      hitCount: 1,
      hits: [hit("title", null, 1.25)],
    },
    {
      agentId: "agt_other",
      sessionId: "ses_elsewhere",
      title: null,
      score: 1,
      latestAt: "2026-12-09T08:00:00.000000Z",
      hitCount: 1,
      hits: [hit("user", "msg_x")],
    },
  ],
  nextCursor: null,
};

describe("threadSearchMatches", () => {
  it("maps each session of the given agents to its best message hit", () => {
    expect(threadSearchMatches(result, [EnvironmentId.make("agt_one")])).toEqual([
      {
        environmentId: "agt_one",
        threadId: "ses_titled",
        source: "assistant",
        snippet: "assistant redirect",
        messageCreatedAt: "2026-12-09T10:00:00.000000Z",
        quality: 0.8,
        hits: 3,
        messageId: "msg_a",
      },
    ]);
  });

  it("keeps the API order across agents", () => {
    const matches = threadSearchMatches(result, [
      EnvironmentId.make("agt_other"),
      EnvironmentId.make("agt_one"),
    ]);
    expect(matches.map((match) => match.threadId)).toEqual(["ses_titled", "ses_elsewhere"]);
  });
});
