import {
  type ChatAttachment,
  type ComposerContextRecord,
  type FileContextRecord,
  type ImageContextRecord,
  isProviderSendTurnSupportedImageMimeType,
} from "@t3tools/contracts";
import { effectiveMediaType } from "@t3tools/shared/filePreview";

interface SentAttachment {
  readonly name: string;
  readonly mediaType: string;
  readonly size: number;
}

type AttachmentRecord = ImageContextRecord | FileContextRecord;

/**
 * A sent attachment as a chat attachment, typed as its bytes are. It is an image only when a
 * provider reads its type as one; a file chip keeps it a file, and no chip makes it an image.
 */
export function sentChatAttachment(
  id: string,
  attachment: SentAttachment,
  record: AttachmentRecord | undefined,
): ChatAttachment {
  const mimeType = effectiveMediaType(attachment.name, attachment.mediaType);
  const kind =
    record?.kind !== "file" && isProviderSendTurnSupportedImageMimeType(mimeType)
      ? "image"
      : "file";
  if (kind === "image") {
    const source = record?.kind === "image" ? record.source : undefined;
    return {
      type: "image",
      id,
      name: attachment.name,
      mimeType,
      sizeBytes: attachment.size,
      ...(source === undefined ? {} : { source }),
    };
  }
  const source = record?.kind === "file" ? record.source : undefined;
  return {
    type: "file",
    id,
    name: attachment.name,
    mimeType,
    sizeBytes: Math.max(attachment.size, 1),
    ...(source === undefined ? {} : { source }),
  };
}

const isAttachmentRecord = (record: ComposerContextRecord): record is AttachmentRecord =>
  (record.kind === "image" || record.kind === "file") && "attachmentId" in record;

/**
 * The image or file chip each attachment was sent with, by attachment index: a chip claims the
 * first unclaimed attachment with its name, preferring one of its size.
 */
export function attachmentRecords(
  records: ReadonlyArray<ComposerContextRecord>,
  attachments: ReadonlyArray<Pick<SentAttachment, "name" | "size">>,
): ReadonlyArray<AttachmentRecord | undefined> {
  const claimed: Array<AttachmentRecord | undefined> = attachments.map(() => undefined);
  for (const record of records) {
    if (!isAttachmentRecord(record)) continue;
    const named = attachments.flatMap((attachment, index) =>
      claimed[index] === undefined && attachment.name === record.name ? [index] : [],
    );
    const index =
      named.find((candidate) => attachments[candidate]?.size === record.sizeBytes) ?? named[0];
    if (index !== undefined) claimed[index] = record;
  }
  return claimed;
}
