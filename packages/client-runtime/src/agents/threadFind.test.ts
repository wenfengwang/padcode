import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { findInAgentThread } from "./threadFind.ts";

const row = (item: Record<string, unknown>) =>
  ({ item: { runId: "run_1", ...item } }) as unknown as OrchestrationV2ProjectedTurnItem;
const user = (messageId: string, text: string) =>
  row({ id: `item_${messageId}`, type: "user_message", messageId, text });
const reply = (messageId: string, text: string) =>
  row({ id: `item_${messageId}`, type: "assistant_message", messageId, text, streaming: false });

const items = [
  user("m1", "Deploy the **app** please"),
  row({ id: "tool_1", type: "command_execution", input: "app deploy app" }),
  reply("m2", "The app is deployed; the app works."),
  user("m3", "Thanks"),
];

describe("find in an agent thread", () => {
  it("counts matches in rendered message text, in timeline order, skipping other rows", () => {
    const result = findInAgentThread(items, { query: " APP ", complete: true });
    expect(result.totalMatches).toBe(3);
    expect(result.navigation).toEqual([
      { entryId: "m1", runId: "run_1", count: 1, startIndex: 0 },
      { entryId: "m2", runId: "run_1", count: 2, startIndex: 1 },
    ]);
    expect(result.match).toEqual({ entryId: "m1", runId: "run_1", occurrence: 0 });
    expect(result.complete).toBe(true);
  });

  it("starts at the first match at or after the viewport's position and steps with wrapping", () => {
    const start = { entryId: "m2", occurrence: 1 };
    expect(findInAgentThread(items, { query: "app", start, complete: true })).toMatchObject({
      activeIndex: 2,
      match: { entryId: "m2", occurrence: 1 },
    });
    expect(
      findInAgentThread(items, { query: "app", start, offset: 1, complete: true }),
    ).toMatchObject({ activeIndex: 0, match: { entryId: "m1", occurrence: 0 } });
    expect(
      findInAgentThread(items, {
        query: "app",
        start: { entryId: "m3", occurrence: 0 },
        complete: true,
      }).match,
    ).toEqual({ entryId: "m1", runId: "run_1", occurrence: 0 });
  });

  it("finds nothing without a match, and says when older history is still to be read", () => {
    expect(findInAgentThread(items, { query: "absent", complete: false })).toMatchObject({
      complete: false,
      totalMatches: 0,
      activeIndex: 0,
      match: null,
      navigation: [],
    });
  });
});
