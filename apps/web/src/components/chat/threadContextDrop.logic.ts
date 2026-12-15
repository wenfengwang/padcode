import type { ScopedThreadRef } from "@t3tools/contracts";

export type ThreadContextDropRef = ScopedThreadRef & { readonly title?: string };
