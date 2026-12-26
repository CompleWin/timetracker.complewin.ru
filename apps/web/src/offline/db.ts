import { applyConfirmation, type Confirmation } from "./confirmation.ts";
import { StorageWriteError, type QueueRecord, type UserSnapshot } from "./types.ts";

const DB_NAME = "stt-offline";
const DB_VERSION = 1;
const META_STORE = "meta";
const SNAPSHOT_STORE = "snapshots";
const QUEUE_STORE = "queue";
const QUEUE_USER_INDEX = "byUser";
const CURRENT_USER_KEY = "currentUser";
const OFFLINE_HIDDEN_KEY = "stt-offline-hidden";
const HIDDEN_ALL = "*";

let offlineHiddenFallback: string | null = null;

function readHiddenScope(): string | null {
  try {
    if (typeof localStorage !== "undefined") {
      return localStorage.getItem(OFFLINE_HIDDEN_KEY) ?? offlineHiddenFallback;
    }
  } catch {
    // Fall back to an in-memory guard when localStorage is unavailable.
  }
  return offlineHiddenFallback;
}

function markLastUserHidden(scope: string): void {
  const next = readHiddenScope() === HIDDEN_ALL ? HIDDEN_ALL : scope;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(OFFLINE_HIDDEN_KEY, next);
      offlineHiddenFallback = null;
      return;
    }
  } catch {
    // Fall back to an in-memory guard when localStorage is unavailable.
  }
  offlineHiddenFallback = next;
}

function clearLastUserHidden(): void {
  offlineHiddenFallback = null;
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(OFFLINE_HIDDEN_KEY);
  } catch {
    return;
  }
}

function isLastUserHidden(userId: string): boolean {
  const scope = readHiddenScope();
  return scope === HIDDEN_ALL || scope === "1" || scope === userId;
}

type MetaRow = {
  key: string;
  userId: string | null;
};

let dbPromise: Promise<IDBDatabase> | null = null;

function openDatabase(): Promise<IDBDatabase> {
  if (dbPromise !== null) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new StorageWriteError(new Error("IndexedDB unavailable")));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains(SNAPSHOT_STORE)) {
        db.createObjectStore(SNAPSHOT_STORE, { keyPath: "userId" });
      }
      if (!db.objectStoreNames.contains(QUEUE_STORE)) {
        const store = db.createObjectStore(QUEUE_STORE, { keyPath: "id" });
        store.createIndex(QUEUE_USER_INDEX, "userId", { unique: false });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    request.onerror = () => {
      dbPromise = null;
      reject(new StorageWriteError(request.error));
    };
    request.onblocked = () => {
      dbPromise = null;
      reject(new StorageWriteError(new Error("IndexedDB open blocked")));
    };
  });
  return dbPromise;
}

async function runRead<Result>(
  storeName: string,
  operation: (store: IDBObjectStore) => IDBRequest<Result>,
): Promise<Result> {
  const db = await openDatabase();
  return new Promise<Result>((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const request = operation(tx.objectStore(storeName));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB read aborted"));
  });
}

async function runWrite(
  storeNames: string[],
  operation: (tx: IDBTransaction) => void,
): Promise<void> {
  const db = await openDatabase();
  return new Promise<void>((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(storeNames, "readwrite");
    } catch (error) {
      reject(new StorageWriteError(error));
      return;
    }
    let settled = false;
    const fail = (cause: unknown): void => {
      if (settled) return;
      settled = true;
      reject(new StorageWriteError(cause));
    };
    tx.oncomplete = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    tx.onerror = () => fail(tx.error);
    tx.onabort = () => fail(tx.error ?? new Error("IndexedDB transaction aborted"));
    try {
      operation(tx);
    } catch (error) {
      try {
        tx.abort();
      } catch {
        fail(error);
      }
      fail(error);
    }
  });
}

export async function readLastUserId(): Promise<string | null> {
  try {
    const row = await runRead<MetaRow | undefined>(META_STORE, (store) =>
      store.get(CURRENT_USER_KEY),
    );
    const userId = row?.userId ?? null;
    if (userId === null || isLastUserHidden(userId)) return null;
    return userId;
  } catch {
    return null;
  }
}

export async function writeLastUserId(userId: string | null): Promise<void> {
  if (userId === null) markLastUserHidden(HIDDEN_ALL);
  try {
    await runWrite([META_STORE], (tx) => {
      tx.objectStore(META_STORE).put({ key: CURRENT_USER_KEY, userId } satisfies MetaRow);
    });
    if (userId !== null) clearLastUserHidden();
  } catch (error) {
    // Keep offline restore blocked if we could not replace a previous user's pointer.
    markLastUserHidden(HIDDEN_ALL);
    throw error;
  }
}

export async function forgetLastUser(userId: string): Promise<void> {
  // Block offline restore for this user immediately so a failed IDB write cannot expose it.
  markLastUserHidden(userId);
  await runWrite([META_STORE], (tx) => {
    const meta = tx.objectStore(META_STORE);
    const current = meta.get(CURRENT_USER_KEY);
    current.onsuccess = () => {
      if (current.result?.userId === userId) meta.delete(CURRENT_USER_KEY);
    };
  });
}

export async function readSnapshot(userId: string): Promise<UserSnapshot | null> {
  try {
    const row = await runRead<UserSnapshot | undefined>(SNAPSHOT_STORE, (store) =>
      store.get(userId),
    );
    return row ?? null;
  } catch {
    return null;
  }
}

export async function writeSnapshot(snapshot: UserSnapshot): Promise<void> {
  const plain = clonePlain(snapshot);
  await runWrite([SNAPSHOT_STORE], (tx) => {
    const store = tx.objectStore(SNAPSHOT_STORE);
    const current = store.get(snapshot.userId);
    current.onsuccess = () => {
      if (current.result?.lastConfirmation === plain.lastConfirmation) store.put(plain);
    };
  });
}

export async function confirmSnapshot(
  userId: string,
  confirmation: Confirmation,
): Promise<UserSnapshot | null> {
  let updated: UserSnapshot | null = null;
  await runWrite([SNAPSHOT_STORE], (tx) => {
    const snapshots = tx.objectStore(SNAPSHOT_STORE);
    const read = snapshots.get(userId);
    read.onsuccess = () => {
      if (!read.result) return;
      updated = applyConfirmation(read.result, confirmation);
      snapshots.put(clonePlain(updated));
    };
  });
  return updated;
}

export async function listUserQueue(userId: string): Promise<QueueRecord[]> {
  try {
    const rows = await runRead<QueueRecord[]>(QUEUE_STORE, (store) =>
      store.index(QUEUE_USER_INDEX).getAll(userId),
    );
    return rows.sort((left, right) => left.createdAt - right.createdAt);
  } catch {
    return [];
  }
}

export async function putQueueRecord(record: QueueRecord): Promise<void> {
  const plain = clonePlain(record);
  await runWrite([QUEUE_STORE], (tx) => {
    tx.objectStore(QUEUE_STORE).put(plain);
  });
}

export type SessionLink = { id: string; runId: string | null };

type QueueUpdate<Result> = {
  result: Result;
  put?: QueueRecord[];
  remove?: string[];
  links?: { id: string; session: SessionLink }[];
  confirmation?: Confirmation;
};

function linkPrefix(userId: string): string {
  return `session:${userId}:`;
}

export async function changeQueue<Result>(
  userId: string,
  update: (records: QueueRecord[], links: Map<string, SessionLink>) => QueueUpdate<Result>,
  localIds: string[] = [],
): Promise<Result> {
  let result!: Result;
  await runWrite([QUEUE_STORE, META_STORE, SNAPSHOT_STORE], (tx) => {
    const store = tx.objectStore(QUEUE_STORE);
    const meta = tx.objectStore(META_STORE);
    const links = new Map<string, SessionLink>();
    for (const id of localIds) {
      const lookup = meta.get(linkPrefix(userId) + id);
      lookup.onsuccess = () => {
        if (lookup.result !== undefined) links.set(id, lookup.result.session);
      };
    }
    const request = store.index(QUEUE_USER_INDEX).getAll(userId);
    request.onsuccess = () => {
      try {
        const records: QueueRecord[] = request.result;
        records.sort((a, b) => a.createdAt - b.createdAt);
        const change = update(records, links);
        result = change.result;
        for (const id of change.remove ?? []) store.delete(id);
        for (const record of change.put ?? []) store.put(clonePlain(record));
        for (const { id, session } of change.links ?? []) {
          meta.put({
            key: linkPrefix(userId) + id,
            session: { id: session.id, runId: session.runId },
          });
        }
        const confirmation = change.confirmation;
        if (confirmation) {
          const snapshots = tx.objectStore(SNAPSHOT_STORE);
          const read = snapshots.get(userId);
          read.onsuccess = () => {
            if (read.result) snapshots.put(applyConfirmation(read.result, confirmation));
          };
        }
      } catch {
        tx.abort();
      }
    };
  });
  return result;
}

export async function deleteUserData(userId: string): Promise<void> {
  await runWrite([META_STORE, SNAPSHOT_STORE, QUEUE_STORE], (tx) => {
    const meta = tx.objectStore(META_STORE);
    const prefix = linkPrefix(userId);
    meta.delete(IDBKeyRange.bound(prefix, prefix + "\uffff"));
    tx.objectStore(SNAPSHOT_STORE).delete(userId);
    const queue = tx.objectStore(QUEUE_STORE);
    const request = queue.index(QUEUE_USER_INDEX).getAllKeys(userId);
    request.onsuccess = () => {
      for (const key of request.result) queue.delete(key);
    };
  });
}

function clonePlain<Value>(value: Value): Value {
  return JSON.parse(JSON.stringify(value)) as Value;
}
