import { createPadcodeReadState } from "@t3tools/client-runtime/padcode-read-state";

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

export const {
  readStateAtom,
  startReadStateSync,
  markSessionVisited,
  trackSessionVisit,
  markSessionUnread,
} = readState;
