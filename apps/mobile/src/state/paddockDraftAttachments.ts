import type { AttachmentInput } from "@paddockai/client";
import { File } from "expo-file-system";

import type { DraftComposerAttachment } from "../lib/composerImages";

/** A draft's attachments as Paddock sends them with the message: their bytes, read from disk. */
export function readDraftAttachmentInputs(
  attachments: ReadonlyArray<DraftComposerAttachment>,
): Promise<AttachmentInput[]> {
  return Promise.all(
    attachments.map(async (attachment) => ({
      name: attachment.name,
      mediaType: attachment.mimeType,
      data: await new File(
        attachment.type === "file"
          ? attachment.fileUri
          : (attachment.fileUri ?? attachment.previewUri),
      ).bytes(),
    })),
  );
}
