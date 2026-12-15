import { PaddockConnectionError, PaddockError } from "@paddockai/client";
import { ComposerContextId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { MessageId } from "@t3tools/contracts";
import { vi } from "vite-plus/test";

import {
  paddockAttachmentProblem,
  paddockAttachmentProblemText,
  paddockMessageText,
  paddockSendConfig,
  sendPaddockDraft,
  sendPaddockDraftAfterClear,
  uniquelyNamedDraft,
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

describe("uniquelyNamedDraft", () => {
  const file = (id: string) => ({ id, name: "pasted-image.png" });
  const record = {
    version: 1,
    kind: "image",
    contextId: ComposerContextId.make("second"),
    label: "pasted-image.png",
    attachmentId: "b",
    name: "pasted-image.png",
    mimeType: "image/png",
    sizeBytes: 3,
  } as const;

  it("numbers a repeated paste and renames its chip and record with it", () => {
    const draft = {
      text: "see ![pasted-image.png](t3-context://v1/image/second)",
      context: { version: 1 as const, records: [record] },
      attachments: [file("a"), file("b")],
    };
    const sent = uniquelyNamedDraft(draft);
    expect(sent.attachments.map((attachment) => attachment.name)).toEqual([
      "pasted-image.png",
      "pasted-image-2.png",
    ]);
    expect(sent.text).toBe("see ![pasted-image-2.png](t3-context://v1/image/second)");
    expect(sent.context?.records[0]).toMatchObject({
      name: "pasted-image-2.png",
      label: "pasted-image-2.png",
    });
    expect(paddockMessageText(sent)).toContain("[Image: pasted-image-2.png; ref=second]");
  });

  it("keeps the names of attachments a queued message already has", () => {
    const sent = uniquelyNamedDraft({ text: "", attachments: [file("a")] }, ["pasted-image.png"]);
    expect(sent.attachments[0]?.name).toBe("pasted-image-2.png");
  });

  it("returns the draft itself when its names are unique", () => {
    const draft = { text: "x", attachments: [file("a")] };
    expect(uniquelyNamedDraft(draft)).toBe(draft);
  });
});

describe("sendPaddockDraftAfterClear", () => {
  const cleared = {
    metadata: {},
    id: "ses_old",
    agentId: "agt_1",
    harness: "claude-code",
    cwd: "/home/user/workspace/app",
    config: { ...session.config, smallModel: null, speed: null, askUserTimeout: null },
  } as Parameters<typeof sendPaddockDraftAfterClear>[0]["cleared"];
  const layer = (values: object) => ({
    model: null,
    smallModel: null,
    effort: null,
    speed: null,
    permissionMode: null,
    rules: null,
    env: {},
    mcpServers: [],
    plugins: [],
    marketplaces: [],
    skills: [],
    askUserTimeout: null,
    ...values,
  });
  const file = { name: "notes.txt", data: new Uint8Array([104, 105]), mediaType: "text/plain" };
  const fakeClient = (
    create: (request: unknown) => Promise<unknown>,
    get?: () => Promise<unknown>,
  ) =>
    ({
      session: () => ({
        config: {
          get:
            get ??
            (async () => ({
              template: null,
              agent: layer({ effort: "high", permissionMode: "bypass" }),
              session: layer({ model: "claude-sonnet-5-5" }),
              merged: cleared.config,
            })),
        },
      }),
      agent: () => ({ sessions: { create } }),
    }) as unknown as Parameters<typeof sendPaddockDraftAfterClear>[0]["paddock"];
  const created = (messageId: string | null) => ({
    session: { id: "ses_new" },
    created: true,
    messageId,
  });
  const send = (
    client: Parameters<typeof sendPaddockDraftAfterClear>[0]["paddock"],
    staged: () => Promise<string | null> = async () => null,
  ) =>
    sendPaddockDraftAfterClear({
      draft: { text: " fresh start ", attachments: [{}], runtimeMode: "auto" },
      cleared,
      staged,
      attachments: () => [file],
      messageId: "msg_attempt",
      paddock: client,
    });

  it("starts the linked session on the session's own layer, with the draft's picks over it", async () => {
    const create = vi.fn(async () => created("msg_attempt"));
    expect(await send(fakeClient(create))).toEqual({
      kind: "sent",
      messageId: "msg_attempt",
      sessionId: "ses_new",
    });
    expect(create).toHaveBeenCalledWith({
      externalId: "msg_attempt",
      harness: "claude-code",
      cwd: "app",
      config: { model: "claude-sonnet-5-5", permissionMode: "auto" },
      metadata: { clearedFrom: "ses_old" },
      message: {
        messageId: "msg_attempt",
        text: "fresh start",
        attachments: [file],
        metadata: { text: " fresh start " },
      },
    });
  });

  it("tells a refused create from one whose outcome is unknown, and starts nothing for a staging problem", async () => {
    const refusal = new PaddockError({
      status: 400,
      code: "invalid_request",
      message: "cwd is outside the workspace",
      reason: null,
    });
    expect(
      await send(
        fakeClient(async () => {
          throw refusal;
        }),
      ),
    ).toEqual({ kind: "refused", reason: "cwd is outside the workspace" });
    expect(
      await send(
        fakeClient(async () => {
          throw new PaddockConnectionError("dropped");
        }),
      ),
    ).toEqual({ kind: "unknown" });
    const gone = new PaddockError({
      status: 404,
      code: "not_found",
      message: "session not found",
      reason: null,
    });
    const create = vi.fn(async () => created(null));
    expect(
      await send(
        fakeClient(create, async () => {
          throw gone;
        }),
      ),
    ).toEqual({ kind: "refused", reason: "session not found" });
    expect(
      await send(
        fakeClient(create, async () => {
          throw new PaddockConnectionError("dropped");
        }),
      ),
    ).toEqual({ kind: "unknown" });
    expect(
      await send(
        fakeClient(create),
        async () => "The attachments changed while sending. Send again.",
      ),
    ).toEqual({ kind: "refused", reason: "The attachments changed while sending. Send again." });
    expect(create).not.toHaveBeenCalled();
  });
});
