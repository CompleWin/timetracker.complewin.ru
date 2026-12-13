import { StorageWriteError, type QueueRecord, type UserSnapshot } from "./types.ts";

const DB_NAME = "stt-offline";
const DB_VERSION = 1;
const META_STORE = "meta";
const SNAPSHOT_STORE = "snapshots";
const QUEUE_STORE = "queue";
const QUEUE_USER_INDEX = "byUser";
const CURRENT_USER_KEY = "currentUser";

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
    return row?.userId ?? null;
  } catch {
    return null;
  }
}

export async function writeLastUserId(userId: string | null): Promise<void> {
  await runWrite([META_STORE], (tx) => {
    tx.objectStore(META_STORE).put({ key: CURRENT_USER_KEY, userId } satisfies MetaRow);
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
    tx.objectStore(SNAPSHOT_STORE).put(plain);
  });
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

export async function putQueueRecords(records: QueueRecord[]): Promise<void> {
  if (records.length === 0) return;
  const plain = records.map(clonePlain);
  await runWrite([QUEUE_STORE], (tx) => {
    const store = tx.objectStore(QUEUE_STORE);
    for (const record of plain) store.put(record);
  });
}

export async function replaceQueueRecords(toDelete: string[], toPut: QueueRecord[]): Promise<void> {
  if (toDelete.length === 0 && toPut.length === 0) return;
  const plain = toPut.map(clonePlain);
  await runWrite([QUEUE_STORE], (tx) => {
    const store = tx.objectStore(QUEUE_STORE);
    for (const id of toDelete) store.delete(id);
    for (const record of plain) store.put(record);
  });
}

export async function deleteQueueRecords(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await runWrite([QUEUE_STORE], (tx) => {
    const store = tx.objectStore(QUEUE_STORE);
    for (const id of ids) store.delete(id);
  });
}

export async function deleteUserData(userId: string): Promise<void> {
  const records = await listUserQueue(userId);
  await runWrite([META_STORE, SNAPSHOT_STORE, QUEUE_STORE], (tx) => {
    tx.objectStore(META_STORE).put({ key: CURRENT_USER_KEY, userId: null } satisfies MetaRow);
    tx.objectStore(SNAPSHOT_STORE).delete(userId);
    const queue = tx.objectStore(QUEUE_STORE);
    for (const record of records) queue.delete(record.id);
  });
}

function clonePlain<Value>(value: Value): Value {
  return JSON.parse(JSON.stringify(value)) as Value;
}
