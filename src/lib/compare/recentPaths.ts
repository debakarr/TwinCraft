import { normalizeComparablePath, type CompareMode, type CompareSlot } from "./request";

/**
 * Recent paths stored per (mode, slot) — capped at 10, deduped by canonical
 * path, most recent first.
 *
 * Security & privacy invariant: ONLY display names and paths are stored here.
 * Never store file contents, FileSystemHandles, blobs, or hashes.
 */
export const MAX_RECENT_PATHS_PER_SLOT = 10;
export const RECENT_PATHS_STORAGE_KEY = "twincraft.recentPaths.v1";

export interface RecentPathEntry {
  path: string;
  displayName: string;
  kind?: "file" | "folder";
  updatedAt: number;
}

export type RecentPathsBucketKey = `${CompareMode}:${CompareSlot}`;
export type RecentPathsMap = Partial<Record<RecentPathsBucketKey, RecentPathEntry[]>>;

export function recentBucketKey(mode: CompareMode, slot: CompareSlot): RecentPathsBucketKey {
  return `${mode}:${slot}`;
}

/**
 * Insert or bump a path into a slot's recent list.
 * Deduplicates by canonical path, places most recent first, and caps at 10.
 */
export function recordRecentPathInMap(
  map: RecentPathsMap,
  mode: CompareMode,
  slot: CompareSlot,
  entry: { path: string; displayName: string; kind?: "file" | "folder"; updatedAt?: number }
): RecentPathsMap {
  const trimmedPath = entry.path.trim();
  if (!trimmedPath) return map;

  const key = recentBucketKey(mode, slot);
  const canonical = normalizeComparablePath(trimmedPath);
  const existing = map[key] ?? [];
  const filtered = existing.filter((item) => normalizeComparablePath(item.path) !== canonical);

  const sanitized: RecentPathEntry = {
    path: trimmedPath,
    displayName: entry.displayName.trim() || trimmedPath,
    ...(entry.kind ? { kind: entry.kind } : {}),
    updatedAt: entry.updatedAt ?? Date.now(),
  };

  const nextList = [sanitized, ...filtered].slice(0, MAX_RECENT_PATHS_PER_SLOT);
  return {
    ...map,
    [key]: nextList,
  };
}

/** Clear recent paths for one slot or all slots. */
export function clearRecentPathsInMap(
  map: RecentPathsMap,
  mode?: CompareMode,
  slot?: CompareSlot
): RecentPathsMap {
  if (!mode && !slot) return {};
  if (mode && slot) {
    const next = { ...map };
    delete next[recentBucketKey(mode, slot)];
    return next;
  }
  const next: RecentPathsMap = {};
  for (const [k, v] of Object.entries(map) as Array<[RecentPathsBucketKey, RecentPathEntry[] | undefined]>) {
    if (!v) continue;
    const [m, s] = k.split(":") as [CompareMode, CompareSlot];
    if (mode && m === mode) continue;
    if (slot && s === slot) continue;
    next[k] = v;
  }
  return next;
}

/** Retrieve recent entries for a `(mode, slot)` bucket. */
export function getRecentPaths(
  map: RecentPathsMap,
  mode: CompareMode,
  slot: CompareSlot
): readonly RecentPathEntry[] {
  return map[recentBucketKey(mode, slot)] ?? [];
}

/**
 * Case-insensitive, locale-aware autocomplete matcher against basename and
 * path segments. Basename prefix matches rank above segment/substring matches.
 */
export function filterRecentPaths(
  entries: readonly RecentPathEntry[],
  query: string,
  locale?: string
): RecentPathEntry[] {
  const trimmed = query.trim();
  if (!trimmed) return [...entries];

  const q = trimmed.toLocaleLowerCase(locale);
  const scored: Array<{ entry: RecentPathEntry; rank: number }> = [];

  for (const entry of entries) {
    const base = entry.displayName.toLocaleLowerCase(locale);
    const full = entry.path.replace(/\\/g, "/").toLocaleLowerCase(locale);
    const segments = full.split("/").filter(Boolean);

    if (base.startsWith(q)) {
      scored.push({ entry, rank: 0 });
    } else if (base.includes(q)) {
      scored.push({ entry, rank: 1 });
    } else if (segments.some((seg) => seg.startsWith(q))) {
      scored.push({ entry, rank: 2 });
    } else if (full.includes(q)) {
      scored.push({ entry, rank: 3 });
    }
  }

  scored.sort((a, b) => a.rank - b.rank || b.entry.updatedAt - a.entry.updatedAt);
  return scored.map((s) => s.entry);
}

/**
 * Validate and strip any unexpected properties from deserialized recent-path data.
 * Guarantees no file contents, handles, or hashes can leak into persisted state.
 */
export function sanitizeRecentPathsMap(raw: unknown): RecentPathsMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const validModes = new Set<string>(["files", "folders", "merge"]);
  const validSlots = new Set<string>(["left", "right", "base"]);
  const out: RecentPathsMap = {};

  for (const [key, list] of Object.entries(raw as Record<string, unknown>)) {
    const parts = key.split(":");
    if (parts.length !== 2 || !validModes.has(parts[0]) || !validSlots.has(parts[1])) continue;
    if (!Array.isArray(list)) continue;

    const seen = new Set<string>();
    const clean: RecentPathEntry[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.path !== "string" || !rec.path.trim()) continue;
      const canon = normalizeComparablePath(rec.path);
      if (seen.has(canon)) continue;
      seen.add(canon);
      clean.push({
        path: rec.path.trim(),
        displayName:
          typeof rec.displayName === "string" && rec.displayName.trim()
            ? rec.displayName.trim()
            : rec.path.trim(),
        ...(rec.kind === "file" || rec.kind === "folder" ? { kind: rec.kind } : {}),
        updatedAt: typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
      });
      if (clean.length >= MAX_RECENT_PATHS_PER_SLOT) break;
    }
    if (clean.length > 0) {
      out[key as RecentPathsBucketKey] = clean;
    }
  }
  return out;
}
