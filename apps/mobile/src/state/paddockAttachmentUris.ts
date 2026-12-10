import { Atom } from "effect/reactivity";

/** A Paddock message attachment's local copy (a cache file URI) by the feed's attachment id. */
export const paddockAttachmentUriAtom = Atom.family((attachmentId: string) =>
  Atom.make<string | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile-paddock-attachment:${attachmentId}`),
  ),
);
