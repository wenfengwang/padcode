const DATABASE_VERSION = 2;
const STORE_NAME = "entries";
const ORPHAN_GRACE_MS = 60_000;

interface StoredStashFile {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly lastModified: number;
  readonly bytes: ArrayBuffer;
}

type StashFiles = ReadonlyArray<{ readonly id: string; readonly file: File }>;

interface StashFilesRecord {
  readonly savedAt: number;
  readonly files: ReadonlyArray<StoredStashFile>;
}

function completed(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve());
    transaction.addEventListener("abort", () => reject(transaction.error));
    transaction.addEventListener("error", () => reject(transaction.error));
  });
}

export function createStashFileStore(databaseName: string) {
  let database: Promise<IDBDatabase> | undefined;
  const held = new Map<string, StashFiles>();

  const openDatabase = () =>
    (database ??= new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB is unavailable."));
        return;
      }
      const request = indexedDB.open(databaseName, DATABASE_VERSION);
      request.addEventListener("upgradeneeded", () => {
        if (request.result.objectStoreNames.contains(STORE_NAME)) {
          request.result.deleteObjectStore(STORE_NAME);
        }
        request.result.createObjectStore(STORE_NAME);
      });
      request.addEventListener("success", () => {
        const db = request.result;
        const forget = () => {
          database = undefined;
        };
        db.addEventListener("close", forget);
        db.addEventListener("versionchange", () => {
          db.close();
          forget();
        });
        resolve(db);
      });
      request.addEventListener("error", () => {
        database = undefined;
        reject(request.error);
      });
      request.addEventListener("blocked", () => {
        database = undefined;
        reject(new Error("Prompt stash files are blocked."));
      });
    }));

  const withStore = async <A>(
    mode: IDBTransactionMode,
    use: (store: IDBObjectStore) => IDBRequest<A> | void,
  ) => {
    const transaction = (await openDatabase()).transaction(STORE_NAME, mode);
    const request = use(transaction.objectStore(STORE_NAME));
    await completed(transaction);
    return request?.result;
  };

  return {
    save: async (entryId: string, files: StashFiles): Promise<void> => {
      held.set(entryId, files);
      try {
        const record: StashFilesRecord = {
          savedAt: Date.now(),
          files: await Promise.all(
            files.map(async ({ id, file }) => ({
              id,
              name: file.name,
              type: file.type,
              lastModified: file.lastModified,
              bytes: await file.arrayBuffer(),
            })),
          ),
        };
        if (held.get(entryId) !== files) return;
        await withStore("readwrite", (store) => store.put(record, entryId));
        if (held.get(entryId) === files) held.delete(entryId);
      } catch (error) {
        if (held.get(entryId) === files) throw error;
      }
    },

    read: async (entryId: string): Promise<ReadonlyMap<string, File>> => {
      const pending = held.get(entryId);
      if (pending) return new Map(pending.map(({ id, file }) => [id, file]));
      const record = (await withStore("readonly", (store) => store.get(entryId))) as
        | StashFilesRecord
        | undefined;
      return new Map(
        record?.files.map(({ id, name, type, lastModified, bytes }) => [
          id,
          new File([bytes], name, { type, lastModified }),
        ]),
      );
    },

    release: (entryId: string): void => {
      held.delete(entryId);
    },

    discard: (entryId: string): void => {
      held.delete(entryId);
      withStore("readwrite", (store) => store.delete(entryId)).catch(() => {});
    },

    prune: async (readLiveEntryIds: () => ReadonlySet<string> | null): Promise<void> => {
      const staleBefore = Date.now() - ORPHAN_GRACE_MS;
      await withStore("readwrite", (store) => {
        const liveEntryIds = readLiveEntryIds();
        if (liveEntryIds === null) return;
        const cursor = store.openCursor();
        cursor.addEventListener("success", () => {
          const current = cursor.result;
          if (!current) return;
          const record = current.value as StashFilesRecord;
          if (!liveEntryIds.has(String(current.key)) && record.savedAt < staleBefore) {
            current.delete();
          }
          current.continue();
        });
      });
    },
  };
}

export const stashFiles = createStashFileStore("t3code:prompt-stash-files");
