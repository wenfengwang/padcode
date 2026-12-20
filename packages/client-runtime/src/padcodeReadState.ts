// @effect-diagnostics globalTimers:off globalDate:off - Read-state sync and visit throttling run in web and native clients, outside an Effect runtime.
import { Atom, type AtomRegistry } from "effect/reactivity";

/** A session's read state for the signed-in user, as the Padcode API keeps it. */
export interface SessionReadState {
  readonly sessionId: string;
  readonly lastVisitedAt: string | null;
  readonly markedUnread: boolean;
  readonly latestUserAuthoredMessageAt?: string;
}

export interface SessionReadStateUpdate {
  readonly lastVisitedAt?: string;
  readonly markedUnread?: boolean;
}

/** One subscriber of the app's `/events` stream, reduced to read-state changes. */
export interface ReadStateEventsListener {
  readonly onChange: (readState: SessionReadState) => void;
  readonly onLoad: () => void;
}

const VISIT_THROTTLE_MS = 10_000;
const LOAD_RETRY_MS = 5_000;
const MARKED_UNREAD_WATERMARK = new Date(0).toISOString();

const later = (left: string | null, right: string | null): string | null =>
  left === null ? right : right === null || Date.parse(left) >= Date.parse(right) ? left : right;

/**
 * Unread means the user marked the session unread, or it had activity after their last visit. A
 * session they never visited is not unread.
 */
export function isSessionUnread(
  readState: SessionReadState | null,
  lastActivityAt: string,
): boolean {
  if (readState === null) return false;
  if (readState.markedUnread) return true;
  return (
    readState.lastVisitedAt !== null &&
    Date.parse(lastActivityAt) > Date.parse(readState.lastVisitedAt)
  );
}

/** The visit watermark the unread markers compare against; a marked-unread session reads as unseen. */
export function sessionVisitWatermark(readState: SessionReadState | null): string | undefined {
  if (readState === null) return undefined;
  if (readState.markedUnread) return MARKED_UNREAD_WATERMARK;
  return readState.lastVisitedAt ?? undefined;
}

/**
 * The signed-in user's read state (visits, marked unread) kept in atoms: loaded from the API,
 * kept current from `/events`, and written through the API with the local state ahead of it.
 */
export function createPadcodeReadState(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly label: string;
  readonly fetchReadState: () => Promise<ReadonlyArray<SessionReadState>>;
  readonly putReadState: (sessionId: string, update: SessionReadStateUpdate) => Promise<unknown>;
  readonly subscribe: (listener: ReadStateEventsListener) => () => void;
}) {
  const { registry } = input;
  const empty: ReadonlyMap<string, SessionReadState> = new Map();
  const readStateAtom = Atom.make(empty).pipe(
    Atom.keepAlive,
    Atom.withLabel(`${input.label}-read-state`),
  );
  const sessionReadStateAtom = Atom.family((sessionId: string) =>
    Atom.make((get): SessionReadState | null => get(readStateAtom).get(sessionId) ?? null).pipe(
      Atom.withLabel(`${input.label}-read-state:${sessionId}`),
    ),
  );

  const apply = (readState: SessionReadState): void => {
    const next = new Map(registry.get(readStateAtom));
    next.set(readState.sessionId, readState);
    registry.set(readStateAtom, next);
  };

  let reload: (() => void) | null = null;

  /** Loads the user's read state and keeps it current from `/events` until the returned stop runs. */
  const startReadStateSync = (): (() => void) => {
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let duringLoad: SessionReadState[] | null = null;
    const load = () => {
      clearTimeout(retry);
      const received: SessionReadState[] = [];
      duringLoad = received;
      input.fetchReadState().then(
        (entries) => {
          if (stopped || duringLoad !== received) return;
          duringLoad = null;
          const next = new Map(entries.map((entry) => [entry.sessionId, entry]));
          for (const entry of received) next.set(entry.sessionId, entry);
          registry.set(readStateAtom, next);
        },
        () => {
          if (!stopped && duringLoad === received) retry = setTimeout(load, LOAD_RETRY_MS);
        },
      );
    };
    reload = load;
    const unsubscribe = input.subscribe({
      onChange: (readState) => {
        duringLoad?.push(readState);
        apply(readState);
      },
      onLoad: load,
    });
    return () => {
      stopped = true;
      clearTimeout(retry);
      if (reload === load) reload = null;
      unsubscribe();
      for (const visit of trailingVisits.values()) clearTimeout(visit);
      trailingVisits.clear();
      lastVisitSentAt.clear();
      registry.set(readStateAtom, empty);
    };
  };

  const send = (sessionId: string, update: SessionReadStateUpdate): void => {
    input.putReadState(sessionId, update).catch(() => reload?.());
  };

  const applyLocally = (sessionId: string, update: SessionReadStateUpdate): void => {
    const previous = registry.get(readStateAtom).get(sessionId) ?? null;
    apply({
      ...previous,
      sessionId,
      lastVisitedAt: later(previous?.lastVisitedAt ?? null, update.lastVisitedAt ?? null),
      markedUnread: update.markedUnread ?? previous?.markedUnread ?? false,
    });
  };

  const visitUpdate = (lastActivityAt: string | null): SessionReadStateUpdate => {
    const now = new Date().toISOString();
    return { lastVisitedAt: later(now, lastActivityAt) ?? now, markedUnread: false };
  };

  const lastVisitSentAt = new Map<string, number>();
  const trailingVisits = new Map<string, ReturnType<typeof setTimeout>>();

  const cancelTrailingVisit = (sessionId: string): void => {
    clearTimeout(trailingVisits.get(sessionId));
    trailingVisits.delete(sessionId);
  };

  return {
    readStateAtom,
    sessionReadStateAtom,
    startReadStateSync,
    /** Records that the user saw the session up to now (or its later `lastActivityAt`). */
    markSessionVisited: (sessionId: string, lastActivityAt: string | null): void => {
      cancelTrailingVisit(sessionId);
      const update = visitUpdate(lastActivityAt);
      applyLocally(sessionId, update);
      lastVisitSentAt.set(sessionId, Date.now());
      send(sessionId, update);
    },
    /**
     * Records a visit while the user watches a session whose activity keeps advancing. The local
     * state follows every call; the API hears at most every 10 seconds, the last call always.
     */
    trackSessionVisit: (sessionId: string, lastActivityAt: string | null): void => {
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
    },
    markSessionUnread: (sessionId: string): void => {
      cancelTrailingVisit(sessionId);
      applyLocally(sessionId, { markedUnread: true });
      send(sessionId, { markedUnread: true });
    },
  };
}
