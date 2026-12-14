import type { ScopedThreadRef } from "@t3tools/contracts";

import type { ResolveLinkTargetInput } from "./browserLinkTarget";
import { useOpenInSystemBrowser } from "./useOpenInSystemBrowser";

/** Rejects if opening the link in the system browser fails. */
export function useOpenLink(threadRef: ScopedThreadRef | null | undefined): (
  url: string,
  options?: {
    readonly event?: ResolveLinkTargetInput["event"];
    readonly threadRef?: ScopedThreadRef | undefined;
  },
) => Promise<void> {
  const openInSystemBrowser = useOpenInSystemBrowser(threadRef?.environmentId ?? null);
  return (url) => openInSystemBrowser(url);
}
