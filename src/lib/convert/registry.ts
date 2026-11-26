/**
 * Pluggable document text extractor registry & cache (issue #17).
 *
 * - Lazy-loads each format parser on demand so the main bundle stays small.
 * - Enforces input size limit (200 MiB) and cancellation before running extractors.
 * - Caches extracted results by `(path, size, mtimeMs, extractorId)` in a bounded LRU.
 * - Worker-safe: zero DOM, React, or Node-only imports.
 */
import {
  ConversionError,
  EXTRACTION_LIMITS,
  checkExtractionAborted,
  type ExtractResult,
  type TextExtractor,
  type TextExtractorImpl,
} from "./types";

export const BUILTIN_EXTRACTORS: readonly TextExtractor[] = [
  {
    id: "pdf",
    label: "PDF",
    masks: ["*.pdf"],
    load: async () => (await import("./extractors/pdf")).pdfExtractorImpl,
  },
  {
    id: "docx",
    label: "DOCX",
    masks: ["*.docx", "*.docm"],
    load: async () => (await import("./extractors/docx")).docxExtractorImpl,
  },
  {
    id: "xlsx",
    label: "XLSX",
    masks: ["*.xlsx", "*.xlsm"],
    load: async () => (await import("./extractors/xlsx")).xlsxExtractorImpl,
  },
  {
    id: "odt",
    label: "ODF Document",
    masks: ["*.odt", "*.ods", "*.odp"],
    load: async () => (await import("./extractors/odt")).odtExtractorImpl,
  },
  {
    id: "rtf",
    label: "RTF",
    masks: ["*.rtf"],
    load: async () => (await import("./extractors/rtf")).rtfExtractorImpl,
  },
  {
    id: "html",
    label: "HTML",
    masks: ["*.html", "*.htm"],
    load: async () => (await import("./extractors/html")).htmlExtractorImpl,
  },
];

const extractors = new Map<string, TextExtractor>();
const loadedImpls = new Map<string, TextExtractorImpl>();

function seedExtractors(): void {
  extractors.clear();
  loadedImpls.clear();
  for (const ext of BUILTIN_EXTRACTORS) {
    extractors.set(ext.id, ext);
  }
}

seedExtractors();

export function registerExtractor(extractor: TextExtractor): void {
  extractors.set(extractor.id, extractor);
  loadedImpls.delete(extractor.id);
}

export function unregisterExtractor(id: string): boolean {
  loadedImpls.delete(id);
  return extractors.delete(id);
}

export function getExtractor(id: string): TextExtractor | undefined {
  return extractors.get(id);
}

export function listExtractors(): TextExtractor[] {
  return Array.from(extractors.values());
}

export function resetExtractors(): void {
  seedExtractors();
}

function matchSimpleMask(mask: string, path: string): boolean {
  const base = path.replace(/\\/g, "/").split("/").pop() ?? path;
  const escaped = mask
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(base);
}

/** Find a registered extractor matching `path` by filename mask. */
export function findExtractorForPath(path: string): TextExtractor | undefined {
  for (const ext of extractors.values()) {
    if (ext.masks.some((m) => matchSimpleMask(m, path))) {
      return ext;
    }
  }
  return undefined;
}

/* ---------------- Extraction Cache keyed by (path, size, mtime, extractorId) ---------------- */

export interface CachedExtractionResult extends ExtractResult {
  extractorId: string;
  extractorLabel: string;
}

const DEFAULT_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_CACHE_MAX_ENTRIES = 128;

export class ExtractionCache {
  private readonly map = new Map<string, { value: CachedExtractionResult; bytes: number }>();
  private totalBytes = 0;
  private readonly maxBytes: number;
  private readonly maxEntries: number;

  constructor(opts?: { maxBytes?: number; maxEntries?: number }) {
    this.maxBytes = opts?.maxBytes ?? DEFAULT_CACHE_MAX_BYTES;
    this.maxEntries = opts?.maxEntries ?? DEFAULT_CACHE_MAX_ENTRIES;
  }

  static keyFor(path: string, size: number, mtimeMs: number, extractorId: string): string {
    return `${extractorId}\0${path}\0${size}\0${mtimeMs}`;
  }

  get(key: string): CachedExtractionResult | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key: string, value: CachedExtractionResult): void {
    const bytes = value.text.length * 2 + 256;
    if (bytes > this.maxBytes) return;
    const prev = this.map.get(key);
    if (prev) {
      this.totalBytes -= prev.bytes;
      this.map.delete(key);
    }
    while (
      (this.totalBytes + bytes > this.maxBytes || this.map.size >= this.maxEntries) &&
      this.map.size > 0
    ) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey)!;
      this.totalBytes -= oldest.bytes;
      this.map.delete(oldestKey);
    }
    this.map.set(key, { value, bytes });
    this.totalBytes += bytes;
  }

  get size(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }
}

export const defaultExtractionCache = new ExtractionCache();

export function clearExtractionCache(): void {
  defaultExtractionCache.clear();
}

export interface RunExtractorOptions {
  extractorId?: string;
  size?: number;
  mtimeMs?: number;
  signal?: AbortSignal;
  cache?: ExtractionCache;
  bypassCache?: boolean;
}

/**
 * Extract plain text from raw document bytes using a built-in or registered extractor.
 * Enforces the 200 MiB input limit, cancellation, lazy-loading, and caching.
 */
export async function extractDocumentBytes(
  bytes: Uint8Array,
  path: string,
  opts?: RunExtractorOptions
): Promise<CachedExtractionResult> {
  checkExtractionAborted(opts?.signal, path);

  if (bytes.byteLength > EXTRACTION_LIMITS.maxInputBytes) {
    throw new ConversionError(
      "SIZE_LIMIT",
      `Document "${path}" (${Math.round(bytes.byteLength / (1024 * 1024))} MB) exceeds the ${Math.round(EXTRACTION_LIMITS.maxInputBytes / (1024 * 1024))} MB extraction limit.`,
      { path }
    );
  }

  const extractor = opts?.extractorId ? getExtractor(opts.extractorId) : findExtractorForPath(path);
  if (!extractor) {
    throw new ConversionError(
      "UNSUPPORTED",
      opts?.extractorId
        ? `No text extractor registered for id "${opts.extractorId}".`
        : `No text extractor registered for "${path}".`,
      { path }
    );
  }

  const cache = opts?.cache ?? defaultExtractionCache;
  const cacheable =
    !opts?.bypassCache &&
    opts?.size !== undefined &&
    opts?.mtimeMs !== undefined &&
    opts.mtimeMs > 0;
  const cacheKey = cacheable
    ? ExtractionCache.keyFor(path, opts.size!, opts.mtimeMs!, extractor.id)
    : null;

  if (cacheKey) {
    const hit = cache.get(cacheKey);
    if (hit) return hit;
  }

  let impl = loadedImpls.get(extractor.id);
  if (!impl) {
    impl = await extractor.load();
    loadedImpls.set(extractor.id, impl);
  }
  checkExtractionAborted(opts?.signal, path);

  const raw = await impl.extract({
    bytes,
    path,
    signal: opts?.signal,
  });

  const result: CachedExtractionResult = {
    ...raw,
    extractorId: extractor.id,
    extractorLabel: extractor.label,
  };

  if (cacheKey) {
    cache.set(cacheKey, result);
  }

  return result;
}
