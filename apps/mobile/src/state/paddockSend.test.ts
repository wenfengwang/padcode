import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { MessageId } from "@t3tools/contracts";
import { vi } from "vite-plus/test";

import {
  paddockAttachmentProblem,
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
  const file = { name: "a.png", data: new Uint8Array([1]), mediaType: "image/png" };
  const deps = () => {
    const calls: string[] = [];
    return {
      calls,
      readAttachments: vi.fn(async () => {
        calls.push("read");
        return [file];
      }),
      updateConfig: vi.fn(async () => {
        calls.push("config");
      }),
      send: vi.fn(async (_text: string, _files: unknown) => {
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

  it("reads files, applies the picks, then sends the text with the files", async () => {
    const d = deps();
    const outcome = await sendPaddockDraft({
      draft: {
        text: " hello ",
        attachments: [{ sizeBytes: 1 }],
        runtimeMode: "auto",
      },
      session,
      ...d,
    });
    expect(outcome).toEqual({ kind: "sent", messageId: "msg_1" });
    expect(d.calls).toEqual(["read", "config", "send"]);
    expect(d.updateConfig).toHaveBeenCalledWith({ permissionMode: "auto" });
    expect(d.send).toHaveBeenCalledWith("hello", [file]);
  });

  it("refuses without sending when files are too big, unreadable or the picks fail", async () => {
    const tooBig = deps();
    const big = await sendPaddockDraft({
      draft: { text: "x", attachments: [{ sizeBytes: 25 * 1024 * 1024 }] },
      session,
      ...tooBig,
    });
    expect(big.kind).toBe("refused");
    expect(tooBig.calls).toEqual([]);

    const unreadable = deps();
    unreadable.readAttachments.mockRejectedValueOnce(new Error("gone"));
    expect(
      await sendPaddockDraft({
        draft: { text: "x", attachments: [{ sizeBytes: 1 }] },
        session,
        ...unreadable,
      }),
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

describe("paddockMessageText", () => {
  it("keeps plain text and trims it", () => {
    expect(paddockMessageText({ text: "  fix the bug \n" })).toBe("fix the bug");
  });
});
