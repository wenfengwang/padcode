import type { InputItem } from "@paddockai/client";
import {
  paddockQueuedInputs,
  type PaddockTimelineSink,
  type PaddockTimelineSnapshot,
} from "@t3tools/client-runtime/paddock-timeline";
import {
  usePaddockTimelineSink,
  usePublishPaddockThreadFacts as usePublishPaddockThreadFactsOf,
} from "@t3tools/client-runtime/paddock-timeline-sources";
import {
  paddockTurnChanges,
  paddockTurnChangesKey,
  type PaddockTurnChanges,
} from "@t3tools/client-runtime/paddock-turn-changes";
import type { PaddockThreadShellInputs } from "@t3tools/client-runtime/agents/thread-facts";
import { RunId } from "@t3tools/contracts";
import { useLocale, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";

import { paddockThreadNotFound } from "../features/threads/threadContentPresentation";
import { appAtomRegistry } from "./atom-registry";
import { paddockThreadFacts } from "./threads";

export interface PaddockThreadTimeline extends PaddockTimelineSnapshot {
  readonly sink: PaddockTimelineSink;
  readonly queue: ReadonlyArray<InputItem>;
  /**
   * The SDK hooks that feed the timeline. Mount them inside the component that calls
   * `usePaddockThreadTimeline`, so their layout effects run before the one handing the sink its view.
   */
  readonly sources: ReactNode;
  readonly notFound: boolean;
}

/**
 * The scoped session's main timeline, or one of its child threads by the harness's id, as T3 turn
 * items and its history paging: one snapshot of the timeline sink. A new thread starts a new sink;
 * the route's session scope is keyed by its session, so a new session mounts this hook anew.
 */
export function usePaddockThreadTimeline(threadId?: string): PaddockThreadTimeline {
  const resolve = useMessages();
  const locale = useLocale();
  const { snapshot, sink, sources, thread } = usePaddockTimelineSink({
    ...(threadId === undefined ? {} : { threadId }),
    resolve,
    locale,
  });
  return {
    ...snapshot,
    sink,
    queue: paddockQueuedInputs(snapshot.nodes),
    sources,
    notFound: threadId !== undefined && paddockThreadNotFound(thread.thread, thread.error),
  };
}

export function usePaddockTurnChanges(timeline: PaddockThreadTimeline): PaddockTurnChanges {
  const next = paddockTurnChanges(
    timeline.visibleTurnItems,
    timeline.openTurnId === null ? null : RunId.make(timeline.openTurnId),
  );
  const key = paddockTurnChangesKey(next);
  const [stable, setStable] = useState({ key, value: next });
  if (stable.key === key) return stable.value;
  setStable({ key, value: next });
  return next;
}

const newFactsOwner = () => paddockThreadFacts.owner(appAtomRegistry);

export function usePublishPaddockThreadFacts(
  timeline: PaddockThreadTimeline,
  inputs: PaddockThreadShellInputs,
): void {
  usePublishPaddockThreadFactsOf(timeline.sink, inputs, newFactsOwner);
}
