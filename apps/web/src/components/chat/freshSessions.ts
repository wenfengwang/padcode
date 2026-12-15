import { useAtomValue } from "@effect/atom-react";
import { type Attachments, newMessageId, type Session } from "@paddockai/client";
import {
  clearedSessionRequest,
  paddockSendRefused,
} from "@t3tools/client-runtime/paddock-sessions";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readPaddockClient } from "../../state/paddockClient";

/** The message a `/clear` sends as the first one of the linked session, while that create is out. */
export interface FreshSessionSend {
  readonly messageId: string;
  readonly text: string;
  readonly metadata: Record<string, unknown> | undefined;
  readonly sentAt: string;
  readonly failed: boolean;
}

/**
 * Threads armed by `/clear`, keyed by thread, each with the send that starts its linked session
 * while that create is out. The send belongs to the thread it was typed in, whatever is on screen.
 */
const freshSessionsAtom = Atom.make<
  Readonly<Record<string, { readonly send: FreshSessionSend | null }>>
>({}).pipe(Atom.keepAlive);

function setFreshSession(threadKey: string, send: FreshSessionSend | null | undefined): void {
  const { [threadKey]: _current, ...rest } = appAtomRegistry.get(freshSessionsAtom);
  appAtomRegistry.set(
    freshSessionsAtom,
    send === undefined ? rest : { ...rest, [threadKey]: { send } },
  );
}

export function armFreshSession(threadKey: string): void {
  if (appAtomRegistry.get(freshSessionsAtom)[threadKey] !== undefined) return;
  setFreshSession(threadKey, null);
}

/** Keeps the current session, unless the send that starts the linked one is out. */
export function disarmFreshSession(threadKey: string): void {
  if (appAtomRegistry.get(freshSessionsAtom)[threadKey]?.send !== null) return;
  setFreshSession(threadKey, undefined);
}

export function useFreshSessionArmed(threadKey: string): boolean {
  return useAtomValue(freshSessionsAtom, (all) => all[threadKey] !== undefined);
}

export function useFreshSessionSend(threadKey: string): FreshSessionSend | null {
  return useAtomValue(freshSessionsAtom, (all) => all[threadKey]?.send ?? null);
}

/**
 * Creates the session `/clear` armed in `threadKey`, with the message: the thread keeps its arm and
 * the send until the create resolves. Created, the thread is disarmed; refused, the send goes and
 * the arm stays; otherwise the send stays failed for `retry` (the same create) or `discard`.
 */
export function sendInFreshSession(input: {
  readonly threadKey: string;
  readonly cleared: Session;
  readonly text: string;
  readonly attachments: Attachments;
  readonly metadata: Record<string, unknown> | undefined;
  readonly created: (sessionId: string) => void;
  readonly refused: (error: unknown) => void;
  readonly failed: (error: unknown, retry: () => void, discard: () => void) => void;
}): void {
  const { threadKey, text, metadata } = input;
  const messageId = newMessageId();
  const request = clearedSessionRequest(input.cleared, {
    messageId,
    text,
    ...(input.attachments.length > 0 ? { attachments: input.attachments } : {}),
    ...(metadata === undefined ? {} : { metadata }),
  });
  const send: FreshSessionSend = {
    messageId,
    text,
    metadata,
    sentAt: new Date().toISOString(),
    failed: false,
  };
  const discard = () => setFreshSession(threadKey, null);
  const attempt = () => {
    setFreshSession(threadKey, send);
    readPaddockClient()
      .agent(input.cleared.agentId)
      .sessions.create(request)
      .then(
        (created) => {
          setFreshSession(threadKey, undefined);
          input.created(created.session.id);
        },
        (error: unknown) => {
          if (paddockSendRefused(error)) {
            discard();
            input.refused(error);
            return;
          }
          setFreshSession(threadKey, { ...send, failed: true });
          input.failed(error, attempt, discard);
        },
      );
  };
  attempt();
}
