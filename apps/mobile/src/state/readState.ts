import { useAtomValue } from "@effect/atom-react";
import {
  createPadcodeReadState,
  type SessionReadState,
} from "@t3tools/client-runtime/padcode-read-state";
import { Atom } from "effect/reactivity";

import { fetchReadState, putReadState } from "../padcodeApi";
import { subscribePadcodeEvents } from "../padcodeEvents";
import { appAtomRegistry } from "./atom-registry";

const readState = createPadcodeReadState({
  registry: appAtomRegistry,
  label: "mobile",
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
  Atom.withLabel("mobile-read-state:none"),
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
