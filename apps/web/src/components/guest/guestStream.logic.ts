import {
  GUEST_ATTACHMENT_ROUTE,
  GUEST_MESSAGE_MAX_ATTACHMENT_BYTES,
  GUEST_MESSAGE_MAX_ATTACHMENTS,
  GUEST_SHARE_PARAM,
  isProviderSendTurnSupportedImageMimeType,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";

/** "23h left" or "5m left", rounded down but never below "1m left" before expiry. */
export function formatGuestExpiry(
  expiresAt: string,
  nowMs: number,
  resolve: MessageResolver = m,
): string {
  const remainingMs = Date.parse(expiresAt) - nowMs;
  if (remainingMs <= 0) return resolve(msg("Expired"));
  const minutes = Math.max(1, Math.floor(remainingMs / 60_000));
  return minutes >= 60
    ? resolve(msg`${{ hours: Math.floor(minutes / 60) }}h left`)
    : resolve(msg`${{ minutes }}m left`);
}

/** Where the guest page loads a file of the shared thread or of a waiting message. */
export const guestAttachmentUrl = (shareId: string, attachmentId: string) =>
  `${GUEST_ATTACHMENT_ROUTE}?${GUEST_SHARE_PARAM}=${encodeURIComponent(shareId)}&id=${encodeURIComponent(attachmentId)}`;

/**
 * Why these files cannot go with one message, or null. Paddock checks its own limits too; this
 * only says so before the upload.
 */
export function guestFilesProblem(
  files: ReadonlyArray<Pick<File, "type" | "size">>,
  resolve: MessageResolver = m,
): string | null {
  if (files.length > GUEST_MESSAGE_MAX_ATTACHMENTS) {
    return resolve(
      msg`Attach up to ${{ count: GUEST_MESSAGE_MAX_ATTACHMENTS }} files to a message.`,
    );
  }
  if (files.reduce((total, file) => total + file.size, 0) > GUEST_MESSAGE_MAX_ATTACHMENT_BYTES) {
    return resolve(msg("Attached files can total up to 10 MB per message."));
  }
  const unsupported = files.some(
    (file) =>
      file.size === 0 ||
      (file.type.toLowerCase().startsWith("image/") &&
        !isProviderSendTurnSupportedImageMimeType(file.type)),
  );
  return unsupported
    ? resolve(msg("This file cannot be attached. Images must be PNG, JPEG, GIF, or WebP."))
    : null;
}
