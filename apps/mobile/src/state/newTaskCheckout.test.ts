import { PaddockConnectionError, PaddockError } from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const list = vi.fn();
const discarded: Array<unknown> = [];

vi.mock("./paddockClient", () => ({
  whenPaddockClient: () => new Promise(() => {}),

  readPaddockClient: () => ({ agent: () => ({ sessions: { list } }) }),
}));
vi.mock("./vcs", () => ({
  vcsEnvironment: {
    discardSessionWorktree: {
      label: "test:discard-session-worktree",
      run: (_registry: unknown, target: unknown) =>
        Effect.sync(() => {
          discarded.push(target);
        }),
    },
  },
}));

const { settleFailedNewTask } = await import("./newTaskCheckout");

const environmentId = EnvironmentId.make("agt_1");
const checkout = {
  session: { cwd: ".worktrees/app/t3-1-0", metadata: {} },
  createdWorktree: {
    folder: "/home/user/workspace/app",
    path: "/home/user/workspace/.worktrees/app/t3-1-0",
    branch: "t3/00000001",
  },
};
const refused = new PaddockError({
  status: 400,
  code: "invalid_request",
  message: "bad",
  reason: null,
});

describe("settleFailedNewTask", () => {
  beforeEach(() => {
    list.mockReset();
    discarded.length = 0;
  });

  it("takes a session with the create's externalId as the create that landed", async () => {
    list.mockResolvedValue({
      data: [
        { id: "ses_2", externalId: "other" },
        { id: "ses_1", externalId: "msg-1" },
      ],
    });
    expect(await settleFailedNewTask(environmentId, checkout, "msg-1", refused)).toBe("ses_1");
    expect(discarded).toEqual([]);
  });

  it("gives up the worktree it made only when Paddock refused the create and no session has it", async () => {
    list.mockResolvedValue({ data: [] });
    expect(await settleFailedNewTask(environmentId, checkout, "msg-1", refused)).toBeNull();
    await vi.waitFor(() =>
      expect(discarded).toEqual([
        {
          environmentId,
          input: {
            cwd: "/home/user/workspace/app",
            path: "/home/user/workspace/.worktrees/app/t3-1-0",
            branch: "t3/00000001",
          },
        },
      ]),
    );
  });

  it("keeps the worktree when the create may still land or the sessions cannot be read", async () => {
    list.mockResolvedValue({ data: [] });
    const inProgress = new PaddockError({
      status: 409,
      code: "conflict",
      message: "in progress",
      reason: "request_in_progress",
    });
    for (const error of [new PaddockConnectionError("offline"), inProgress]) {
      expect(await settleFailedNewTask(environmentId, checkout, "msg-1", error)).toBeNull();
    }
    list.mockRejectedValue(new PaddockConnectionError("offline"));
    expect(await settleFailedNewTask(environmentId, checkout, "msg-1", refused)).toBeNull();
    expect(discarded).toEqual([]);
  });
});
