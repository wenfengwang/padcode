import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import * as Base64 from "effect/encoding/Base64";

/**
 * A URL a page can show for bytes taken out of an archive. SVG uses a data: URL, which has an
 * opaque origin wherever it is opened; other types use a blob: URL. `URL.revokeObjectURL` frees
 * either; a data: URL holds nothing.
 */
export function archiveBytesUrl(bytes: Uint8Array<ArrayBuffer>, mimeType: string): string {
  return mimeType.toLowerCase() === "image/svg+xml"
    ? `data:image/svg+xml;base64,${Base64.encode(bytes)}`
    : URL.createObjectURL(new Blob([bytes], { type: mimeType }));
}

export function archiveImageUrl(
  path: string,
  bytes: Uint8Array<ArrayBuffer>,
): { readonly url: string; readonly revoke: () => void } {
  const url = archiveBytesUrl(
    bytes,
    hostPreviewMimeTypeFromExtension(path.slice(path.lastIndexOf("."))) ??
      "application/octet-stream",
  );
  return { url, revoke: () => URL.revokeObjectURL(url) };
}
