import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { isComposerImageAttachment, sentComposerAttachment } from "./composerImageAttachment";
import type { DraftComposerAttachment } from "./composerImages";

const fileDraft = (name: string, mimeType: string, sizeBytes = 3): DraftComposerAttachment => ({
  id: name,
  type: "file",
  name,
  mimeType,
  sizeBytes,
  fileUri: `file:///drafts/${name}`,
});

it("sends a small picture filed as a file as an image, and shows it as one while it waits", () => {
  for (const draft of [
    fileDraft("shot.png", "image/png"),
    fileDraft("shot.png", "application/octet-stream"),
  ]) {
    expect(isComposerImageAttachment(draft)).toBe(true);
    expect(sentComposerAttachment(draft)).toEqual({
      id: "shot.png",
      type: "image",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 3,
      fileUri: "file:///drafts/shot.png",
      previewUri: "file:///drafts/shot.png",
    });
  }
});

it("keeps an oversized picture, an SVG and other files files", () => {
  for (const draft of [
    fileDraft("large.png", "image/png", PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1),
    fileDraft("logo.svg", "image/svg+xml"),
    fileDraft("notes.txt", "text/plain"),
  ]) {
    expect(isComposerImageAttachment(draft)).toBe(false);
    expect(sentComposerAttachment(draft)).toBe(draft);
  }
});
