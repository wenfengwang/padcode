import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { MessageId } from "@t3tools/contracts";
import { vi } from "vite-plus/test";

import {
  paddockAttachmentProblem,
  paddockAttachmentProblemText,
  paddockMessageText,
  paddockSendConfig,
  sendPaddockDraft,
} from "./paddockSend";

const instanceId = ProviderInstanceId.make("claude-code");
const session = {
  config: { model: "claude-sonnet-5-5", effort: "high", permissionMode: "bypass" },
} as Parameters<typeof paddockSendConfig>[0];

describe("paddockSendConfig", () => {
  it("leaves the session alone when the draft picked nothing", () => {
    expect(paddockSendConfig(session, {})).toBeNull();
  });

  it("sends only the picks that differ from the session's config", () => {
    expect(
      paddockSendConfig(session, {
        modelSelection: {
          instanceId,
          model: "claude-opus-5-5",
          options: [{ id: "effort", value: "high" }],
        },
        runtimeMode: "auto-accept-edits",
      }),
    ).toEqual({ model: "claude-opus-5-5", permissionMode: "workspace" });
    expect(
      paddockSendConfig(session, {
        modelSelection: {
          instanceId,
          model: "claude-sonnet-5-5",
          options: [{ id: "effort", value: "max" }],
        },
        runtimeMode: "full-access",
      }),
    ).toEqual({ effort: "max" });
  });
});

describe("paddockAttachmentProblem", () => {
  it("holds a message to Paddock's attachment limits", () => {
    expect(paddockAttachmentProblem([1, 2])).toBeNull();
    expect(paddockAttachmentProblem(Array.from({ length: 11 }, () => 1))).toContain("10");
    expect(paddockAttachmentProblem([21 * 1024 * 1024])).toContain("20 MB");
    expect(paddockAttachmentProblem([15, 15, 5].map((mb) => mb * 1024 * 1024))).toContain("32 MB");
  });
});

describe("sendPaddockDraft", () => {
  const deps = () => {
    const calls: string[] = [];
    return {
      calls,
      staged: vi.fn(async (): Promise<string | null> => {
        calls.push("staged");
        return null;
      }),
      updateConfig: vi.fn(async () => {
        calls.push("config");
      }),
      send: vi.fn(async (_text: string, _metadata: Record<string, unknown> | undefined) => {
        calls.push("send");
        return MessageId.make("msg_1");
      }),
    };
  };

  it("does nothing for an empty draft", async () => {
    const d = deps();
    expect(
      await sendPaddockDraft({ draft: { text: "  ", attachments: [] }, session, ...d }),
    ).toEqual({ kind: "empty" });
    expect(d.calls).toEqual([]);
  });

  it("waits for the staged files, applies the picks, then sends the text", async () => {
    const d = deps();
    const outcome = await sendPaddockDraft({
      draft: { text: " hello ", attachments: [{}], runtimeMode: "auto" },
      session,
      ...d,
    });
    expect(outcome).toEqual({ kind: "sent", messageId: "msg_1" });
    expect(d.calls).toEqual(["staged", "config", "send"]);
    expect(d.updateConfig).toHaveBeenCalledWith({ permissionMode: "auto" });
    expect(d.send).toHaveBeenCalledWith("hello", { text: " hello " });
  });

  it("refuses without sending on an attachment problem, unreadable files or failed picks", async () => {
    const tooBig = deps();
    tooBig.staged.mockResolvedValueOnce("Each attachment can be at most 20 MB.");
    expect(
      await sendPaddockDraft({ draft: { text: "x", attachments: [{}] }, session, ...tooBig }),
    ).toEqual({ kind: "refused", reason: "Each attachment can be at most 20 MB." });
    expect(tooBig.send).not.toHaveBeenCalled();

    const unreadable = deps();
    unreadable.staged.mockRejectedValueOnce(new Error("gone"));
    expect(
      await sendPaddockDraft({ draft: { text: "x", attachments: [{}] }, session, ...unreadable }),
    ).toEqual({ kind: "refused", reason: "gone" });
    expect(unreadable.send).not.toHaveBeenCalled();

    const config = deps();
    config.updateConfig.mockRejectedValueOnce(new Error("denied"));
    expect(
      await sendPaddockDraft({
        draft: { text: "x", attachments: [], runtimeMode: "auto" },
        session,
        ...config,
      }),
    ).toEqual({ kind: "refused", reason: "denied" });
    expect(config.send).not.toHaveBeenCalled();
  });

  it("reports a send the SDK did not take", async () => {
    const d = deps();
    d.send.mockResolvedValueOnce(null as never);
    const outcome = await sendPaddockDraft({
      draft: { text: "x", attachments: [] },
      session,
      ...d,
    });
    expect(outcome.kind).toBe("refused");
  });
});

describe("paddockAttachmentProblemText", () => {
  it("words each of Paddock's attachment problems", () => {
    expect(paddockAttachmentProblemText(null)).toBeNull();
    expect(paddockAttachmentProblemText("too_many")).toContain("10");
    expect(paddockAttachmentProblemText("file_too_large")).toContain("20 MB");
    expect(paddockAttachmentProblemText("total_too_large")).toContain("32 MB");
  });
});

describe("paddockMessageText", () => {
  it("keeps plain text and trims it", () => {
    expect(paddockMessageText({ text: "  fix the bug \n" })).toBe("fix the bug");
  });
});
