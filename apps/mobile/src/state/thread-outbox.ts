import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { SerializedAsyncQueue } from "../lib/serialized-async-queue";
import { appAtomRegistry } from "./atom-registry";
import { composerAccountAtom } from "./composerAccount";
import { createThreadOutboxManager } from "./thread-outbox-manager";
import type { QueuedThreadMessage } from "./thread-outbox-model";
import { threadOutboxStorage, flushThreadOutboxWrites } from "./thread-outbox-storage";

export * from "./thread-outbox-model";

const mutations = new SerializedAsyncQueue();
const outboxAtom = Atom.make((get) => {
  const account = get(composerAccountAtom);
  if (account === null) return null;
  return createThreadOutboxManager({
    registry: appAtomRegistry,
    mutations,
    storage: threadOutboxStorage(account.directory),
  });
}).pipe(Atom.keepAlive);
const outbox = () => appAtomRegistry.get(outboxAtom);
type Messages = Record<string, ReadonlyArray<QueuedThreadMessage>>;
const empty: Messages = {};
const queuedMessagesByThreadKeyAtom = Atom.writable(
  (get) => {
    const manager = get(outboxAtom);
    return manager ? get(manager.queuedMessagesByThreadKeyAtom) : empty;
  },
  (ctx, messages: Messages) => {
    const manager = ctx.get(outboxAtom);
    if (manager) ctx.set(manager.queuedMessagesByThreadKeyAtom, messages);
  },
);

export const threadOutboxManager = {
  queuedMessagesByThreadKeyAtom,
  load: () => outbox()?.load() ?? Promise.resolve(false),
  enqueue: (message: QueuedThreadMessage) =>
    outbox()?.enqueue(message) ?? Promise.reject(new Error("No active composer account")),
  confirmQueued: async (message: QueuedThreadMessage) => {
    const manager = outbox();
    return manager !== null && (await manager.confirmQueued(message)) && manager === outbox();
  },
  remove: (message: QueuedThreadMessage, revision?: number, canRemove?: () => boolean) =>
    outbox()?.remove(message, revision, canRemove) ?? Promise.resolve(null),
  clearEnvironment: (environmentId: EnvironmentId) =>
    outbox()?.clearEnvironment(environmentId) ?? Promise.resolve([]),
};

/** Drain queued mutations too; optimistic publication precedes the durable file write. */
export async function flushThreadOutbox(): Promise<void> {
  await mutations.run(async () => {});
  await flushThreadOutboxWrites();
}

export function enqueueThreadOutboxMessage(message: QueuedThreadMessage): Promise<void> {
  return threadOutboxManager.enqueue(message);
}

export function confirmThreadOutboxMessageQueued(message: QueuedThreadMessage): Promise<boolean> {
  return threadOutboxManager.confirmQueued(message);
}

/** Returns false if removed or if expectedRevision differs from threadOutboxRevision; otherwise rewrites the message. */
export function updateThreadOutboxMessage(
  message: QueuedThreadMessage,
  expectedRevision?: number,
): Promise<boolean> {
  return outbox()?.update(message, expectedRevision) ?? Promise.resolve(false);
}

/** Changes the message as it is when its turn comes; false when it is gone or `change` returns null. */
export function modifyThreadOutboxMessage(
  messageId: QueuedThreadMessage["messageId"],
  change: (message: QueuedThreadMessage) => QueuedThreadMessage | null,
): Promise<boolean> {
  return outbox()?.modify(messageId, change) ?? Promise.resolve(false);
}

export function threadOutboxRevision(messageId: QueuedThreadMessage["messageId"]): number {
  return outbox()?.revisionOf(messageId) ?? 0;
}

// Removal needs draft-state ownership to release files; keep that dependency outside this module.
