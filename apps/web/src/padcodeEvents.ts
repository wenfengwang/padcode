import { EventMessage, type UserEvent } from "@t3tools/padcode-api/contract/events";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { padcodeApiUrl } from "./padcodeApi";

/**
 * One subscriber of the shared `GET /events` stream. `onLoad` asks the listener to (re)load the
 * state it keeps from the API: once the stream is live after subscribing, and again whenever the
 * stream lost events (`resync`). `onEvent` delivers each change after that point.
 */
export interface PadcodeEventsListener {
  readonly onEvent?: (event: UserEvent) => void;
  readonly onLoad?: () => void;
}

const MIN_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

const decodeMessage = Schema.decodeUnknownOption(EventMessage);

const listeners = new Set<PadcodeEventsListener>();
let source: EventSource | null = null;
let live = false;
let cursor: string | null = null;
let retryMs = MIN_RETRY_MS;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

function parse(data: string): Option.Option<EventMessage> {
  try {
    return decodeMessage(JSON.parse(data));
  } catch {
    return Option.none();
  }
}

function loadAll(): void {
  for (const listener of listeners) listener.onLoad?.();
}

function dispatch(message: MessageEvent<string>): void {
  if (message.lastEventId) cursor = message.lastEventId;
  const decoded = parse(message.data);
  if (Option.isNone(decoded)) return;
  retryMs = MIN_RETRY_MS;
  const event = decoded.value;
  if (event.type === "ready" || event.type === "resync") {
    const resumed = cursor !== null && event.type === "ready";
    cursor = String(event.cursor);
    const wasLive = live;
    live = true;
    if (!resumed || !wasLive) loadAll();
    return;
  }
  for (const listener of listeners) listener.onEvent?.(event);
}

function connect(): void {
  const url = new URL(padcodeApiUrl("/events"));
  if (cursor !== null) url.searchParams.set("since", cursor);
  const next = new EventSource(url, { withCredentials: true });
  next.addEventListener("message", dispatch);
  next.addEventListener("error", () => {
    if (source !== next) return;
    next.close();
    source = null;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (listeners.size > 0) connect();
    }, retryMs);
    retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
  });
  source = next;
}

function disconnect(): void {
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
  source?.close();
  source = null;
  live = false;
  cursor = null;
}

/**
 * Subscribes to the user's Padcode events (settings, read state, GitHub). All subscribers share
 * one connection that resumes from the last cursor after a drop; it closes with the last one.
 */
export function subscribePadcodeEvents(listener: PadcodeEventsListener): () => void {
  listeners.add(listener);
  if (source === null && retryTimer === null) connect();
  else if (live) listener.onLoad?.();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) disconnect();
  };
}
