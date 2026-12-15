const DATABASE_NAME = "t3code:prompt-stash-files";
const DATABASE_VERSION = 1;
const STORE_NAME = "entries";
const ORPHAN_GRACE_MS = 60_000;

interface StashFilesRecord {
  readonly savedAt: number;
  readonly files: ReadonlyArray<{ readonly id: string; readonly file: File }>;
}

let database: Promise<IDBDatabase> | undefined;

function openDatabase() {
  return (database ??= new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is unavailable."));
      return;
    }
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.addEventListener("upgradeneeded", () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME);
      }
    });
    request.addEventListener("success", () => {
      database = Promise.resolve(request.result);
      resolve(request.result);
    });
    request.addEventListener("error", () => {
      database = undefined;
      reject(request.error);
    });
    request.addEventListener("blocked", () => reject(new Error("Prompt stash files are blocked.")));
  }));
}

function completed(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve());
    transaction.addEventListener("abort", () => reject(transaction.error));
    transaction.addEventListener("error", () => reject(transaction.error));
  });
}

async function withStore<A>(
  mode: IDBTransactionMode,
  use: (store: IDBObjectStore) => IDBRequest<A> | void,
) {
  const transaction = (await openDatabase()).transaction(STORE_NAME, mode);
  const request = use(transaction.objectStore(STORE_NAME));
  await completed(transaction);
  return request?.result;
}

export async function saveStashFiles(
  entryId: string,
  files: ReadonlyArray<{ readonly id: string; readonly file: File }>,
): Promise<void> {
  const record: StashFilesRecord = { savedAt: Date.now(), files };
  await withStore("readwrite", (store) => store.put(record, entryId));
}

export async function readStashFiles(entryId: string): Promise<ReadonlyMap<string, File>> {
  const record = (await withStore("readonly", (store) => store.get(entryId))) as
    | StashFilesRecord
    | undefined;
  return new Map(record?.files.map(({ id, file }) => [id, file]));
}

export function discardStashFiles(entryId: string): void {
  withStore("readwrite", (store) => store.delete(entryId)).catch(() => {});
}

// A tab writes an entry's files before the entry itself, so a young record may not be orphaned.
export async function pruneStashFiles(liveEntryIds: ReadonlySet<string>): Promise<void> {
  const staleBefore = Date.now() - ORPHAN_GRACE_MS;
  await withStore("readwrite", (store) => {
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
}
