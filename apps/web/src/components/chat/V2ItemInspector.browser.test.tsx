import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { FetchedToolOutput } from "./V2ItemInspector";

const detail = vi.hoisted(() => ({
  current: { data: undefined as unknown, isPending: false, error: null as string | null },
}));
vi.mock(import("~/state/queries"), async (original) => ({
  ...(await original()),
  useTurnItemDetail: () => detail.current as never,
}));

const projectedItem = {
  sourceThreadId: ThreadId.make("ses_1"),
  sourceItemId: TurnItemId.make("itm_1"),
  item: {
    type: "dynamic_tool",
    status: "completed",
    startedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-12-15T10:00:00.000Z"),
    toolName: "mcp__playwright__browser_snapshot",
    input: {},
    output: null,
    outputOmitted: true,
  },
} as never;

it("says a tool's output is gone without calling it a load failure", async () => {
  detail.current = { data: { item: null }, isPending: false, error: null };
  await using screen = await render(
    <FetchedToolOutput projectedItem={projectedItem} environmentId={EnvironmentId.make("agt_1")} />,
  );
  await expect.element(screen.getByText("Output is no longer available.")).toBeVisible();
  expect(screen.container.textContent).not.toContain("Couldn't load output");
});
