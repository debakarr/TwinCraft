import { idbDelete, idbGetAll, idbGetAllKeys, idbGetMeta, idbPut, idbPutMeta, idbStores } from "./idb";

export type StoredEntry =
  | {
      kind: "file";
      name: string;
      file: File;
      handle?: FileSystemFileHandle;
    }
  | {
      kind: "dir";
      name: string;
      files: Map<string, File>;
      handle?: FileSystemDirectoryHandle;
    };

const store = new Map<string, StoredEntry>();
let counter = 0;

interface PersistedEntry {
  key: string;
  kind: "file" | "dir";
  name: string;
  file?: File;
  files?: Array<[string, File]>;
  // FileSystemHandles are structured-cloneable, so they survive an
  // IndexedDB round-trip in Chromium. Stored best-effort: reads still work
  // from the persisted File blobs even if the handle is dropped.
  handle?: FileSystemFileHandle | FileSystemDirectoryHandle;
}

const COUNTER_META_KEY = "counter";

/**
 * Entries larger than this are kept in memory only: IndexedDB copies every
 * blob, so persisting a multi-GB folder would silently eat the user's disk.
 * After a reload such entries show the "pick again" banner instead.
 */
const MAX_PERSIST_BYTES = 512 * 1024 * 1024;

function entryBytes(entry: StoredEntry): number {
  if (entry.kind === "file") return entry.file.size;
  let total = 0;
  for (const f of entry.files.values()) total += f.size;
  return total;
}

async function writeEntry(key: string): Promise<void> {
  await idbPutMeta(COUNTER_META_KEY, counter);
  const entry = store.get(key);
  if (!entry || entryBytes(entry) > MAX_PERSIST_BYTES) {
    await idbDelete(idbStores.ENTRY_STORE, key);
    return;
  }
  const record: PersistedEntry =
    entry.kind === "file"
      ? { key, kind: "file", name: entry.name, file: entry.file, handle: entry.handle }
      : {
          key,
          kind: "dir",
          name: entry.name,
          files: [...entry.files.entries()],
          handle: entry.handle,
        };
  if (await idbPut(idbStores.ENTRY_STORE, record)) return;
  // The handle may not be structured-cloneable (e.g. mocked handles
  // in tests); retry with just the File blobs so reads still survive
  // a reload. Writes stay disabled until the folder is picked again.
  const withoutHandle: PersistedEntry = { ...record };
  delete withoutHandle.handle;
  await idbPut(idbStores.ENTRY_STORE, withoutHandle);
}

const inFlight = new Set<string>();
const rerun = new Set<string>();

/**
 * Fire-and-forget persistence of one entry. Never throws.
 *
 * Writes start immediately (so a reload right after a pick still restores
 * it), but bursts coalesce: while a write for a key is in flight, further
 * requests collapse into a single follow-up write. A folder sync that
 * touches 1,000 files re-serializes the folder ~twice, not 1,000 times.
 */
function persistEntry(key: string): void {
  if (inFlight.has(key)) {
    rerun.add(key);
    return;
  }
  inFlight.add(key);
  void writeEntry(key)
    .catch(() => {
      // Persistence is best-effort (quota, private mode…): the in-memory
      // store remains the source of truth for this session.
    })
    .finally(() => {
      inFlight.delete(key);
      if (rerun.delete(key)) persistEntry(key);
    });
}

export function storeFile(file: File, handle?: FileSystemFileHandle): string {
  counter += 1;
  const key = `mem://f${counter}/${file.name}`;
  store.set(key, { kind: "file", name: file.name, file, handle });
  persistEntry(key);
  return key;
}

export function storeDirectory(
  name: string,
  files: Map<string, File>,
  handle?: FileSystemDirectoryHandle
): string {
  counter += 1;
  const key = `mem://d${counter}/${name}`;
  store.set(key, { kind: "dir", name, files, handle });
  persistEntry(key);
  return key;
}

export function getStoredEntry(key: string): StoredEntry | undefined {
  return store.get(key);
}

export function isStoredKey(key: string): boolean {
  return typeof key === "string" && key.startsWith("mem://");
}

export function getStoredFile(key: string): File | undefined {
  const e = store.get(key);
  return e?.kind === "file" ? e.file : undefined;
}

export function getDirFile(dirKey: string, relPath: string): File | undefined {
  const e = store.get(dirKey);
  if (!e || e.kind !== "dir") return undefined;
  const direct = e.files.get(relPath);
  if (direct) return direct;
  const lower = relPath.toLowerCase();
  for (const [k, f] of e.files) if (k.toLowerCase() === lower) return f;
  return undefined;
}

export function displayName(key: string): string {
  if (key.startsWith("mem://")) {
    const idx = key.indexOf("/", 6);
    return idx >= 0 ? key.slice(idx + 1) : key;
  }
  return key;
}

/**
 * True when `key` refers to a previous in-memory session that is no longer
 * available — the "couldn't read files" case. Non-mem keys (typed paths)
 * are never dead: they fail later with their own errors, if at all.
 */
export function isDeadKey(key: string | undefined | null): boolean {
  return !!key && isStoredKey(key) && !store.has(key);
}

/** Keep a path only if it can still be resolved; otherwise reset to "". */
export function aliveOrEmpty(key: string | undefined | null): string {
  if (!key) return "";
  return isDeadKey(key) ? "" : key;
}

/** Display names of dead keys, for "pick again" recovery banners. */
export function deadDisplayNames(keys: Array<string | undefined | null>): string[] {
  return keys.filter(isDeadKey).map((k) => displayName(k as string));
}

/**
 * Re-persist an entry after an in-place mutation (folder copy/delete that
 * edits a dir's file map, save-through-handle that swaps a File).
 */
export function touchStoredEntry(key: string): void {
  if (store.has(key)) persistEntry(key);
}

/**
 * Remove a file — or a whole directory subtree — from a stored dir's file
 * map after a successful on-disk delete, then re-persist. Deleting only the
 * exact key left a directory's children behind, so the "deleted" folder
 * reappeared on the next refresh.
 */
export function removeStoredEntriesForDir(dirKey: string, relPath: string): void {
  const e = store.get(dirKey);
  if (!e || e.kind !== "dir") return;
  e.files.delete(relPath);
  const prefix = `${relPath}/`;
  for (const k of [...e.files.keys()]) {
    if (k.startsWith(prefix)) e.files.delete(k);
  }
  persistEntry(dirKey);
}

/** Swap a stored file's contents (e.g. after re-reading it from disk) and re-persist. */
export function replaceStoredFile(key: string, file: File): void {
  const e = store.get(key);
  if (e?.kind !== "file") return;
  e.file = file;
  persistEntry(key);
}

/**
 * Replace a stored directory's file map in place (after a rescan), keeping
 * the same Map instance so existing references observe the new contents.
 */
export function replaceStoredDirFiles(key: string, files: Map<string, File>): void {
  const e = store.get(key);
  if (e?.kind !== "dir") return;
  e.files.clear();
  for (const [k, f] of files) e.files.set(k, f);
  persistEntry(key);
}

/**
 * Drop every stored entry not in `keep`, from memory and IndexedDB.
 * Without this, each pick adds a full copy of the picked files to browser
 * storage forever.
 */
export async function pruneFileStore(keep: Iterable<string>): Promise<void> {
  const live = new Set(keep);
  for (const key of [...store.keys()]) {
    if (!live.has(key)) store.delete(key);
  }
  try {
    const persisted = await idbGetAllKeys(idbStores.ENTRY_STORE);
    for (const key of persisted ?? []) {
      if (typeof key === "string" && !live.has(key)) await idbDelete(idbStores.ENTRY_STORE, key);
    }
  } catch {
    // Best-effort, like all persistence here.
  }
}

let readyPromise: Promise<void> | null = null;

/**
 * Restore previously picked files/folders from IndexedDB. Resolves when
 * done (or immediately when persistence is unavailable). Safe to call
 * multiple times; concurrent callers share one round-trip.
 *
 * Must be awaited before the first comparison runs after a page load,
 * otherwise every stored key looks dead and the user gets "Not loaded in
 * this session" for files that are actually restorable.
 */
export function rehydrateFileStore(): Promise<void> {
  if (!readyPromise) {
    readyPromise = (async () => {
      let records: PersistedEntry[] | undefined;
      let savedCounter: number | undefined;
      try {
        [records, savedCounter] = await Promise.all([
          idbGetAll<PersistedEntry>(idbStores.ENTRY_STORE),
          idbGetMeta<number>(COUNTER_META_KEY),
        ]);
      } catch {
        return;
      }
      if (typeof savedCounter === "number" && savedCounter > counter) {
        counter = savedCounter;
      }
      if (!records) return;
      for (const r of records) {
        try {
          if (!r || typeof r.key !== "string" || store.has(r.key)) continue;
          if (r.kind === "file" && r.file instanceof File) {
            store.set(r.key, {
              kind: "file",
              name: r.name,
              file: r.file,
              handle: r.handle as FileSystemFileHandle | undefined,
            });
          } else if (r.kind === "dir" && Array.isArray(r.files)) {
            const files = new Map<string, File>();
            for (const [rel, f] of r.files) {
              if (typeof rel === "string" && f instanceof File) files.set(rel, f);
            }
            store.set(r.key, {
              kind: "dir",
              name: r.name,
              files,
              handle: r.handle as FileSystemDirectoryHandle | undefined,
            });
          }
          // Bump the counter past any restored key so fresh picks never
          // collide with (and silently overwrite) restored entries.
          const m = /^mem:\/\/[fd](\d+)\//.exec(r.key);
          if (m) counter = Math.max(counter, parseInt(m[1], 10));
        } catch {
          // Skip corrupt records; keep the rest.
        }
      }
    })();
  }
  return readyPromise;
}

/** Test-only reset of the in-memory store (persistence layer untouched). */
export function __resetFileStoreForTests(): void {
  store.clear();
  counter = 0;
  readyPromise = null;
  inFlight.clear();
  rerun.clear();
}
