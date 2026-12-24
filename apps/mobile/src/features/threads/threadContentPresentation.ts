import { PaddockError, type Session, type Thread } from "@paddockai/client";
import type { Connection } from "@paddockai/react";
import { type EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { isPaddockSessionCatchUp } from "@t3tools/client-runtime/paddock-connection-banner";
import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export type ThreadContentPresentation =
  | { readonly kind: "ready" }
  | { readonly kind: "loading" }
  | {
      readonly kind: "unavailable";
      readonly title: string;
      readonly detail: string;
    };

// Shared so the thread screen's props keep their identity across renders.
export const THREAD_CONTENT_READY: ThreadContentPresentation = { kind: "ready" };
const THREAD_CONTENT_LOADING: ThreadContentPresentation = { kind: "loading" };

export function paddockConnectionPhase(connection: Connection): EnvironmentConnectionPhase {
  switch (connection) {
    case "live":
    case "deleted":
      return "connected";
    case "connecting":
      return "connecting";
    case "reconnecting":
      return "reconnecting";
    case "error":
      return "error";
  }
}

export function paddockThreadStatusLabel(
  connection: Connection,
  retryInMs: number | null,
  loading: boolean,
  resolve: MessageResolver = m,
): string | null {
  if (isPaddockSessionCatchUp(connection, retryInMs)) return resolve(msg("Syncing messages…"));
  if (connection === "reconnecting" || connection === "connecting") {
    return resolve(msg("Reconnecting…"));
  }
  if (connection === "error") return resolve(msg("Connection lost"));
  return loading ? resolve(msg("Loading messages…")) : null;
}

function isNotFound(error: unknown): boolean {
  return error instanceof PaddockError && error.status === 404;
}

export function paddockThreadNotFound(thread: Thread | undefined, error: unknown): boolean {
  return thread === undefined && isNotFound(error);
}

export function paddockSessionDeleted(input: {
  readonly connection: Connection;
  readonly session: Session | null;
  readonly error: unknown;
  readonly threadNotFound: boolean;
}): boolean {
  return (
    input.connection === "deleted" ||
    (input.session === null && isNotFound(input.error)) ||
    input.threadNotFound
  );
}

export function projectThreadContentPresentation(input: {
  readonly hasDetail: boolean;
  readonly detailError: string | null;
  readonly detailDeleted: boolean;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly resolve?: MessageResolver;
}): ThreadContentPresentation {
  const resolve = input.resolve ?? m;
  if (input.hasDetail) {
    return THREAD_CONTENT_READY;
  }
  if (input.detailDeleted) {
    return {
      kind: "unavailable",
      title: resolve(msg("Session unavailable")),
      detail: resolve(msg("This session was deleted or is no longer available.")),
    };
  }
  if (input.detailError !== null) {
    return {
      kind: "unavailable",
      title: resolve(msg("Could not load conversation")),
      detail: input.detailError,
    };
  }
  if (
    input.connectionState === "connected" ||
    input.connectionState === "connecting" ||
    input.connectionState === "reconnecting"
  ) {
    return THREAD_CONTENT_LOADING;
  }
  return {
    kind: "unavailable",
    title: resolve(msg("Messages not cached")),
    detail: resolve(msg("Reconnect to load the conversation.")),
  };
}

export function threadSyncStatusLabel(
  status: EnvironmentThreadStatus,
  presentation: ThreadContentPresentation["kind"],
  hasError: boolean,
  resolve: MessageResolver = m,
): string | null {
  if (status !== "empty" && status !== "cached" && status !== "synchronizing") return null;
  if (presentation === "ready") {
    return hasError ? resolve(msg("Could not sync messages")) : resolve(msg("Syncing messages…"));
  }
  return presentation === "loading" ? resolve(msg("Loading messages…")) : null;
}
