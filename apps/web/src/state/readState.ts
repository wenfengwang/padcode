import { useAtomValue } from "@effect/atom-react";
import type { ReadState, ReadStateUpdate } from "@t3tools/padcode-api/contract/readState";
import { Atom } from "effect/reactivity";

import { fetchReadState, putReadState } from "../padcodeApi";
import { subscribePadcodeEvents } from "../padcodeEvents";
import { appAtomRegistry } from "../rpc/atomRegistry";

const VISIT_THROTTLE_MS = 10_000;
const LOAD_RETRY_MS = 5_000;
const MARKED_UNREAD_WATERMARK = new Date(0).toISOString();

const EMPTY_READ_STATE: ReadonlyMap<string, ReadState> = new Map();

const readStateAtom = Atom.make(EMPTY_READ_STATE).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-read-state"),
);

const sessionReadStateAtom = Atom.family((sessionId: string) =>
  Atom.make((get): ReadState | null => get(readStateAtom).get(sessionId) ?? null).pipe(
    Atom.withLabel(`web-read-state:${sessionId}`),
  ),
);

const noReadStateAtom = Atom.make<ReadState | null>(null).pipe(
  Atom.withLabel("web-read-state:none"),
);

const later = (left: string | null, right: string | null): string | null =>
  left === null ? right : right === null || Date.parse(left) >= Date.parse(right) ? left : right;

function apply(readState: ReadState): void {
  const next = new Map(appAtomRegistry.get(readStateAtom));
  next.set(readState.sessionId, readState);
  appAtomRegistry.set(readStateAtom, next);
}

let reload: (() => void) | null = null;

/** Loads the user's read state and keeps it current from `/events` until the returned stop runs. */
export function startReadStateSync(): () => void {
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let duringLoad: ReadState[] | null = null;
  const load = () => {
    clearTimeout(retry);
    const received: ReadState[] = [];
    duringLoad = received;
    fetchReadState().then(
      (entries) => {
        if (stopped || duringLoad !== received) return;
        duringLoad = null;
        const next = new Map(entries.map((entry) => [entry.sessionId, entry]));
        for (const entry of received) next.set(entry.sessionId, entry);
        appAtomRegistry.set(readStateAtom, next);
      },
      () => {
        if (!stopped && duringLoad === received) retry = setTimeout(load, LOAD_RETRY_MS);
      },
    );
  };
  reload = load;
  const unsubscribe = subscribePadcodeEvents({
    onEvent: (event) => {
      if (event.type !== "readState.changed") return;
      duringLoad?.push(event.readState);
      apply(event.readState);
    },
    onLoad: load,
  });
  return () => {
    stopped = true;
    clearTimeout(retry);
    if (reload === load) reload = null;
    unsubscribe();
    appAtomRegistry.set(readStateAtom, EMPTY_READ_STATE);
  };
}

/**
 * Unread means the user marked the session unread, or it had activity after their last visit. A
 * session they never visited is not unread.
 */
export function isSessionUnread(readState: ReadState | null, lastActivityAt: string): boolean {
  if (readState === null) return false;
  if (readState.markedUnread) return true;
  return (
    readState.lastVisitedAt !== null &&
    Date.parse(lastActivityAt) > Date.parse(readState.lastVisitedAt)
  );
}

/** The visit watermark the unread markers compare against; a marked-unread session reads as unseen. */
export function sessionVisitWatermark(readState: ReadState | null): string | undefined {
  if (readState === null) return undefined;
  if (readState.markedUnread) return MARKED_UNREAD_WATERMARK;
  return readState.lastVisitedAt ?? undefined;
}

export function useSessionReadState(sessionId: string | null): ReadState | null {
  return useAtomValue(sessionId === null ? noReadStateAtom : sessionReadStateAtom(sessionId));
}

export function useReadStates(): ReadonlyMap<string, ReadState> {
  return useAtomValue(readStateAtom);
}

function send(sessionId: string, update: ReadStateUpdate): void {
  putReadState(sessionId, update).catch(() => reload?.());
}

function applyLocally(sessionId: string, update: ReadStateUpdate): void {
  const previous = appAtomRegistry.get(readStateAtom).get(sessionId) ?? null;
  apply({
    sessionId,
    lastVisitedAt: later(previous?.lastVisitedAt ?? null, update.lastVisitedAt ?? null),
    markedUnread: update.markedUnread ?? previous?.markedUnread ?? false,
  });
}

function visitUpdate(lastActivityAt: string | null): ReadStateUpdate {
  const now = new Date().toISOString();
  return { lastVisitedAt: later(now, lastActivityAt) ?? now, markedUnread: false };
}

const lastVisitSentAt = new Map<string, number>();
const trailingVisits = new Map<string, ReturnType<typeof setTimeout>>();

function cancelTrailingVisit(sessionId: string): void {
  clearTimeout(trailingVisits.get(sessionId));
  trailingVisits.delete(sessionId);
}

/** Records that the user saw the session up to now (or its later `lastActivityAt`). */
export function markSessionVisited(sessionId: string, lastActivityAt: string | null): void {
  cancelTrailingVisit(sessionId);
  const update = visitUpdate(lastActivityAt);
  applyLocally(sessionId, update);
  lastVisitSentAt.set(sessionId, Date.now());
  send(sessionId, update);
}

/**
 * Records a visit while the user watches a session whose activity keeps advancing. The local
 * state follows every call; the API hears at most every 10 seconds, the last call always.
 */
export function trackSessionVisit(sessionId: string, lastActivityAt: string | null): void {
  const update = visitUpdate(lastActivityAt);
  applyLocally(sessionId, update);
  cancelTrailingVisit(sessionId);
  const wait = (lastVisitSentAt.get(sessionId) ?? 0) + VISIT_THROTTLE_MS - Date.now();
  const sendNow = () => {
    trailingVisits.delete(sessionId);
    lastVisitSentAt.set(sessionId, Date.now());
    send(sessionId, update);
  };
  if (wait <= 0) sendNow();
  else trailingVisits.set(sessionId, setTimeout(sendNow, wait));
}

export function markSessionUnread(sessionId: string): void {
  cancelTrailingVisit(sessionId);
  applyLocally(sessionId, { markedUnread: true });
  send(sessionId, { markedUnread: true });
}
