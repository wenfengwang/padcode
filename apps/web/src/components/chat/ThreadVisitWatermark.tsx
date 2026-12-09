import { useAtomValue } from "@effect/atom-react";
import { type ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useEffect } from "react";

import { getDocumentActivity, subscribeDocumentActivity } from "../../lib/documentActivity";
import { trackSessionVisit } from "../../state/readState";
import { environmentThreadShells } from "../../state/threads";

const isDocumentViewed = () => {
  const activity = getDocumentActivity();
  return activity.visible && activity.focused;
};

const documentViewedAtom = Atom.make((get) => {
  get.addFinalizer(subscribeDocumentActivity(() => get.setSelf(isDocumentViewed())));
  return isDocumentViewed();
}).pipe(Atom.withLabel("document-viewed"));

// The visit watermark is the one part of the chat view that follows the
// shell's updatedAt, which ticks while a run streams, so ChatView keeps
// reading the quiet shell.
export function ThreadVisitWatermark(props: { readonly threadRef: ScopedThreadRef }) {
  const viewed = useAtomValue(documentViewedAtom);
  const updatedAt =
    useAtomValue(environmentThreadShells.threadShellAtom(props.threadRef))?.updatedAt ?? null;
  const sessionId = props.threadRef.threadId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records the visit on the API while the user looks at the thread, again as its activity advances
  useEffect(() => {
    if (viewed) trackSessionVisit(sessionId, updatedAt);
  }, [viewed, sessionId, updatedAt]);
  return null;
}
