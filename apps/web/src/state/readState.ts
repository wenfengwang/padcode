import { useAtomValue } from "@effect/atom-react";
import {
  createPadcodeReadState,
  isSessionUnread,
  sessionVisitWatermark,
  type SessionReadState,
} from "@t3tools/client-runtime/padcode-read-state";
import { Atom } from "effect/reactivity";

import { fetchReadState, putReadState } from "../padcodeApi";
import { subscribePadcodeEvents } from "../padcodeEvents";
import { appAtomRegistry } from "../rpc/atomRegistry";

export { isSessionUnread, sessionVisitWatermark };

const readState = createPadcodeReadState({
  registry: appAtomRegistry,
  label: "web",
  fetchReadState,
  putReadState,
  subscribe: ({ onChange, onLoad }) =>
    subscribePadcodeEvents({
      onEvent: (event) => {
        if (event.type === "readState.changed") onChange(event.readState);
      },
      onLoad,
    }),
});

const noReadStateAtom = Atom.make<SessionReadState | null>(null).pipe(
  Atom.withLabel("web-read-state:none"),
);

export const {
  readStateAtom,
  startReadStateSync,
  markSessionVisited,
  trackSessionVisit,
  markSessionUnread,
  updateSessionList,
} = readState;

export function useSessionReadState(sessionId: string | null): SessionReadState | null {
  return useAtomValue(
    sessionId === null ? noReadStateAtom : readState.sessionReadStateAtom(sessionId),
  );
}

export function useReadStates(): ReadonlyMap<string, SessionReadState> {
  return useAtomValue(readState.readStateAtom);
}
