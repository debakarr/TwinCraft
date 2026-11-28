/**
 * Minimal promise-based IndexedDB helper for persisting picked files/folders
 * across page reloads. No dependencies.
 *
 * Every function is safe to call when IndexedDB is unavailable (Node/unit
 * tests, non-browser contexts): reads resolve with `undefined`/empty and
 * writes resolve without doing anything. Persistence is strictly
 * best-effort — callers must keep working fully in-memory when it fails
 * (e.g. quota exceeded, private browsing).
 */

const DB_NAME = "twincraft-fs";
const DB_VERSION = 2;
const ENTRY_STORE = "entries";
const ROOT_STORE = "roots";
const META_STORE = "meta";

function idb(): IDBFactory | undefined {
  try {
    if (typeof indexedDB === "undefined") return undefined;
    return indexedDB;
  } catch {
    return undefined;
  }
}

function openDb(): Promise<IDBDatabase | undefined> {
  const factory = idb();
  if (!factory) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    try {
      const req = factory.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(ENTRY_STORE)) {
          db.createObjectStore(ENTRY_STORE, { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains(ROOT_STORE)) {
          db.createObjectStore(ROOT_STORE, { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains(META_STORE)) {
          db.createObjectStore(META_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(undefined);
      req.onblocked = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

function tx<T>(
  db: IDBDatabase,
  store: string,
  mode: IDBTransactionMode,
  run: (s: IDBObjectStore) => IDBRequest<T>
): Promise<T | undefined> {
  return new Promise((resolve) => {
    try {
      const t = db.transaction(store, mode);
      const req = run(t.objectStore(store));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(undefined);
      t.onerror = () => resolve(undefined);
      t.onabort = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

/** Best-effort write of one record. Resolves true on success. Never rejects. */
export async function idbPut(store: string, value: unknown): Promise<boolean> {
  const db = await openDb();
  if (!db) return false;
  try {
    const ok = await tx(db, store, "readwrite", (s) => s.put(value));
    return ok !== undefined;
  } finally {
    db.close();
  }
}

/** Best-effort read of all records. Resolves `undefined` when unavailable. */
export async function idbGetAll<T>(store: string): Promise<T[] | undefined> {
  const db = await openDb();
  if (!db) return undefined;
  try {
    return (await tx<T[]>(db, store, "readonly", (s) => s.getAll())) ?? undefined;
  } finally {
    db.close();
  }
}

/** Best-effort read of one meta value. Resolves `undefined` when unavailable. */
export async function idbGetMeta<T>(key: string): Promise<T | undefined> {
  const db = await openDb();
  if (!db) return undefined;
  try {
    return await tx<T>(db, META_STORE, "readonly", (s) => s.get(key));
  } finally {
    db.close();
  }
}

/** Best-effort write of one meta value. Never rejects. */
export async function idbPutMeta(key: string, value: unknown): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    await tx(db, META_STORE, "readwrite", (s) => s.put(value, key));
  } finally {
    db.close();
  }
}

/** Best-effort delete of one record by key. Never rejects. */
export async function idbDelete(store: string, key: IDBValidKey): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    await tx(db, store, "readwrite", (s) => s.delete(key));
  } finally {
    db.close();
  }
}

/** Best-effort listing of all primary keys in a store. */
export async function idbGetAllKeys(store: string): Promise<IDBValidKey[] | undefined> {
  const db = await openDb();
  if (!db) return undefined;
  try {
    return await tx<IDBValidKey[]>(db, store, "readonly", (s) => s.getAllKeys());
  } finally {
    db.close();
  }
}

export const idbStores = { ENTRY_STORE, ROOT_STORE, META_STORE };
