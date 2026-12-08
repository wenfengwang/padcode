import type { ScopedThreadRef } from "@t3tools/contracts";

import { useOpenLinkedThread } from "./useOpenLinkedThread";

/** Opens a thread that a link or chip points at, in place. */
export function useOpenThreadLink() {
  const openThread = useOpenLinkedThread();
  return (thread: ScopedThreadRef) =>
    openThread({
      environmentId: String(thread.environmentId),
      threadId: String(thread.threadId),
    });
}
