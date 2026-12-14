import type { ComposerContextRecord } from "@t3tools/contracts";
import {
  formatComposerContextHref,
  replaceComposerContextReferences,
  sanitizeComposerContextLabel,
} from "@t3tools/shared/composerContextReferences";

const nameKey = (name: string) => name.toLowerCase();

/** `name`, or the first `stem-N.ext` (N from 2) that no name in `taken` has, ignoring case. */
export function uniqueAttachmentName(name: string, taken: Iterable<string>): string {
  const keys = new Set(Array.from(taken, nameKey));
  if (!keys.has(nameKey(name))) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  for (let counter = 2; ; counter += 1) {
    const candidate = `${stem}-${counter}${extension}`;
    if (!keys.has(nameKey(candidate))) return candidate;
  }
}

/**
 * Names for one message's attachments, in order. Paddock refuses a message with two attachments
 * of one name, and clipboard images all arrive as image.png: the first keeps its name, a repeat
 * gets a counter (image.png, image-2.png). `reserved` are names the message already has.
 */
export function uniqueAttachmentNames(
  names: ReadonlyArray<string>,
  reserved: ReadonlyArray<string> = [],
): string[] {
  const taken = new Set([...reserved, ...names].map(nameKey));
  const kept = new Set(reserved.map(nameKey));
  return names.map((name) => {
    if (!kept.has(nameKey(name))) {
      kept.add(nameKey(name));
      return name;
    }
    const unique = uniqueAttachmentName(name, taken);
    taken.add(nameKey(unique));
    return unique;
  });
}

/**
 * A message with its attachments under the names `uniqueAttachmentNames` gives them. The context
 * record and the chips of a renamed attachment take its new name, so the sent message shows the
 * name the agent gets.
 */
export function withUniqueAttachmentNames<A extends { readonly id: string; readonly name: string }>(
  message: {
    readonly text: string;
    readonly records: ReadonlyArray<ComposerContextRecord>;
    readonly attachments: ReadonlyArray<A>;
  },
  reserved: ReadonlyArray<string> = [],
): { text: string; records: ReadonlyArray<ComposerContextRecord>; attachments: ReadonlyArray<A> } {
  const names = uniqueAttachmentNames(
    message.attachments.map((attachment) => attachment.name),
    reserved,
  );
  const renamed = new Map<string, string>();
  const attachments = message.attachments.map((attachment, index) => {
    const name = names[index]!;
    if (name === attachment.name) return attachment;
    renamed.set(attachment.id, name);
    return { ...attachment, name };
  });
  if (renamed.size === 0) return message;
  const chips = new Map<string, string>();
  const records = message.records.map((record) => {
    if (record.kind !== "image" && record.kind !== "file") return record;
    if (!("attachmentId" in record)) return record;
    const name = renamed.get(record.attachmentId);
    if (name === undefined) return record;
    const label = sanitizeComposerContextLabel(name, record.kind);
    chips.set(record.contextId, label);
    return { ...record, name, label };
  });
  const text =
    chips.size === 0
      ? message.text
      : replaceComposerContextReferences(message.text, (occurrence) => {
          const label = chips.get(occurrence.contextId);
          if (label === undefined) return occurrence.source;
          const href = formatComposerContextHref(occurrence.kind, occurrence.contextId);
          return `${occurrence.image ? "!" : ""}[${label}](${href})`;
        });
  return { text, records, attachments };
}
