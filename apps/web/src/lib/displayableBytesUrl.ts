import * as Base64 from "effect/encoding/Base64";

/**
 * A URL a page can show for bytes it holds. SVG uses a data: URL, which has an opaque origin
 * wherever it is opened; other types use a blob: URL. `URL.revokeObjectURL` frees either; a data:
 * URL holds nothing.
 */
export function displayableBytesUrl(bytes: Uint8Array<ArrayBuffer>, mimeType: string): string {
  return mimeType.toLowerCase() === "image/svg+xml"
    ? `data:image/svg+xml;base64,${Base64.encode(bytes)}`
    : URL.createObjectURL(new Blob([bytes], { type: mimeType }));
}
