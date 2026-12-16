import { OrchestrationMessageContext } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { attachmentRecords, sentChatAttachment, sentMessageView } from "./sentAttachment.ts";

const decodeContext = Schema.decodeSync(OrchestrationMessageContext);

const chip = (kind: "image" | "file" | "terminal", name: string, sizeBytes = 3) =>
  kind === "terminal"
    ? {
        version: 1,
        contextId: `ctx_${name}`,
        kind,
        label: name,
        terminalId: "term-1",
        terminalLabel: "Terminal 1",
        lineStart: 1,
        lineEnd: 1,
        text: "ok",
      }
    : {
        version: 1,
        contextId: `ctx_${name.replace(".", "_")}_${sizeBytes}`,
        kind,
        label: name,
        attachmentId: `local-${name.replace(".", "-")}-${sizeBytes}`,
        name,
        mimeType: "image/png",
        sizeBytes,
      };

const recordsOf = (...chips: ReadonlyArray<ReturnType<typeof chip>>) =>
  decodeContext({ version: 1, records: chips }).records;

describe("sentChatAttachment", () => {
  it("shows an attachment as the kind of the chip it was sent with", () => {
    const [file, image] = attachmentRecords(
      recordsOf(chip("file", "scan.png"), chip("image", "a.txt")),
      [
        { name: "scan.png", size: 3 },
        { name: "a.txt", size: 3 },
      ],
    );
    expect(
      sentChatAttachment("a0", { name: "scan.png", mediaType: "image/png", size: 3 }, file),
    ).toEqual({ type: "file", id: "a0", name: "scan.png", mimeType: "image/png", sizeBytes: 3 });
    expect(
      sentChatAttachment("a1", { name: "a.txt", mediaType: "image/png", size: 3 }, image),
    ).toMatchObject({ type: "image", mimeType: "image/png" });
  });

  it("lets a chip keep an attachment a file but never make one an image", () => {
    const [svg, html, png] = attachmentRecords(
      recordsOf(chip("image", "logo.svg"), chip("image", "page.html"), chip("file", "shot.png")),
      [
        { name: "logo.svg", size: 3 },
        { name: "page.html", size: 3 },
        { name: "shot.png", size: 3 },
      ],
    );
    expect(
      sentChatAttachment("a0", { name: "logo.svg", mediaType: "image/svg+xml", size: 3 }, svg),
    ).toEqual({
      type: "file",
      id: "a0",
      name: "logo.svg",
      mimeType: "image/svg+xml",
      sizeBytes: 3,
    });
    expect(
      sentChatAttachment("a1", { name: "page.html", mediaType: "text/html", size: 3 }, html),
    ).toMatchObject({ type: "file", mimeType: "text/html" });
    expect(
      sentChatAttachment("a2", { name: "shot.png", mediaType: "image/png", size: 3 }, png),
    ).toMatchObject({ type: "file", mimeType: "image/png" });
  });

  it("without a chip, types an attachment as its bytes and shows provider-readable images as images", () => {
    const shown = (name: string, mediaType: string) =>
      sentChatAttachment("a0", { name, mediaType, size: 0 }, undefined);
    expect(shown("shot.png", "application/octet-stream")).toEqual({
      type: "image",
      id: "a0",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 0,
    });
    expect(shown("shot.PNG", "IMAGE/PNG")).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(shown("logo.svg", "image/svg+xml")).toMatchObject({ type: "file" });
    expect(shown("raw.dng", "image/x-adobe-dng")).toMatchObject({ type: "file" });
    expect(shown("page.png.html", "application/octet-stream")).toMatchObject({
      type: "file",
      mimeType: "text/html",
    });
    expect(shown("shot.html.png", "application/octet-stream")).toMatchObject({
      type: "image",
      mimeType: "image/png",
    });
    expect(shown("notes", "application/octet-stream")).toEqual({
      type: "file",
      id: "a0",
      name: "notes",
      mimeType: "application/octet-stream",
      sizeBytes: 1,
    });
  });
});

describe("attachmentRecords", () => {
  it("gives each image or file chip the first unclaimed attachment of its name, preferring its size", () => {
    const records = recordsOf(
      chip("terminal", "t1"),
      chip("file", "a.png", 5),
      chip("image", "a.png", 9),
      chip("image", "gone.png"),
    );
    const claimed = attachmentRecords(records, [
      { name: "a.png", size: 9 },
      { name: "a.png", size: 5 },
      { name: "b.png", size: 3 },
    ]);
    expect(claimed.map((record) => record?.kind)).toEqual(["image", "file", undefined]);
  });
});

describe("sentMessageView", () => {
  it("binds each chip to the attachment it claimed and keeps every other record", () => {
    const records = recordsOf(
      chip("file", "a.txt"),
      chip("terminal", "log"),
      chip("image", "gone.png"),
    );
    const view = sentMessageView(
      { text: "see", context: { version: 1, records } },
      [
        { name: "shot.png", mediaType: "image/png", size: 3 },
        { name: "a.txt", mediaType: "text/plain", size: 3 },
      ],
      ["msg-0", "msg-1"],
    );
    expect(view.context?.records.map((record) => record.contextId)).toEqual(
      records.map((record) => record.contextId),
    );
    expect(
      view.context?.records.map((record) =>
        "attachmentId" in record ? record.attachmentId : null,
      ),
    ).toEqual(["msg-1", null, "local-gone-png-3"]);
    expect(view.attachments).toMatchObject([
      { type: "image", id: "msg-0", name: "shot.png" },
      { type: "file", id: "msg-1", name: "a.txt" },
    ]);
  });

  it("gives a message without context its attachments alone", () => {
    expect(
      sentMessageView(
        { text: "" },
        [{ name: "shot.png", mediaType: "image/png", size: 3 }],
        ["msg-0"],
      ),
    ).toEqual({
      text: "",
      attachments: [
        { type: "image", id: "msg-0", name: "shot.png", mimeType: "image/png", sizeBytes: 3 },
      ],
    });
  });
});
