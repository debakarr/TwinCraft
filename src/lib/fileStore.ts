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
      emptyDirs?: Set<string>;
      handle?: FileSystemDirectoryHandle;
    };

/**
 * Lifecycle bridge allowing `@/lib/fs` providers (`browser://`, `input://`,
 * `desktop://`) to plug into session restore, pruning, dead-key detection, and
 * test reset without introducing a circular module dependency.
 */
export interface ManagedProviderLifecycle {
  scheme: string;
  isAlive(path: string): boolean;
  rehydrate?(): Promise<void>;
  prune?(keepRootIds: ReadonlySet<string>): Promise<void>;
  resetForTests?(): void;
}

const MANAGED_SCHEMES = new Set(["mem", "browser", "input", "desktop", "snapshot"]);
const ARCHIVE_SCHEME_PREFIXES = new Set(["zip", "tar", "tar.gz", "tgz", "gz", "snapshot"]);
const providerLifecycles = new Map<string, ManagedProviderLifecycle>();

export function registerManagedProviderLifecycle(lifecycle: ManagedProviderLifecycle): void {
  providerLifecycles.set(lifecycle.scheme.toLowerCase(), lifecycle);
}

const store = new Map<string, StoredEntry>();
let counter = 0;

interface PersistedEntry {
  key: string;
  kind: "file" | "dir";
  name: string;
  file?: File;
  files?: Array<[string, File]>;
  emptyDirs?: string[];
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
          ...(entry.emptyDirs && entry.emptyDirs.size > 0
            ? { emptyDirs: [...entry.emptyDirs] }
            : {}),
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
  handle?: FileSystemDirectoryHandle,
  emptyDirs?: Set<string>
): string {
  counter += 1;
  const key = `mem://d${counter}/${name}`;
  store.set(key, { kind: "dir", name, files, emptyDirs, handle });
  persistEntry(key);
  return key;
}

export function getStoredEntry(key: string): StoredEntry | undefined {
  return store.get(key);
}

function parseManagedScheme(key: string): { scheme: string; rest: string } | null {
  if (typeof key !== "string") return null;
  const idx = key.indexOf("://");
  if (idx <= 0) return null;
  const rawScheme = key.slice(0, idx).toLowerCase();
  const rest = key.slice(idx + 3);
  if (MANAGED_SCHEMES.has(rawScheme)) {
    return { scheme: rawScheme, rest };
  }
  // Support compound archive paths (e.g. `zip+browser://<root>/a.zip!/inner.txt`).
  if (rawScheme.includes("+")) {
    const parts = rawScheme.split("+");
    const backing = parts[parts.length - 1];
    if (
      MANAGED_SCHEMES.has(backing) &&
      parts.slice(0, -1).every((p) => ARCHIVE_SCHEME_PREFIXES.has(p))
    ) {
      return { scheme: backing, rest };
    }
  }
  return null;
}

function memRootKey(key: string): string {
  const managed = parseManagedScheme(key);
  if (!managed || managed.scheme !== "mem") return key;
  const backingRest = managed.rest.split("!")[0];
  const parts = backingRest.split("/");
  if (parts.length <= 2) return `mem://${backingRest}`;
  return `mem://${parts[0]}/${parts[1]}`;
}

export function isStoredKey(key: string): boolean {
  return parseManagedScheme(key) !== null;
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
  const managed = parseManagedScheme(key);
  if (managed) {
    const idx = managed.rest.indexOf("/");
    return idx >= 0 ? managed.rest.slice(idx + 1) : managed.rest;
  }
  return key;
}

/**
 * True when `key` refers to a previous session handle/snapshot that is no
 * longer available — the "couldn't read files" case. Non-managed paths
 * (plain paths, `memory://` test paths) are never flagged dead here.
 */
export function isDeadKey(key: string | undefined | null): boolean {
  if (!key) return false;
  const managed = parseManagedScheme(key);
  if (!managed) return false;
  if (managed.scheme === "mem") {
    return !store.has(memRootKey(key));
  }
  const lifecycle = providerLifecycles.get(managed.scheme);
  return lifecycle ? !lifecycle.isAlive(`${managed.scheme}://${managed.rest.split("!")[0]}`) : true;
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
  if (e.emptyDirs) {
    e.emptyDirs.delete(relPath);
    for (const d of [...e.emptyDirs]) {
      if (d.startsWith(prefix)) e.emptyDirs.delete(d);
    }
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
 * Drop every stored entry and provider root not in `keep`, from memory and
 * IndexedDB. Without this, each pick adds a full copy of the picked files to
 * browser storage forever.
 */
export async function pruneFileStore(keep: Iterable<string>): Promise<void> {
  const liveMem = new Set<string>();
  const liveByScheme = new Map<string, Set<string>>();

  for (const key of keep) {
    const managed = parseManagedScheme(key);
    if (!managed) continue;
    if (managed.scheme === "mem") {
      liveMem.add(memRootKey(key));
    } else {
      const rootId = managed.rest.split("/")[0];
      if (!rootId) continue;
      let set = liveByScheme.get(managed.scheme);
      if (!set) {
        set = new Set();
        liveByScheme.set(managed.scheme, set);
      }
      set.add(rootId);
    }
  }

  for (const key of [...store.keys()]) {
    if (!liveMem.has(key)) store.delete(key);
  }
  try {
    const persisted = await idbGetAllKeys(idbStores.ENTRY_STORE);
    for (const key of persisted ?? []) {
      if (typeof key === "string" && !liveMem.has(key)) {
        await idbDelete(idbStores.ENTRY_STORE, key);
      }
    }
  } catch {
    // Best-effort, like all persistence here.
  }

  await Promise.all(
    [...providerLifecycles.entries()].map(([scheme, lc]) =>
      lc.prune ? lc.prune(liveByScheme.get(scheme) ?? new Set()).catch(() => {}) : Promise.resolve()
    )
  );
}

let readyPromise: Promise<void> | null = null;

/**
 * Restore previously picked files/folders and provider roots from IndexedDB.
 * Resolves when done (or immediately when persistence is unavailable). Safe to
 * call multiple times; concurrent callers share one round-trip.
 */
export function rehydrateFileStore(): Promise<void> {
  if (!readyPromise) {
    readyPromise = (async () => {
      await Promise.all(
        [...providerLifecycles.values()].map((lc) =>
          lc.rehydrate ? lc.rehydrate().catch(() => {}) : Promise.resolve()
        )
      );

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
            const emptyDirs = Array.isArray(r.emptyDirs)
              ? new Set(r.emptyDirs.filter((d): d is string => typeof d === "string"))
              : undefined;
            store.set(r.key, {
              kind: "dir",
              name: r.name,
              files,
              emptyDirs,
              handle: r.handle as FileSystemDirectoryHandle | undefined,
            });
          }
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

/** Test-only reset of the in-memory store and registered provider roots. */
export function __resetFileStoreForTests(): void {
  store.clear();
  counter = 0;
  readyPromise = null;
  inFlight.clear();
  rerun.clear();
  for (const lc of providerLifecycles.values()) {
    lc.resetForTests?.();
  }
}
