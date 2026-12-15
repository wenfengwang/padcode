import type { ExpandedImagePreview } from "../chat/ExpandedImagePreview";

export const openInNewTab = (url: string) => window.open(url, "_blank", "noopener,noreferrer");

/** Saves bytes this page holds as a file, so the browser never renders them at the app's origin. */
export async function saveHeldBytes(url: string, name: string): Promise<void> {
  const blob = await (await fetch(url)).blob();
  const saved = URL.createObjectURL(new Blob([blob], { type: "application/octet-stream" }));
  const anchor = document.createElement("a");
  anchor.href = saved;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(saved), 60_000);
}

/** Guests have no media viewer: a web image opens in its own tab, bytes held here are saved. */
export function openGuestImage(preview: ExpandedImagePreview): void {
  const image = preview.images[preview.index];
  if (!image?.src) return;
  if (/^https?:/i.test(image.src)) openInNewTab(image.src);
  else void saveHeldBytes(image.src, image.name).catch(() => undefined);
}
