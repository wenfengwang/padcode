import { isProviderSendTurnSupportedImageMimeType } from "@t3tools/contracts";

/** An attachment shows as an image only when a provider can take it as one; any other type is a file. */
export function chatAttachmentKind(mediaType: string): "image" | "file" {
  return isProviderSendTurnSupportedImageMimeType(mediaType) ? "image" : "file";
}
