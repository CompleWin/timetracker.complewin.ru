type StoreData = Map<string, Record<string, unknown>>;

type FakeRange = {
  lower: string;
  upper: string;
};

type FakeRequest<Result> = {
  result: Result;
  error: DOMException | null;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
};

function isFakeRange(value: unknown): value is FakeRange {
  return (
    typeof value === "object" &&
    value !== null &&
    "lower" in value &&
    "upper" in value &&
    typeof (value as FakeRange).lower === "string" &&
    typeof (value as FakeRange).upper === "string"
  );
}

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

export type FakeIdbController = {
  failNextDeleteOnStore: (storeName: string) => void;
  failNextWriteOnStore: (storeName: string) => void;
  reset: () => void;
  uninstall: () => void;
};

export function installFakeBrowserStorage(): FakeIdbController {
  const databases = new Map<string, Map<string, { keyPath: string; rows: StoreData }>>();
  const storage = new Map<string, string>();
  let failDeleteStore: string | null = null;
  let failWriteStore: string | null = null;

  const originalIndexedDb = globalThis.indexedDB;
  const originalKeyRange = globalThis.IDBKeyRange;
  const originalLocalStorage = globalThis.localStorage;
  const originalNavigator = globalThis.navigator;

  const fakeKeyRange = {
    bound(lower: string, upper: string): FakeRange {
      return { lower, upper };
    },
  };

  function makeDatabase(name: string) {
    let stores = databases.get(name);
    if (stores === undefined) {
      stores = new Map();
      databases.set(name, stores);
    }
    const dbStores = stores;

    return {
      objectStoreNames: {
        contains: (storeName: string) => dbStores.has(storeName),
      },
      createObjectStore(storeName: string, options: { keyPath: string }) {
        if (!dbStores.has(storeName)) {
          dbStores.set(storeName, { keyPath: options.keyPath, rows: new Map() });
        }
        return {
          createIndex: () => undefined,
        };
      },
      transaction(storeNames: string | string[], mode: IDBTransactionMode) {
        const names = Array.isArray(storeNames) ? storeNames : [storeNames];
        const snapshot = new Map<string, StoreData>();
        if (mode === "readwrite") {
          for (const storeName of names) {
            const current = dbStores.get(storeName);
            if (current) {
              const copy: StoreData = new Map();
              for (const [k, v] of current.rows) copy.set(k, clone(v));
              snapshot.set(storeName, copy);
            }
          }
        }

        let pending = 0;
        let aborted = false;
        let finished = false;
        const tx = {
          error: null as DOMException | null,
          oncomplete: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onabort: null as (() => void) | null,
          abort() {
            if (aborted || finished) return;
            aborted = true;
            if (mode === "readwrite") {
              for (const [storeName, copy] of snapshot) {
                const target = dbStores.get(storeName);
                if (target) target.rows = copy;
              }
            }
            tx.error = new DOMException("Transaction aborted", "AbortError");
            queueMicrotask(() => {
              if (finished) return;
              finished = true;
              tx.onabort?.();
            });
          },
          objectStore(storeName: string) {
            const store = dbStores.get(storeName);
            if (!store) throw new Error(`Missing store ${storeName}`);

            function schedule<Result>(exec: () => Result): FakeRequest<Result> {
              const req: FakeRequest<Result> = {
                result: undefined as Result,
                error: null,
                onsuccess: null,
                onerror: null,
              };
              pending += 1;
              queueMicrotask(() => {
                if (aborted) return;
                try {
                  req.result = exec();
                  req.onsuccess?.();
                } catch (cause) {
                  req.error =
                    cause instanceof DOMException
                      ? cause
                      : new DOMException(String(cause), "DataError");
                  tx.abort();
                  req.onerror?.();
                  return;
                }
                pending -= 1;
                if (pending === 0 && !aborted && !finished) {
                  finished = true;
                  tx.oncomplete?.();
                }
              });
              return req;
            }

            return {
              get(key: string) {
                return schedule(() => clone(store.rows.get(key)));
              },
              put(value: Record<string, unknown>) {
                if (failWriteStore === storeName) {
                  failWriteStore = null;
                  return schedule(() => {
                    throw new DOMException("Simulated write error", "QuotaExceededError");
                  });
                }
                return schedule(() => {
                  const key = String(value[store.keyPath]);
                  store.rows.set(key, clone(value));
                  return key;
                });
              },
              delete(keyOrRange: string | FakeRange) {
                if (failDeleteStore === storeName || failWriteStore === storeName) {
                  if (failDeleteStore === storeName) failDeleteStore = null;
                  if (failWriteStore === storeName) failWriteStore = null;
                  return schedule(() => {
                    throw new DOMException("Simulated delete error", "AbortError");
                  });
                }
                return schedule(() => {
                  if (isFakeRange(keyOrRange)) {
                    for (const key of [...store.rows.keys()]) {
                      if (key >= keyOrRange.lower && key <= keyOrRange.upper) {
                        store.rows.delete(key);
                      }
                    }
                  } else {
                    store.rows.delete(keyOrRange);
                  }
                  return undefined;
                });
              },
              index(indexName: string) {
                const field = indexName === "byUser" ? "userId" : indexName;
                return {
                  getAll(value: string) {
                    return schedule(() =>
                      [...store.rows.values()]
                        .filter((row) => row[field] === value)
                        .map((row) => clone(row)),
                    );
                  },
                  getAllKeys(value: string) {
                    return schedule(() =>
                      [...store.rows.entries()]
                        .filter(([, row]) => row[field] === value)
                        .map(([key]) => key),
                    );
                  },
                };
              },
            };
          },
        };
        return tx;
      },
      close() {
        return undefined;
      },
      onversionchange: null as (() => void) | null,
    };
  }

  const fakeIndexedDb = {
    open(name: string) {
      const db = makeDatabase(name);
      const req = {
        result: db,
        error: null,
        onupgradeneeded: null as (() => void) | null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      };
      queueMicrotask(() => {
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };

  const fakeLocalStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, String(value));
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
    clear: () => {
      storage.clear();
    },
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() {
      return storage.size;
    },
  };

  Object.defineProperty(globalThis, "indexedDB", {
    value: fakeIndexedDb,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "IDBKeyRange", {
    value: fakeKeyRange,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "localStorage", {
    value: fakeLocalStorage,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: { onLine: true },
    configurable: true,
    writable: true,
  });

  return {
    failNextDeleteOnStore(storeName: string) {
      failDeleteStore = storeName;
    },
    failNextWriteOnStore(storeName: string) {
      failWriteStore = storeName;
    },
    reset() {
      for (const stores of databases.values()) {
        for (const store of stores.values()) store.rows.clear();
      }
      storage.clear();
      failDeleteStore = null;
      failWriteStore = null;
    },
    uninstall() {
      Object.defineProperty(globalThis, "indexedDB", {
        value: originalIndexedDb,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "IDBKeyRange", {
        value: originalKeyRange,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "localStorage", {
        value: originalLocalStorage,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "navigator", {
        value: originalNavigator,
        configurable: true,
        writable: true,
      });
    },
  };
}
