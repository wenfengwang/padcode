import { useAtomValue } from "@effect/atom-react";
import { useEffect, useState } from "react";
import type { QueuedRunStatus } from "@t3tools/client-runtime/queued-run-edit";
import type { RunId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import {
  createPadcodeFollowUpQueues,
  type FollowUpQueue,
} from "@t3tools/client-runtime/padcode-follow-up-queue";

import { fetchFollowUpAttachment, fetchFollowUpQueues } from "../padcodeApi";
import { subscribePadcodeEvents } from "../padcodeEvents";
import { appAtomRegistry } from "../rpc/atomRegistry";

const followUpQueues = createPadcodeFollowUpQueues({
  registry: appAtomRegistry,
  label: "web",
  fetchQueues: fetchFollowUpQueues,
  subscribe: ({ onChange, onLoad }) =>
    subscribePadcodeEvents({
      onEvent: (event) => {
        if (event.type === "queue.changed") onChange(event.queue);
      },
      onLoad,
    }),
});

export const {
  startFollowUpQueueSync,
  applyQueue: applyFollowUpQueue,
  queuesAtom: followUpQueuesAtom,
} = followUpQueues;

export function useFollowUpQueue(sessionId: string): FollowUpQueue {
  return useAtomValue(followUpQueues.sessionQueueAtom(sessionId));
}

/** Runs a queue call and shows its answer right away; `/events` brings the same queue to other devices. */
export async function updateFollowUpQueue(call: Promise<FollowUpQueue>): Promise<FollowUpQueue> {
  const queue = await call;
  applyFollowUpQueue(queue);
  return queue;
}

/** The queued follow-ups as queued runs, for the queued-message edit that watches them. */
export const followUpRunsAtom = Atom.family((sessionId: string) =>
  Atom.make((get): ReadonlyArray<QueuedRunStatus> =>
    get(followUpQueues.sessionQueueAtom(sessionId)).messages.map((message) => ({
      id: message.messageId as RunId,
      status: message.sending ? "sending" : "queued",
    })),
  ),
);

export interface FollowUpImage {
  readonly messageId: string;
  readonly index: number;
  readonly name: string;
  readonly mediaType: string;
  readonly updatedAt: string;
}

const MAX_IMAGE_URLS = 64;
const imageUrls = new Map<string, Promise<string | null>>();

export const followUpImageKey = (sessionId: string, image: FollowUpImage) =>
  `${sessionId}/${image.messageId}/${image.index}/${image.updatedAt}`;

function followUpImageUrl(sessionId: string, image: FollowUpImage): Promise<string | null> {
  const key = followUpImageKey(sessionId, image);
  const known = imageUrls.get(key);
  if (known !== undefined) return known;
  const url = fetchFollowUpAttachment(sessionId, image.messageId, image)
    .then((file) => URL.createObjectURL(new Blob([file], { type: image.mediaType })))
    .catch(() => null);
  imageUrls.set(key, url);
  if (imageUrls.size > MAX_IMAGE_URLS) {
    const [oldest, evicted] = imageUrls.entries().next().value!;
    imageUrls.delete(oldest);
    void evicted.then((stale) => {
      if (stale !== null) URL.revokeObjectURL(stale);
    });
  }
  return url;
}

/** Object URLs of queued images, read through the API with the app's credentials. */
export function useFollowUpImageUrls(
  sessionId: string,
  images: ReadonlyArray<FollowUpImage>,
): ReadonlyMap<string, string> {
  const wanted = JSON.stringify(images);
  const [urls, setUrls] = useState<ReadonlyMap<string, string>>(() => new Map());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads queued images through the API (cookie or desktop bearer) into object URLs
  useEffect(() => {
    let cancelled = false;
    const list = JSON.parse(wanted) as ReadonlyArray<FollowUpImage>;
    void Promise.all(
      list.map(async (image) => {
        const url = await followUpImageUrl(sessionId, image);
        return url === null ? [] : [[followUpImageKey(sessionId, image), url] as const];
      }),
    ).then((entries) => {
      if (!cancelled) setUrls(new Map(entries.flat()));
    });
    return () => {
      cancelled = true;
    };
  }, [sessionId, wanted]);
  return urls;
}
