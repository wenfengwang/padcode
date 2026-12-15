import type { ScopedThreadRef } from "@t3tools/contracts";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";

export type ThreadContextDropRef = ScopedThreadRef & { readonly title?: string };

export function droppedThreadContextRecord(
  ref: ThreadContextDropRef,
  shell: { readonly title: string } | null,
) {
  const title = ref.title ?? shell?.title;
  return title === undefined ? null : threadContextRecord(ref, title);
}

/**
 * Whether a dropped thread comes in as its transcript. An agent reads no other session, so every
 * thread dropped on an agent's composer does; elsewhere only another machine's thread does.
 */
export function dropImportsTranscript(
  ref: ScopedThreadRef,
  composer: { readonly environmentId: ScopedThreadRef["environmentId"]; readonly agent: boolean },
): boolean {
  return composer.agent || ref.environmentId !== composer.environmentId;
}
