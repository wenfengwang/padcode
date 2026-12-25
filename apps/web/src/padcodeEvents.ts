import { EventMessage, type UserEvent } from "@t3tools/padcode-api/contract/events";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { padcodeApiUrl, padcodeRequestHeaders } from "./padcodeApi";
import { padcodeAccountSignal } from "./state/padcodeAuth";

/**
 * One subscriber of the shared `GET /events` stream. `onLoad` asks the listener to (re)load the
 * state it keeps from the API: once the stream is live after subscribing, and again whenever the
 * stream lost events (`resync`). `onEvent` delivers each change after that point, with its cursor.
 */
export interface PadcodeEventsListener {
  readonly onEvent?: (event: UserEvent, cursor: number) => void;
  readonly onLoad?: () => void;
  readonly onResume?: () => void;
}

const MIN_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

const decodeMessage = Schema.decodeUnknownOption(EventMessage);

const listeners = new Set<PadcodeEventsListener>();
let account: AbortSignal | undefined;
let source: AbortController | null = null;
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

function dispatch(id: string | null, data: string): void {
  if (id) cursor = id;
  const decoded = parse(data);
  if (Option.isNone(decoded)) return;
  retryMs = MIN_RETRY_MS;
  const event = decoded.value;
  if (event.type === "ready" || event.type === "resync") {
    const resumed = cursor !== null && event.type === "ready";
    cursor = String(event.cursor);
    const wasLive = live;
    live = true;
    if (!resumed || !wasLive) loadAll();
    else for (const listener of listeners) listener.onResume?.();
    return;
  }
  for (const listener of listeners) listener.onEvent?.(event, Number(cursor));
}

function dispatchFrame(frame: string): void {
  let id: string | null = null;
  const data: string[] = [];
  for (const line of frame.split("\n")) {
    if (line.startsWith("id:")) id = line.slice(3).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  }
  if (data.length > 0) dispatch(id, data.join("\n"));
}

async function stream(controller: AbortController): Promise<void> {
  const url = new URL(padcodeApiUrl("/events"));
  if (cursor !== null) url.searchParams.set("since", cursor);
  const response = await fetch(url, {
    headers: await padcodeRequestHeaders({ headers: { accept: "text/event-stream" } }),
    credentials: "include",
    signal: controller.signal,
  });
  if (!response.ok || response.body === null)
    throw new Error(`/events answered ${response.status}`);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += value.replaceAll("\r\n", "\n");
    let end = buffer.indexOf("\n\n");
    while (end !== -1) {
      if (source !== controller) return;
      dispatchFrame(buffer.slice(0, end));
      buffer = buffer.slice(end + 2);
      end = buffer.indexOf("\n\n");
    }
  }
}

function connect(): void {
  const controller = new AbortController();
  source = controller;
  void stream(controller)
    .catch(() => undefined)
    .then(() => {
      if (source !== controller) return;
      source = null;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (listeners.size > 0) connect();
      }, retryMs);
      retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
    });
}

function disconnect(): void {
  account?.removeEventListener("abort", disconnect);
  account = undefined;
  retryMs = MIN_RETRY_MS;
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
  const controller = source;
  source = null;
  controller?.abort();
  live = false;
  cursor = null;
}

/**
 * Subscribes to the user's Padcode events (settings, read state, GitHub). All subscribers share
 * one connection that resumes from the last cursor after a drop; it closes with the last one.
 */
export function subscribePadcodeEvents(listener: PadcodeEventsListener): () => void {
  const lifetime = padcodeAccountSignal();
  if (lifetime !== account) {
    disconnect();
    account = lifetime;
    account?.addEventListener("abort", disconnect, { once: true });
  }
  listeners.add(listener);
  if (source === null && retryTimer === null) connect();
  else if (live) listener.onLoad?.();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) disconnect();
  };
}
