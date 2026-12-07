import { appAtomRegistry } from "./atom-registry";
import { modifyThreadOutboxMessage, type QueuedThreadMessage } from "./thread-outbox";
import { removeThreadOutboxMessage } from "./thread-outbox-removal";
import { dispatchingQueuedMessageIdsAtom, editingQueuedMessageIdsAtom } from "./use-thread-outbox";

function isMessageBusy(message: QueuedThreadMessage): boolean {
  return (
    appAtomRegistry.get(dispatchingQueuedMessageIdsAtom)[message.messageId] === true ||
    appAtomRegistry.get(editingQueuedMessageIdsAtom)[message.messageId] === true
  );
}

export function sendNotSentThreadMessage(message: QueuedThreadMessage): Promise<boolean> {
  return modifyThreadOutboxMessage(message.messageId, (current) => {
    if (current.notSent !== true) return null;
    const { notSent: _notSent, attemptedAt: _attemptedAt, ...queued } = current;
    return { ...queued, createdAt: new Date().toISOString() };
  });
}

export async function discardNotSentThreadMessage(message: QueuedThreadMessage): Promise<boolean> {
  if (isMessageBusy(message)) return false;
  return removeThreadOutboxMessage(message, undefined, () => !isMessageBusy(message));
}
