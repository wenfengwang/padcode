import { extensionForMimeType } from "@t3tools/shared/filePreview";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";

/**
 * Saves bytes as a download. They go out as octet-stream so the browser keeps the name as given,
 * so a name without an extension takes the one of the bytes' type.
 */
export function saveBlob(blob: Blob, name: string): void {
  const extension = /\.[a-z0-9]+$/i.test(name) ? null : extensionForMimeType(blob.type);
  const url = URL.createObjectURL(new Blob([blob], { type: "application/octet-stream" }));
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = extension === null ? name : `${name}.${extension}`;
  anchor.click();
}

export async function saveUrl(url: string, name: string): Promise<void> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(m(msg("The file could not be loaded. Try again.")));
  saveBlob(await response.blob(), name);
}
