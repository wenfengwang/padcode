import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "./atom-registry";

/** Threads whose `/clear` send is creating the linked session, keyed by thread. */
const freshSessionSendsAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
);

export function setFreshSessionSending(threadKey: string, sending: boolean): void {
  const current = appAtomRegistry.get(freshSessionSendsAtom);
  if (current.has(threadKey) === sending) return;
  const next = new Set(current);
  if (sending) next.add(threadKey);
  else next.delete(threadKey);
  appAtomRegistry.set(freshSessionSendsAtom, next);
}

export function useFreshSessionSending(threadKey: string): boolean {
  return useAtomValue(freshSessionSendsAtom, (sending) => sending.has(threadKey));
}
