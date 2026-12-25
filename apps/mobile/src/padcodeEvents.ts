import { EventMessage, type UserEvent } from "@t3tools/padcode-api/contract/events";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { fetch as expoFetch } from "expo/fetch";

import {
  authorizationHeaders,
  padcodeApiUrl,
  padcodeBearerToken,
  reportPadcodeUnauthorized,
} from "./padcodeApi";

/**
 * One subscriber of the shared `GET /events` stream. `onLoad` asks the listener to (re)load the
 * state it keeps from the API: once the stream is live after subscribing, and again whenever the
 * stream lost events (`resync`). `onEvent` delivers each change after that point, with its cursor.
 */
export interface PadcodeEventsListener {
  readonly onEvent?: (event: UserEvent, cursor: number) => void;
  readonly onLoad?: () => void;
  /** The stream resumed without a gap; consumers of invalidations can retry a missed read. */
  readonly onResume?: () => void;
}

export interface ServerSentEvent {
  readonly id: string | null;
  readonly data: string;
}

/** Splits a `text/event-stream` body into events as its chunks arrive. */
export class ServerSentEventParser {
  #buffer = "";
  #data: string[] = [];
  #id: string | null = null;

  push(chunk: string): ReadonlyArray<ServerSentEvent> {
    this.#buffer += chunk;
    const events: ServerSentEvent[] = [];
    let end = this.#buffer.search(/\r\n|\r|\n/);
    while (end >= 0) {
      const line = this.#buffer.slice(0, end);
      const breakLength = this.#buffer.startsWith("\r\n", end) ? 2 : 1;
      if (breakLength === 1 && this.#buffer[end] === "\r" && end + 1 === this.#buffer.length) break;
      this.#buffer = this.#buffer.slice(end + breakLength);
      if (line === "") {
        if (this.#data.length > 0) events.push({ id: this.#id, data: this.#data.join("\n") });
        this.#data = [];
      } else if (!line.startsWith(":")) {
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const raw = colon < 0 ? "" : line.slice(colon + 1);
        const value = raw.startsWith(" ") ? raw.slice(1) : raw;
        if (field === "data") this.#data.push(value);
        else if (field === "id" && !value.includes("\0")) this.#id = value;
      }
      end = this.#buffer.search(/\r\n|\r|\n/);
    }
    return events;
  }
}

const MIN_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

const decodeMessage = Schema.decodeUnknownOption(EventMessage);

const listeners = new Set<PadcodeEventsListener>();
let connection: AbortController | null = null;
let streamToken: string | null = null;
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

function dispatch(message: ServerSentEvent): void {
  if (message.id) cursor = message.id;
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
    else for (const listener of listeners) listener.onResume?.();
    return;
  }
  for (const listener of listeners) listener.onEvent?.(event, Number(cursor));
}

async function stream(controller: AbortController): Promise<void> {
  const url = new URL(padcodeApiUrl("/events"));
  if (cursor !== null) url.searchParams.set("since", cursor);
  const token = streamToken;
  const response = await expoFetch(url.toString(), {
    headers: { accept: "text/event-stream", ...authorizationHeaders(token) },
    signal: controller.signal,
  });
  if (response.status === 401) reportPadcodeUnauthorized(token);
  if (!response.ok || response.body === null) {
    throw new Error(`/events failed with HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parser = new ServerSentEventParser();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    for (const event of parser.push(decoder.decode(value, { stream: true }))) {
      if (connection !== controller || token !== padcodeBearerToken()) return;
      dispatch(event);
    }
  }
}

function scheduleRetry(): void {
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (listeners.size > 0) connect();
  }, retryMs);
  retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
}

function connect(): void {
  const token = padcodeBearerToken();
  if (streamToken !== token) disconnect();
  streamToken = token;
  const controller = new AbortController();
  connection = controller;
  stream(controller).then(
    () => {
      if (connection !== controller) return;
      connection = null;
      scheduleRetry();
    },
    () => {
      if (connection !== controller) return;
      connection = null;
      scheduleRetry();
    },
  );
}

/** Drops the current stream and resumes from the cursor right away (the app returned to the foreground). */
export function reconnectPadcodeEvents(): void {
  if (listeners.size === 0) return;
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
  connection?.abort();
  retryMs = MIN_RETRY_MS;
  connect();
}

function disconnect(): void {
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
  connection?.abort();
  connection = null;
  streamToken = null;
  live = false;
  cursor = null;
}

/**
 * Subscribes to the user's Padcode events (settings, read state, GitHub). All subscribers share
 * one streaming request that resumes from the last cursor after a drop; it closes with the last
 * subscriber.
 */
export function subscribePadcodeEvents(listener: PadcodeEventsListener): () => void {
  listeners.add(listener);
  if ((connection === null && retryTimer === null) || streamToken !== padcodeBearerToken())
    connect();
  else if (live) listener.onLoad?.();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) disconnect();
  };
}
