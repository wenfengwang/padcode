import { ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

vi.mock("./paddockClient", () => ({
  whenPaddockClient: () => new Promise(() => {}),
  readPaddockClient: () => ({}),
}));
vi.mock("./agents", () => ({ agentScopeAtom: vi.fn() }));
vi.mock("./sandboxActivity", () => ({ sandboxActivity: undefined }));

import { paddockTerminalLaunch } from "./terminal";

it("keeps only what Paddock opens a terminal with, so attach and reopen share one socket", () => {
  expect(
    paddockTerminalLaunch({
      threadId: ThreadId.make("ses_1"),
      terminalId: "term-1",
      cwd: "/home/user/workspace",
      worktreePath: null,
      cols: 80,
      rows: 24,
      stopOnSettle: false,
      restartIfNotRunning: true,
    }),
  ).toEqual({
    threadId: "ses_1",
    terminalId: "term-1",
    cwd: "/home/user/workspace",
    cols: 80,
    rows: 24,
  });
});
