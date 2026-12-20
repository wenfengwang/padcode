import type { Session, Thread } from "@paddockai/client";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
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
import { agentScopeAtom } from "./agents";

/**
 * The shells of the Paddock child threads a view has seen, by their thread ref, for the readers
 * of a thread's shell (a side thread's tab, a subagent's parent). They stay out of the thread
 * lists, which list sessions.
 */
export const paddockChildShellAtom = Atom.family((key: string) =>
  Atom.writable<EnvironmentThreadShell | null, EnvironmentThreadShell | null>(
    (get) => {
      const ref = parseScopedThreadKey(key);
      if (ref !== null) get(agentScopeAtom(ref.environmentId));
      return null;
    },
    (ctx, value) => ctx.setSelf(value),
  ).pipe(Atom.keepAlive, Atom.withLabel(`web-paddock-child-shell:${key}`)),
);

const shellsByThread = new WeakMap<Thread, EnvironmentThreadShell>();

/** Publishes the shells of `threads`, child threads of `session` on `environmentId`. */
export function publishPaddockChildShells(
  environmentId: EnvironmentId,
  session: Session,
  threads: Iterable<Thread>,
) {
  const access = appAtomRegistry.get(agentScopeAtom(environmentId));
  if (!access?.sessions.has(session.id) || session.agentId !== environmentId) return;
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

/** The child thread views whose file changes stay readable, most recent last. */
const FILE_CHANGE_VIEWS = 8;
const fileChangesByView = new Map<
  string,
  {
    readonly environmentId: EnvironmentId;
    readonly signal: AbortSignal;
    readonly items: ReadonlyMap<string, PaddockFileChange>;
  }
>();
const fileChangesRevisionAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-paddock-child-file-changes"),
);

/**
 * Publishes the file changes of a child thread view (`view` names it), for the diff panel of the
 * thread it opens beside: a child thread's tool diffs open in its parent's panel. The latest few
 * views are kept.
 */
export function publishPaddockChildFileChanges(
  environmentId: EnvironmentId,
  threadId: string,
  items: ReadonlyMap<string, PaddockFileChange>,
) {
  const access = appAtomRegistry.get(agentScopeAtom(environmentId));
  if (!access) return;
  const view = `${environmentId}:${threadId}`;
  if (fileChangesByView.get(view)?.items === items) return;
  fileChangesByView.delete(view);
  fileChangesByView.set(view, { environmentId, signal: access.signal, items });
  for (const oldest of fileChangesByView.keys()) {
    if (fileChangesByView.size <= FILE_CHANGE_VIEWS) break;
    fileChangesByView.delete(oldest);
  }
  appAtomRegistry.update(fileChangesRevisionAtom, (revision) => revision + 1);
}

/** The change a child thread view published under `key` (`paddockFileChangeKey`), if any. */
export const paddockChildFileChangeAtom = Atom.family((key: string) =>
  Atom.make((get): PaddockFileChange | null => {
    get(fileChangesRevisionAtom);
    for (const { environmentId, signal, items } of fileChangesByView.values()) {
      if (get(agentScopeAtom(environmentId))?.signal !== signal) continue;
      const change = items.get(key);
      if (change !== undefined) return change;
    }
    return null;
  }).pipe(Atom.withLabel(`web-paddock-child-file-change:${key}`)),
);
