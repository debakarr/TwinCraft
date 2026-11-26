/**
 * Bounded LRU cache for folder CRC-32 checksums and per-pair comparison verdicts,
 * plus optional watch-driven dirty-directory tracking for incremental refreshes.
 *
 * Pure, worker-safe, O(1) lookup/update/eviction via `Map` insertion order.
 */
import type { EntryStatus } from "@/types";
import type { FileSystemProvider, FsChangeEvent, FsPath } from "@/lib/fs/types";
import type { ComparisonDetail, VersionInfo } from "./criteria";

export const DEFAULT_FOLDER_CACHE_MAX_ENTRIES = 100_000;

export interface CachedPairVerdict {
  status: EntryStatus;
  detail?: ComparisonDetail;
  leftCrc32?: number;
  rightCrc32?: number;
  leftVersion?: VersionInfo | null;
  rightVersion?: VersionInfo | null;
  conversionFallback?: string;
}

export interface FolderCacheStats {
  crcEntries: number;
  verdictEntries: number;
  maxEntries: number;
  crcHits: number;
  crcMisses: number;
  verdictHits: number;
  verdictMisses: number;
}

class BoundedLruMap<V> {
  private readonly map = new Map<string, V>();
  readonly maxEntries: number;
  hits = 0;
  misses = 0;

  constructor(maxEntries: number) {
    this.maxEntries = Math.max(0, Math.floor(maxEntries));
  }

  get(key: string): V | undefined {
    const val = this.map.get(key);
    if (val === undefined) {
      this.misses++;
      return undefined;
    }
    this.hits++;
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  set(key: string, value: V): void {
    if (this.maxEntries <= 0) return;
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, value);
  }

  deleteMatching(predicate: (key: string) => boolean): number {
    let removed = 0;
    for (const key of [...this.map.keys()]) {
      if (predicate(key)) {
        this.map.delete(key);
        removed++;
      }
    }
    return removed;
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}

export class FolderCriteriaCache {
  private readonly crcMap: BoundedLruMap<number>;
  private readonly verdictMap: BoundedLruMap<CachedPairVerdict>;
  readonly maxEntries: number;

  constructor(maxEntries: number = DEFAULT_FOLDER_CACHE_MAX_ENTRIES) {
    this.maxEntries = Math.max(0, Math.floor(maxEntries));
    this.crcMap = new BoundedLruMap<number>(this.maxEntries);
    this.verdictMap = new BoundedLruMap<CachedPairVerdict>(this.maxEntries);
  }

  /** Build CRC-32 cache key: `(providerId, path, size, mtimeMs)`. */
  static crcKey(providerId: string, path: FsPath, size: number, mtimeMs: number): string {
    return `${providerId}\0${path}\0${size}\0${mtimeMs}`;
  }

  /**
   * Build pair verdict cache key:
   * `(leftProviderId, leftPath, leftSize, leftMtimeMs, rightProviderId, rightPath, rightSize, rightMtimeMs, method, rulesHash)`.
   */
  static verdictKey(parts: {
    leftProviderId: string;
    leftPath: FsPath;
    leftSize: number;
    leftMtimeMs: number;
    rightProviderId: string;
    rightPath: FsPath;
    rightSize: number;
    rightMtimeMs: number;
    method: string;
    rulesHash: string;
  }): string {
    return [
      parts.leftProviderId,
      parts.leftPath,
      parts.leftSize,
      parts.leftMtimeMs,
      parts.rightProviderId,
      parts.rightPath,
      parts.rightSize,
      parts.rightMtimeMs,
      parts.method,
      parts.rulesHash,
    ].join("\0");
  }

  getCrc(providerId: string, path: FsPath, size: number, mtimeMs: number): number | undefined {
    return this.crcMap.get(FolderCriteriaCache.crcKey(providerId, path, size, mtimeMs));
  }

  setCrc(providerId: string, path: FsPath, size: number, mtimeMs: number, crc: number): void {
    this.crcMap.set(FolderCriteriaCache.crcKey(providerId, path, size, mtimeMs), crc >>> 0);
  }

  getVerdict(key: string): CachedPairVerdict | undefined {
    return this.verdictMap.get(key);
  }

  setVerdict(key: string, value: CachedPairVerdict): void {
    this.verdictMap.set(key, value);
  }

  /** Invalidate all cached CRC/verdict entries referencing `path` (or descendants of `path`). */
  invalidatePath(providerId: string, path: FsPath): number {
    const exactPrefix = `${providerId}\0${path}\0`;
    const dirPrefix = `${providerId}\0${path}/`;
    const crcRemoved = this.crcMap.deleteMatching(
      (k) => k.startsWith(exactPrefix) || k.startsWith(dirPrefix)
    );
    const needleExact = `${providerId}\0${path}\0`;
    const needleDir = `${providerId}\0${path}/`;
    const verdictRemoved = this.verdictMap.deleteMatching(
      (k) => k.includes(needleExact) || k.includes(needleDir)
    );
    return crcRemoved + verdictRemoved;
  }

  clear(): void {
    this.crcMap.clear();
    this.verdictMap.clear();
  }

  stats(): FolderCacheStats {
    return {
      crcEntries: this.crcMap.size,
      verdictEntries: this.verdictMap.size,
      maxEntries: this.maxEntries,
      crcHits: this.crcMap.hits,
      crcMisses: this.crcMap.misses,
      verdictHits: this.verdictMap.hits,
      verdictMisses: this.verdictMap.misses,
    };
  }
}

export const defaultFolderCriteriaCache = new FolderCriteriaCache(DEFAULT_FOLDER_CACHE_MAX_ENTRIES);

/**
 * Tracks changed paths emitted by `provider.watch()` so Refresh can invalidate
 * only changed entries/directories when watch is supported.
 */
export class FolderWatchTracker {
  private readonly dirtyPaths = new Set<FsPath>();
  private readonly unsubs: Array<() => void> = [];
  private active = false;

  attach(provider: FileSystemProvider, rootPath: FsPath, cache?: FolderCriteriaCache): boolean {
    if (!provider.watch || !provider.capabilities.has("watch")) return false;
    const unsub = provider.watch(rootPath, (ev: FsChangeEvent) => {
      this.dirtyPaths.add(ev.path);
      cache?.invalidatePath(provider.id, ev.path);
      if (ev.oldPath) {
        this.dirtyPaths.add(ev.oldPath);
        cache?.invalidatePath(provider.id, ev.oldPath);
      }
    });
    this.unsubs.push(unsub);
    this.active = true;
    return true;
  }

  get isWatching(): boolean {
    return this.active;
  }

  hasDirty(): boolean {
    return this.dirtyPaths.size > 0;
  }

  consumeDirtyPaths(): FsPath[] {
    const out = [...this.dirtyPaths];
    this.dirtyPaths.clear();
    return out;
  }

  dispose(): void {
    for (const unsub of this.unsubs) {
      try {
        unsub();
      } catch {
        // Ignore teardown errors.
      }
    }
    this.unsubs.length = 0;
    this.dirtyPaths.clear();
    this.active = false;
  }
}
