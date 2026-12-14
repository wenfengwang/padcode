import { ComposerContextId, type ComposerContextRecord } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  uniqueAttachmentName,
  uniqueAttachmentNames,
  withUniqueAttachmentNames,
} from "./attachmentNames.ts";
import { nextPastedTextFileName } from "./textPaste.ts";

const imageRecord = (contextId: string, attachmentId: string, name: string) =>
  ({
    version: 1,
    kind: "image",
    contextId: ComposerContextId.make(contextId),
    label: name,
    attachmentId,
    name,
    mimeType: "image/png",
    sizeBytes: 10,
  }) satisfies ComposerContextRecord;

describe("uniqueAttachmentName", () => {
  it("puts the counter before the extension and skips taken counters, ignoring case", () => {
    expect(uniqueAttachmentName("image.png", [])).toBe("image.png");
    expect(uniqueAttachmentName("image.png", ["Image.PNG"])).toBe("image-2.png");
    expect(uniqueAttachmentName("image.png", ["image.png", "IMAGE-2.png"])).toBe("image-3.png");
    expect(uniqueAttachmentName("archive.tar.gz", ["archive.tar.gz"])).toBe("archive.tar-2.gz");
    expect(uniqueAttachmentName("README", ["README"])).toBe("README-2");
    expect(uniqueAttachmentName(".env", [".env"])).toBe(".env-2");
  });

  it("names pasted text files the way it always did", () => {
    expect(nextPastedTextFileName([])).toBe("pasted-text.txt");
    expect(nextPastedTextFileName(["Pasted-Text.txt", "pasted-text-2.txt"])).toBe(
      "pasted-text-3.txt",
    );
  });
});

describe("uniqueAttachmentNames", () => {
  it("keeps the first of each name and numbers the repeats", () => {
    expect(uniqueAttachmentNames(["image.png", "image.png", "image.png"])).toEqual([
      "image.png",
      "image-2.png",
      "image-3.png",
    ]);
    expect(uniqueAttachmentNames(["image.png", "image.png", "IMAGE.png", "a"])).toEqual([
      "image.png",
      "image-2.png",
      "IMAGE-3.png",
      "a",
    ]);
    expect(uniqueAttachmentNames(["a.txt", "b.txt"])).toEqual(["a.txt", "b.txt"]);
  });

  it("never takes a name a later attachment already has", () => {
    expect(uniqueAttachmentNames(["image.png", "Image.png", "image-2.png"])).toEqual([
      "image.png",
      "Image-3.png",
      "image-2.png",
    ]);
  });

  it("leaves reserved names to the attachments the message already has", () => {
    expect(uniqueAttachmentNames(["image.png", "notes.md"], ["image.png"])).toEqual([
      "image-2.png",
      "notes.md",
    ]);
  });
});

describe("withUniqueAttachmentNames", () => {
  const attachments = [
    { id: "one", name: "image.png" },
    { id: "two", name: "image.png" },
  ];

  it("renames a repeated attachment, its record and its chips", () => {
    const message = withUniqueAttachmentNames({
      text: "compare ![image.png](t3-context://v1/image/image_one) with ![image.png](t3-context://v1/image/image_two)",
      records: [
        imageRecord("image_one", "one", "image.png"),
        imageRecord("image_two", "two", "image.png"),
      ],
      attachments,
    });
    expect(message.attachments.map((attachment) => attachment.name)).toEqual([
      "image.png",
      "image-2.png",
    ]);
    expect(message.attachments[0]).toBe(attachments[0]);
    expect(
      message.records.map((record) => [record.label, "name" in record && record.name]),
    ).toEqual([
      ["image.png", "image.png"],
      ["image-2.png", "image-2.png"],
    ]);
    expect(message.text).toBe(
      "compare ![image.png](t3-context://v1/image/image_one) with ![image-2.png](t3-context://v1/image/image_two)",
    );
  });

  it("returns the message as it is when every name is already unique", () => {
    const message = {
      text: "![a.png](t3-context://v1/image/image_one)",
      records: [imageRecord("image_one", "one", "a.png")],
      attachments: [{ id: "one", name: "a.png" }],
    };
    expect(withUniqueAttachmentNames(message)).toBe(message);
  });

  it("renames attachments that have no record or chip", () => {
    const message = withUniqueAttachmentNames(
      { text: "", records: [], attachments: [{ id: "new", name: "image.png" }] },
      ["image.png"],
    );
    expect(message).toEqual({
      text: "",
      records: [],
      attachments: [{ id: "new", name: "image-2.png" }],
    });
  });
});
