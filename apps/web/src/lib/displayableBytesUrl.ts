import * as Base64 from "effect/encoding/Base64";

const INERT =
  /^(?:image\/(?:png|jpeg|gif|webp|avif|bmp|tiff|heic|heif|x-icon|vnd\.microsoft\.icon)|(?:audio|video|font)\/[\w.+-]+|application\/(?:pdf|octet-stream)|text\/(?:plain|vtt))$/;

/**
 * A URL a page can show for bytes it holds. Only inert types (pictures, audio, video, fonts, PDF,
 * plain text, captions and opaque bytes) use a blob: URL, which has this page's origin wherever it
 * is opened; every other type, HTML and SVG included, uses a data: URL, whose origin is opaque.
 * `URL.revokeObjectURL` frees either; a data: URL holds nothing.
 */
export function displayableBytesUrl(bytes: Uint8Array<ArrayBuffer>, mimeType: string): string {
  const type = mimeType.split(";", 1)[0]!.trim().toLowerCase();
  return INERT.test(type)
    ? URL.createObjectURL(new Blob([bytes], { type: mimeType }))
    : `data:${type === "" ? "application/octet-stream" : type};base64,${Base64.encode(bytes)}`;
}
