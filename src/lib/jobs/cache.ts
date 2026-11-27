import {
  RULES_VERSION,
  resultCacheKey,
  type ComparisonRules,
} from "@/lib/compare/rules";
import type { JobKind } from "./protocol";

export const DEFAULT_CACHE_MAX_BYTES = 64 * 1024 * 1024;

export interface CacheKeyParts {
  kind: JobKind;
  rulesHash: string;
  /** Content hash, not file path. */
  leftHash: string;
  rightHash: string;
  extra?: string;
}

export interface RulesCacheKeyInput {
  kind: JobKind;
  rules: ComparisonRules;
  formatId?: string;
  leftHash: string;
  rightHash: string;
  extra?: readonly unknown[];
}

/**
 * Build a versioned cache key from pre-hashed parts. Always embeds
 * `RULES_VERSION` so rule schema changes invalidate cached results.
 */
export function buildCacheKey(parts: CacheKeyParts, rulesVersion: number = RULES_VERSION): string {
  const base = `${parts.kind}:v${rulesVersion}:${parts.rulesHash}:${parts.leftHash}:${parts.rightHash}`;
  return parts.extra ? `${base}:${parts.extra}` : base;
}

/**
 * Build a cache key reusing `@/lib/compare`'s `resultCacheKey` (which embeds
 * `RULES_VERSION`, format ID, and canonical rule hash).
 */
export function buildRulesCacheKey(input: RulesCacheKeyInput): string {
  const rulesKey = resultCacheKey({
    rules: input.rules,
    formatId: input.formatId,
    extra: input.extra,
  });
  return `${input.kind}:${rulesKey}:${input.leftHash}:${input.rightHash}`;
}

/**
 * Fast structural byte estimator for cached comparison results.
 * Avoids `JSON.stringify` allocations on large diffs.
 */
export function estimateObjectBytes(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 8;
  switch (typeof value) {
    case "boolean":
      return 4;
    case "number":
      return 8;
    case "string":
      return 40 + value.length * 2;
    case "object": {
      if (depth > 8) return 64;
      if (value instanceof ArrayBuffer) return value.byteLength;
      if (ArrayBuffer.isView(value)) return value.byteLength;
      if (Array.isArray(value)) {
        let total = 32 + value.length * 8;
        // Sample huge arrays if > 4096 items so estimation stays O(1) on 500k-line diffs.
        if (value.length > 4096) {
          const step = Math.floor(value.length / 256);
          let sampleTotal = 0;
          let samples = 0;
          for (let i = 0; i < value.length; i += step) {
            sampleTotal += estimateObjectBytes(value[i], depth + 1);
            samples++;
          }
          return total + Math.ceil((sampleTotal / samples) * value.length);
        }
        for (let i = 0; i < value.length; i++) {
          total += estimateObjectBytes(value[i], depth + 1);
        }
        return total;
      }
      const obj = value as Record<string, unknown>;
      let total = 48;
      for (const k of Object.keys(obj)) {
        total += k.length * 2 + 16 + estimateObjectBytes(obj[k], depth + 1);
      }
      return total;
    }
    default:
      return 16;
  }
}

interface CacheEntry {
  value: unknown;
  bytes: number;
  kind?: JobKind;
}

export interface CacheStats {
  entries: number;
  bytes: number;
  maxBytes: number;
  hits: number;
  misses: number;
}

/**
 * LRU cache bounded by estimated byte footprint (default 64 MB), not entry count.
 */
export class ByteLruCache {
  private readonly maxBytes: number;
  private readonly entries = new Map<string, CacheEntry>();
  private totalBytes = 0;
  private hits = 0;
  private misses = 0;

  constructor(maxBytes: number = DEFAULT_CACHE_MAX_BYTES) {
    this.maxBytes = Math.max(0, maxBytes);
  }

  get<T>(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses++;
      return undefined;
    }
    this.hits++;
    // Refresh recency (Map preserves insertion order).
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value as T;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  set<T>(key: string, value: T, opts?: { bytes?: number; kind?: JobKind }): boolean {
    const bytes = opts?.bytes ?? estimateObjectBytes(value);
    if (bytes > this.maxBytes) {
      // Never evict the entire cache for a single oversized value.
      return false;
    }

    const existing = this.entries.get(key);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.entries.delete(key);
    }

    while (this.totalBytes + bytes > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.totalBytes -= oldest.bytes;
    }

    this.entries.set(key, { value, bytes, kind: opts?.kind });
    this.totalBytes += bytes;
    return true;
  }

  delete(key: string): boolean {
    const existing = this.entries.get(key);
    if (!existing) return false;
    this.totalBytes -= existing.bytes;
    return this.entries.delete(key);
  }

  invalidateKind(kind: JobKind): number {
    let removed = 0;
    const prefix = `${kind}:`;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.kind === kind || key.startsWith(prefix)) {
        this.totalBytes -= entry.bytes;
        this.entries.delete(key);
        removed++;
      }
    }
    return removed;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  stats(): CacheStats {
    return {
      entries: this.entries.size,
      bytes: this.totalBytes,
      maxBytes: this.maxBytes,
      hits: this.hits,
      misses: this.misses,
    };
  }
}

export const defaultJobCache = new ByteLruCache(DEFAULT_CACHE_MAX_BYTES);
