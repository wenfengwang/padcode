import { useAtomValue } from "@effect/atom-react";
import { newMessageId } from "@paddockai/client";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "./atom-registry";

/**
 * The `/clear` send of each thread, keyed by thread: the draft it carries, its message id (kept
 * for every resend of that draft, so an unknown outcome is never sent twice) and whether its
 * create is out. Kept until the linked session exists.
 */
const freshSessionSendsAtom = Atom.make<
  ReadonlyMap<
    string,
    { readonly draft: string; readonly messageId: string; readonly sending: boolean }
  >
>(new Map()).pipe(Atom.keepAlive);

function setFreshSessionSend(
  threadKey: string,
  send: { readonly draft: string; readonly messageId: string; readonly sending: boolean } | null,
): void {
  const next = new Map(appAtomRegistry.get(freshSessionSendsAtom));
  if (send === null) next.delete(threadKey);
  else next.set(threadKey, send);
  appAtomRegistry.set(freshSessionSendsAtom, next);
}

/** The message id for sending `draft` now, or null while this thread's send is out. */
export function beginFreshSessionSend(threadKey: string, draft: string): string | null {
  const current = appAtomRegistry.get(freshSessionSendsAtom).get(threadKey);
  if (current?.sending === true) return null;
  const messageId = current?.draft === draft ? current.messageId : newMessageId();
  setFreshSessionSend(threadKey, { draft, messageId, sending: true });
  return messageId;
}

export function endFreshSessionSend(threadKey: string, created: boolean): void {
  const current = appAtomRegistry.get(freshSessionSendsAtom).get(threadKey);
  if (current === undefined) return;
  setFreshSessionSend(threadKey, created ? null : { ...current, sending: false });
}

export function useFreshSessionSending(threadKey: string): boolean {
  return useAtomValue(freshSessionSendsAtom, (sends) => sends.get(threadKey)?.sending === true);
}
