import type { Session, Thread } from "@paddockai/client";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  paddockChildThreadId,
  paddockChildThreadShell,
} from "@t3tools/client-runtime/paddock-child-threads";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { PaddockFileChange } from "@t3tools/client-runtime/paddock-turn-changes";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";

/**
 * The shells of the Paddock child threads a view has seen, by their thread ref, for the readers
 * of a thread's shell (a side thread's tab, a subagent's parent). They stay out of the thread
 * lists, which list sessions.
 */
export const paddockChildShellAtom = Atom.family((key: string) =>
  Atom.make<EnvironmentThreadShell | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`web-paddock-child-shell:${key}`),
  ),
);

const shellsByThread = new WeakMap<Thread, EnvironmentThreadShell>();

/** Publishes the shells of `threads`, child threads of `session` on `environmentId`. */
export function publishPaddockChildShells(
  environmentId: EnvironmentId,
  session: Session,
  threads: Iterable<Thread>,
) {
  for (const thread of threads) {
    if (thread.kind === "main") continue;
    let shell = shellsByThread.get(thread);
    if (shell === undefined) {
      shell = presentThreadShell(environmentId, paddockChildThreadShell(session, thread, m));
      shellsByThread.set(thread, shell);
    }
    const ref: ScopedThreadRef = scopeThreadRef(
      environmentId,
      paddockChildThreadId({ sessionId: session.id, threadId: thread.id }),
    );
    const atom = paddockChildShellAtom(scopedThreadKey(ref));
    if (appAtomRegistry.get(atom) !== shell) appAtomRegistry.set(atom, shell);
  }
}

/**
 * The file changes of the child threads open in a view, by `paddockFileChangeKey`, for the diff
 * panel of the thread they open beside: a child thread's tool diff opens in its parent's panel.
 */
export const paddockChildFileChangeAtom = Atom.family((key: string) =>
  Atom.make<PaddockFileChange | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`web-paddock-child-file-change:${key}`),
  ),
);

export function publishPaddockChildFileChanges(items: ReadonlyMap<string, PaddockFileChange>) {
  for (const [key, change] of items) {
    const atom = paddockChildFileChangeAtom(key);
    if (appAtomRegistry.get(atom) !== change) appAtomRegistry.set(atom, change);
  }
}
