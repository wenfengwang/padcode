import { describe, expect, it } from "@effect/vitest";

import { foldPaddockHistory } from "./history.ts";

const AT = "2026-01-01T00:00:00.000Z";

const message = (
  type: string,
  turnId: string | null,
  id: string,
  kind: string,
  text: string,
  threadId: string | null = "main",
) => ({
  type,
  threadId,
  turnId,
  occurredAt: AT,
  data: { message: { id, kind, content: { text } } },
});

describe("foldPaddockHistory", () => {
  it("keeps the queued user text, the agent's text, reasoning and final result", () => {
    const history = foldPaddockHistory([
      message("message.queued", null, "msg_u", "user.text", "what is the codeword?"),
      message("message.created", "trn_1", "msg_r", "assistant.reason", "thinking"),
      message("message.created", "trn_1", "msg_t", "assistant.text", "Let me look."),
      message("message.created", "trn_1", "msg_call", "assistant.tool_call", ""),
      message("message.created", "trn_1", "msg_res", "assistant.result", "ORCHID-7731"),
    ] as never);
    expect(history.map((entry) => [entry.id, entry.role, entry.text])).toEqual([
      ["msg_u", "user", "what is the codeword?"],
      ["msg_r", "reasoning", "thinking"],
      ["msg_t", "assistant", "Let me look."],
      ["msg_res", "assistant", "ORCHID-7731"],
    ]);
  });

  it("leaves out a result that repeats the turn's last text", () => {
    const history = foldPaddockHistory([
      message("message.created", "trn_1", "msg_t", "assistant.text", "Done."),
      message("message.created", "trn_1", "msg_res", "assistant.result", " Done. "),
      message("message.created", "trn_2", "msg_res2", "assistant.result", "Done."),
      // A user.text created when the turn takes it repeats the queued one.
      message("message.created", "trn_2", "msg_u", "user.text", "again"),
    ] as never);
    expect(history.map((entry) => entry.id)).toEqual(["msg_t", "msg_res2"]);
  });

  it("keeps a result without a turn id, and empty messages", () => {
    const history = foldPaddockHistory([
      message("message.created", null, "msg_t", "assistant.text", "Done."),
      message("message.created", null, "msg_res", "assistant.result", "Done."),
      message("message.created", "trn_1", "msg_empty", "assistant.reason", ""),
    ] as never);
    expect(history.map((entry) => [entry.id, entry.role])).toEqual([
      ["msg_t", "assistant"],
      ["msg_res", "assistant"],
      ["msg_empty", "reasoning"],
    ]);
  });

  it("keeps only the main thread's messages", () => {
    const history = foldPaddockHistory([
      message("message.queued", null, "msg_u", "user.text", "look around", null),
      message("message.created", "trn_1", "msg_t", "assistant.text", "Asking a helper."),
      message("message.created", "trn_s", "msg_st", "assistant.text", "helper text", "thr_sub"),
      message("message.created", "trn_s", "msg_sr", "assistant.result", "helper done", "thr_sub"),
      message("message.created", "trn_1", "msg_res", "assistant.result", "All done."),
    ] as never);
    expect(history.map((entry) => entry.id)).toEqual(["msg_u", "msg_t", "msg_res"]);
  });
});
