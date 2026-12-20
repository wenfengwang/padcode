// @effect-diagnostics globalTimers:off - Queue sync runs in web and native clients, outside an Effect runtime.
import type { Session } from "@paddockai/client";
import type { ChatAttachment } from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { type M, mFallback, msg } from "gt-i18n";

import { sentMessageView } from "./sentAttachment.ts";
import { paddockMessageView } from "./paddockTimeline.ts";

export interface QueuedFollowUpAttachment {
  readonly name: string;
  readonly mediaType: string;
  readonly size: number;
}

/** A follow-up the user queued on the Padcode server; it is sent as its own turn. */
export interface QueuedFollowUp {
  readonly messageId: string;
  readonly text: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly attachments: ReadonlyArray<QueuedFollowUpAttachment>;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly sending: boolean;
}

/** One thread's follow-up queue as the Padcode API keeps it, in send order. */
export interface FollowUpQueue {
  readonly sessionId: string;
  readonly revision: number;
  readonly held: boolean;
  readonly messages: ReadonlyArray<QueuedFollowUp>;
}

/** One subscriber of the app's `/events` stream, reduced to queue changes. */
export interface FollowUpQueueEventsListener {
  readonly onChange: (queue: FollowUpQueue) => void;
  readonly onLoad: () => void;
}

const queuedAttachmentId = (messageId: string, index: number) => `${messageId}:${index}`;

export const queuedAttachmentIndex = (attachmentId: string) =>
  Number(attachmentId.slice(attachmentId.lastIndexOf(":") + 1));

/**
 * A queued follow-up as people read it: its written text, its context with each chip bound to the
 * attachment it claimed, and those attachments; each id names the attachment's index on the server.
 */
export function queuedFollowUpMessage(
  message: Pick<QueuedFollowUp, "messageId" | "text" | "metadata" | "attachments">,
) {
  return sentMessageView(
    paddockMessageView(message.text, message.metadata),
    message.attachments,
    message.attachments.map((_, index) => queuedAttachmentId(message.messageId, index)),
  );
}

/** A queued message's attachments as chat attachments; each id names the attachment's index on the server. */
export function queuedChatAttachments(
  message: Pick<QueuedFollowUp, "messageId" | "text" | "metadata" | "attachments">,
): ReadonlyArray<ChatAttachment> {
  return queuedFollowUpMessage(message).attachments;
}

const LOAD_RETRY_MS = 5_000;

const emptyFollowUpQueue = (sessionId: string): FollowUpQueue => ({
  sessionId,
  revision: 0,
  held: false,
  messages: [],
});

/**
 * The user's follow-up queues kept in atoms: loaded from the API, kept current from `/events` and
 * from each API call's answer; an answer older than the queue already kept is ignored.
 */
export function createPadcodeFollowUpQueues(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly label: string;
  readonly fetchQueues: () => Promise<ReadonlyArray<FollowUpQueue>>;
  readonly subscribe: (listener: FollowUpQueueEventsListener) => () => void;
}) {
  const { registry } = input;
  const empty: ReadonlyMap<string, FollowUpQueue> = new Map();
  const queuesAtom = Atom.make(empty).pipe(
    Atom.keepAlive,
    Atom.withLabel(`${input.label}-follow-up-queues`),
  );
  const sessionQueueAtom = Atom.family((sessionId: string) =>
    Atom.make(
      (get): FollowUpQueue => get(queuesAtom).get(sessionId) ?? emptyFollowUpQueue(sessionId),
    ).pipe(Atom.withLabel(`${input.label}-follow-up-queue:${sessionId}`)),
  );

  const applyQueue = (queue: FollowUpQueue): void => {
    const current = registry.get(queuesAtom);
    if ((current.get(queue.sessionId)?.revision ?? 0) > queue.revision) return;
    registry.set(queuesAtom, new Map(current).set(queue.sessionId, queue));
  };

  let account = 0;
  let duringLoad: FollowUpQueue[] | null = null;
  const changed = (queue: FollowUpQueue) => {
    duringLoad?.push(queue);
    applyQueue(queue);
  };
  const updateQueue = async <A extends FollowUpQueue | { readonly queue: FollowUpQueue }>(
    call: Promise<A>,
  ): Promise<A> => {
    const current = account;
    const answer = await call;
    if (account !== current) throw new Error("This account is no longer signed in.");
    changed("queue" in answer ? answer.queue : answer);
    return answer;
  };

  /** Loads the user's queues and keeps them current from `/events` until the returned stop runs. */
  const startFollowUpQueueSync = (): (() => void) => {
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      clearTimeout(retry);
      const received: FollowUpQueue[] = [];
      duringLoad = received;
      input.fetchQueues().then(
        (queues) => {
          if (stopped || duringLoad !== received) return;
          duringLoad = null;
          registry.set(queuesAtom, new Map(queues.map((queue) => [queue.sessionId, queue])));
          for (const queue of received) applyQueue(queue);
        },
        () => {
          if (!stopped && duringLoad === received) retry = setTimeout(load, LOAD_RETRY_MS);
        },
      );
    };
    const unsubscribe = input.subscribe({
      onChange: changed,
      onLoad: load,
    });
    return () => {
      stopped = true;
      account += 1;
      duringLoad = null;
      clearTimeout(retry);
      unsubscribe();
      registry.set(queuesAtom, empty);
    };
  };

  return { queuesAtom, sessionQueueAtom, applyQueue, updateQueue, startFollowUpQueueSync };
}

/** The same two session facts that keep the dispatcher from starting a follow-up. */
export function followUpWaitReason(
  queue: FollowUpQueue,
  summary: Pick<Session["summary"], "running" | "queued"> | undefined,
  resolve: M = mFallback,
): string | null {
  if (queue.held || queue.messages[0]?.sending !== false || !summary) return null;
  if (summary.running) return resolve(msg("Waiting for the current turn to finish"));
  return summary.queued > 0 ? resolve(msg("Waiting for earlier input to be processed")) : null;
}

export type FollowUpAlertState = "pending" | "held" | "none";

/** "pending" while the server still sends queued follow-ups by itself, "held" while they wait on the user. */
export function followUpAlertState(queue: FollowUpQueue | undefined): FollowUpAlertState {
  if (queue === undefined || queue.messages.length === 0) return "none";
  return queue.held ? "held" : "pending";
}

/** A completion seen while follow-ups are pending alerts once they are held, or never if another follows. */
export function followUpCompletion<Completion>(input: {
  readonly deferred: Completion | null;
  readonly completion: Completion | null;
  readonly fresh: boolean;
  readonly followUps: FollowUpAlertState;
}): { readonly deferred: Completion | null; readonly alert: boolean } {
  if (input.completion === null) return { deferred: null, alert: false };
  if (input.deferred === input.completion) {
    return input.followUps === "held"
      ? { deferred: null, alert: true }
      : { deferred: input.deferred, alert: false };
  }
  if (!input.fresh) return { deferred: null, alert: false };
  return input.followUps === "pending"
    ? { deferred: input.completion, alert: false }
    : { deferred: null, alert: true };
}

export type FollowUpBehavior = "queue" | "steer";

/**
 * How a send goes out: queued on the server or steered into the running turn. With no turn
 * running it queues behind messages already queued (which it resumes), else it is sent at once.
 */
export function resolveFollowUpDispatch(input: {
  readonly defaultBehavior: FollowUpBehavior;
  readonly invert: boolean;
  readonly running: boolean;
  readonly queued: number;
}): FollowUpBehavior {
  if (!input.running) return input.queued === 0 ? "steer" : "queue";
  if (!input.invert) return input.defaultBehavior;
  return input.defaultBehavior === "queue" ? "steer" : "queue";
}
