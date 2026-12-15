import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";
import { imageMimeType } from "@t3tools/shared/image";

import type { DraftComposerAttachment, DraftComposerImageAttachment } from "./composerImages";

/** Promote legacy document-picked images only when their originals fit the image contract. */
export function isComposerImageAttachment(
  attachment: DraftComposerAttachment,
): attachment is DraftComposerImageAttachment {
  return (
    attachment.type === "image" ||
    (attachment.sizeBytes <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES &&
      imageMimeType(attachment) !== null)
  );
}

/** A draft as it is sent: a file this rule promotes shows as the image it is uploaded as. */
export function sentComposerAttachment(
  attachment: DraftComposerAttachment,
): DraftComposerAttachment {
  if (attachment.type === "image") return attachment;
  const { id, name, sizeBytes, fileUri, uploadedAttachmentId, uploadEnvironmentId } = attachment;
  const mimeType = imageMimeType(attachment);
  if (mimeType === null || !isComposerImageAttachment(attachment)) return attachment;
  return {
    id,
    type: "image",
    name,
    mimeType,
    sizeBytes,
    fileUri,
    previewUri: fileUri,
    ...(uploadedAttachmentId === undefined ? {} : { uploadedAttachmentId }),
    ...(uploadEnvironmentId === undefined ? {} : { uploadEnvironmentId }),
  };
}
