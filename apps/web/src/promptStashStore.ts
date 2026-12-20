import {
  ComposerContextRecord,
  ForwardCompatibleArray,
  PastedTextAttachmentSource,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { create } from "zustand";

import { PersistedComposerImageAttachment } from "./composerDraftStore";
import { createMemoryStorage, type StateStorage } from "./lib/storage";
import { createStashFileStore } from "./promptStashFiles";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { padcodeUserIdAtom } from "./state/padcodeAuth";

export function promptStashStorageKey(userId: string) {
  return `t3code:prompt-stash:v2:${encodeURIComponent(userId)}`;
}
const PROMPT_STASH_STORAGE_VERSION = 2;

// A sanity bound; storage quota is the real limit and reports its own failure.
export const MAX_STASH_ENTRIES = 100;
// Share localStorage's ~5MB quota with drafts; record oversized attachments in droppedImageNames.
export const MAX_STASH_ENTRY_ATTACHMENT_CHARS = 2_700_000;

const StashedFile = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  source: Schema.optional(PastedTextAttachmentSource),
});
export type StashedFile = typeof StashedFile.Type;

const StashEntrySchema = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.String,
  prompt: Schema.String,
  attachments: Schema.Array(PersistedComposerImageAttachment),
  files: Schema.optionalKey(Schema.Array(StashedFile)),
  droppedImageNames: Schema.Array(Schema.String),
  unreadableImageNames: Schema.optionalKey(Schema.Array(Schema.String)),
  pendingImageCount: Schema.optionalKey(Schema.Number),
  records: Schema.optionalKey(ForwardCompatibleArray(ComposerContextRecord)),
});
export type PromptStashEntry = typeof StashEntrySchema.Type;

const PersistedPromptStashState = Schema.Struct({
  entries: Schema.Array(StashEntrySchema),
});
type PersistedPromptStashState = typeof PersistedPromptStashState.Type;

const decodePersistedPromptStashState = Schema.decodeUnknownSync(PersistedPromptStashState);

// Encoders cannot survive reload; clear orphaned counts so entries remain restorable.
function clearOrphanedPendingImages(entry: PromptStashEntry): PromptStashEntry {
  if (!entry.pendingImageCount) return entry;
  return {
    ...entry,
    pendingImageCount: 0,
    unreadableImageNames: [
      ...(entry.unreadableImageNames ?? []),
      ...Array.from(
        { length: entry.pendingImageCount },
        (_, index) => `image ${index + 1} (not saved before reload)`,
      ),
    ],
  };
}

export function partitionStashAttachments(
  attachments: ReadonlyArray<PersistedComposerImageAttachment>,
): {
  kept: PersistedComposerImageAttachment[];
  droppedNames: string[];
} {
  const kept: PersistedComposerImageAttachment[] = [];
  const droppedNames: string[] = [];
  let usedChars = 0;
  for (const attachment of attachments) {
    if (usedChars + attachment.dataUrl.length > MAX_STASH_ENTRY_ATTACHMENT_CHARS) {
      droppedNames.push(attachment.name);
      continue;
    }
    usedChars += attachment.dataUrl.length;
    kept.push(attachment);
  }
  return { kept, droppedNames };
}

// Accessing localStorage itself can throw SecurityError before get/set.
function resolveBaseStorage(): { storage: StateStorage; durable: boolean } {
  try {
    if (typeof localStorage !== "undefined") {
      return { storage: localStorage, durable: true };
    }
  } catch {}
  return { storage: createMemoryStorage(), durable: false };
}

let stashStorage = { storage: createMemoryStorage(), durable: false, key: "" };

const unpersistedFinalizedEntryIds = new Set<string>();

// Clear the composer only after a durable write; debounce cannot confirm durability.
function persistEntries(entries: ReadonlyArray<PromptStashEntry>): {
  written: boolean;
  durable: boolean;
} {
  try {
    stashStorage.storage.setItem(
      stashStorage.key,
      JSON.stringify({
        version: PROMPT_STASH_STORAGE_VERSION,
        state: { entries },
      }),
    );
    unpersistedFinalizedEntryIds.clear();
    return { written: true, durable: stashStorage.durable };
  } catch (error) {
    console.error("[PROMPT-STASH] Could not persist stash (storage quota?).", error);
    return { written: false, durable: false };
  }
}

function readStoredEntries(): ReadonlyArray<PromptStashEntry> | null {
  try {
    const raw = stashStorage.storage.getItem(stashStorage.key);
    if (typeof raw !== "string" || raw.length === 0) return null;
    const parsed: unknown = JSON.parse(raw);
    const state = (parsed as { state?: unknown } | null)?.state;
    if (!state) return null;
    return decodePersistedPromptStashState(state).entries;
  } catch {
    return null;
  }
}

function readStoredEntryIds(): ReadonlySet<string> | null {
  try {
    const raw = stashStorage.storage.getItem(stashStorage.key);
    if (typeof raw !== "string" || raw.length === 0) return new Set();
  } catch {
    return null;
  }
  const entries = readStoredEntries();
  return entries === null ? null : new Set(entries.map((entry) => entry.id));
}

function readPersistedEntries(): ReadonlyArray<PromptStashEntry> | null {
  return readStoredEntries()?.map(clearOrphanedPendingImages) ?? null;
}

/**
 * Starts each write from storage so other tabs' stashes, takes and finalized images survive.
 * Local encoding and failed finalize writes retain ownership while the stored entry exists.
 */
function latestEntries(memory: ReadonlyArray<PromptStashEntry>): ReadonlyArray<PromptStashEntry> {
  const stored = readStoredEntries();
  if (!stored) return memory;
  const storedIds = new Set(stored.map((entry) => entry.id));
  for (const id of unpersistedFinalizedEntryIds) {
    if (!storedIds.has(id)) unpersistedFinalizedEntryIds.delete(id);
  }
  const memoryById = new Map(memory.map((entry) => [entry.id, entry]));
  return stored.map((entry) => {
    const local = memoryById.get(entry.id);
    if (
      local &&
      (local.pendingImageCount ||
        entry.pendingImageCount ||
        unpersistedFinalizedEntryIds.has(entry.id))
    ) {
      return local;
    }
    return clearOrphanedPendingImages(entry);
  });
}

interface PromptStashStoreState {
  files: ReturnType<typeof createStashFileStore>;
  entries: ReadonlyArray<PromptStashEntry>;
  stashEntry: (entry: PromptStashEntry) => {
    /** True when the stash already holds MAX_STASH_ENTRIES; nothing was written. */
    full: boolean;
    /** False when the write failed outright (e.g. quota or a full stash); nothing was kept. */
    written: boolean;
    /** False for failed writes or in-memory fallback; the entry will not survive reload. */
    durable: boolean;
  };
  /** durable=false means removal was not persisted and reload would restore the entry. */
  takeEntry: (entryId: string) => { entry: PromptStashEntry | null; durable: boolean };
  /** attached=false means the entry disappeared while encoding, so images could not be saved. */
  finalizeEntryImages: (
    entryId: string,
    images: {
      attachments: ReadonlyArray<PersistedComposerImageAttachment>;
      droppedImageNames: ReadonlyArray<string>;
      unreadableImageNames: ReadonlyArray<string>;
    },
  ) => { attached: boolean; durable: boolean };
}

function openStash(userId: string | null): PromptStashStoreState {
  unpersistedFinalizedEntryIds.clear();
  stashStorage =
    userId === null
      ? { storage: createMemoryStorage(), durable: false, key: "" }
      : { ...resolveBaseStorage(), key: promptStashStorageKey(userId) };
  const files = createStashFileStore(
    userId === null ? null : `t3code:prompt-stash-files:${encodeURIComponent(userId)}`,
  );
  const get = (): PromptStashStoreState => usePromptStashStore.getState();
  const set = (entries: ReadonlyArray<PromptStashEntry>) =>
    usePromptStashStore.setState({ entries });
  const isActive = () => get().files === files;
  if (stashStorage.durable)
    void files.prune(() => (isActive() ? readStoredEntryIds() : null)).catch(() => {});
  return {
    files,
    entries: readPersistedEntries() ?? [],
    stashEntry: (entry) => {
      if (!isActive()) return { full: false, written: false, durable: false };
      const currentEntries = latestEntries(get().entries);
      // Never discard a stashed prompt to make room; the user decides what to remove.
      if (currentEntries.length >= MAX_STASH_ENTRIES) {
        return { full: true, written: false, durable: false };
      }
      const nextEntries = [entry, ...currentEntries];
      const { written, durable } = persistEntries(nextEntries);
      // Failed writes must not duplicate the intact composer.
      if (!written) {
        return { full: false, written: false, durable: false };
      }
      set(nextEntries);
      return { full: false, written: true, durable };
    },
    takeEntry: (entryId) => {
      if (!isActive()) return { entry: null, durable: false };
      const entries = latestEntries(get().entries);
      const entry = entries.find((candidate) => candidate.id === entryId) ?? null;
      if (!entry) return { entry: null, durable: true };
      const nextEntries = entries.filter((candidate) => candidate.id !== entryId);
      const { durable } = persistEntries(nextEntries);
      unpersistedFinalizedEntryIds.delete(entryId);
      set(nextEntries);
      return { entry, durable };
    },
    finalizeEntryImages: (entryId, images) => {
      if (!isActive()) return { attached: false, durable: false };
      const entries = latestEntries(get().entries);
      const index = entries.findIndex((candidate) => candidate.id === entryId);
      const existing = index === -1 ? undefined : entries[index];
      if (!existing) return { attached: false, durable: true };
      const nextEntries = [...entries];
      nextEntries[index] = {
        ...existing,
        attachments: images.attachments,
        droppedImageNames: images.droppedImageNames,
        unreadableImageNames: images.unreadableImageNames,
        pendingImageCount: 0,
      };
      const { written, durable } = persistEntries(nextEntries);
      if (!written) unpersistedFinalizedEntryIds.add(entryId);
      set(nextEntries);
      return { attached: true, durable };
    },
  };
}

export const usePromptStashStore = create<PromptStashStoreState>()(() => openStash(null));
appAtomRegistry.subscribe(
  padcodeUserIdAtom,
  (userId) => {
    usePromptStashStore.setState(openStash(userId), true);
  },
  { immediate: true },
);

usePromptStashStore.subscribe((state, previous) => {
  // Switching accounts isn't removal: a file save still belongs to the original stash.
  if (state.entries === previous.entries || state.files !== previous.files) return;
  const kept = new Set(state.entries.map((entry) => entry.id));
  for (const entry of previous.entries) {
    if (!kept.has(entry.id)) state.files.release(entry.id);
  }
});
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (event) => {
    if (!stashStorage.durable || (event.key !== stashStorage.key && event.key !== null)) return;
    usePromptStashStore.setState((state) => ({ entries: latestEntries(state.entries) }));
  });
}

export function writePromptStashStorageForTest(raw: string): void {
  stashStorage.storage.setItem(stashStorage.key, raw);
  usePromptStashStore.setState({ entries: readPersistedEntries() ?? [] });
}
