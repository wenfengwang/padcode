import { useAtomValue } from "@effect/atom-react";
import { newMessageId } from "@paddockai/client";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "./atom-registry";
import type { NewTaskCheckout } from "./newTaskCheckout";

interface FreshSessionSend {
  readonly draft: string;
  readonly messageId: string;
  readonly sending: boolean;
  readonly checkout: NewTaskCheckout | null;
}

/** Retrying an unconfirmed create reuses its id and checkout, including any setup already run. */
const freshSessionSendsAtom = Atom.make<ReadonlyMap<string, FreshSessionSend>>(new Map()).pipe(
  Atom.keepAlive,
);

export function resetFreshSessionSends(): void {
  appAtomRegistry.set(freshSessionSendsAtom, new Map());
}

function setFreshSessionSend(threadKey: string, send: FreshSessionSend | null): void {
  const next = new Map(appAtomRegistry.get(freshSessionSendsAtom));
  if (send === null) next.delete(threadKey);
  else next.set(threadKey, send);
  appAtomRegistry.set(freshSessionSendsAtom, next);
}

export function beginFreshSessionSend(threadKey: string, draft: string) {
  const current = appAtomRegistry.get(freshSessionSendsAtom).get(threadKey);
  if (current?.sending === true) return null;
  const send =
    current?.draft === draft
      ? { ...current, sending: true }
      : { draft, messageId: newMessageId(), sending: true, checkout: null };
  setFreshSessionSend(threadKey, send);
  return send;
}

export function endFreshSessionSend(
  threadKey: string,
  settled: boolean,
  checkout: NewTaskCheckout | null = null,
): void {
  const current = appAtomRegistry.get(freshSessionSendsAtom).get(threadKey);
  if (current === undefined) return;
  setFreshSessionSend(threadKey, settled ? null : { ...current, sending: false, checkout });
}

export function useFreshSessionSending(threadKey: string): boolean {
  return useAtomValue(freshSessionSendsAtom, (sends) => sends.get(threadKey)?.sending === true);
}
