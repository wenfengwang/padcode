import type { AttachmentInput } from "@paddockai/client";
import { fetch } from "expo/fetch";
import { msg } from "gt-react-native";

import { m } from "../i18n/messages";
import type { DraftComposerAttachment } from "../lib/composerImages";

/**
 * A draft's attachments as Paddock sends them with the message: each file read into a Blob, the
 * one form of bytes React Native can put in a multipart body.
 */
export function readDraftAttachmentInputs(
  attachments: ReadonlyArray<DraftComposerAttachment>,
): Promise<AttachmentInput[]> {
  return Promise.all(
    attachments.map(async (attachment) => ({
      name: attachment.name,
      mediaType: attachment.mimeType,
      data: await readDraftFile(
        attachment.name,
        attachment.type === "file"
          ? attachment.fileUri
          : (attachment.fileUri ?? attachment.previewUri),
      ),
    })),
  );
}

async function readDraftFile(name: string, uri: string): Promise<Blob> {
  const unreadable = (cause?: unknown) =>
    new Error(m(msg`Could not read '${{ name }}'.`), cause === undefined ? undefined : { cause });
  const response = await fetch(uri).catch((cause: unknown) => {
    throw unreadable(cause);
  });
  if (!response.ok) throw unreadable();
  return response.blob().catch((cause: unknown) => {
    throw unreadable(cause);
  });
}
