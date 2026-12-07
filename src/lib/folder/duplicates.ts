/**
 * Duplicate finder for folder comparisons.
 *
 * Finds files with identical bytes anywhere under the two roots, regardless of
 * name or path. The common use is spotting files that were renamed or moved
 * between the two sides (they show up as a left-only and a right-only entry in
 * the folder tree), but it also reports plain copies on one side.
 *
 * Pure and worker-safe: callers pass a `readFile` callback, so the same code
 * runs in the app (fs providers) and the headless CLI.
 */
import type { FolderEntry } from "@/types";

export type DuplicateSide = "left" | "right";

export interface DuplicateFile {
  side: DuplicateSide;
  /** Path relative to that side's root, with "/" separators. */
  path: string;
  size: number;
  /** `relative_path` of the folder-tree row that holds this file (differs from `path` for aligned pairs). */
  entryPath: string;
  /** True when that row exists on this side only (left-only or right-only). */
  oneSided: boolean;
}

export interface DuplicateGroup {
  /** Size of each file in the group, in bytes. */
  size: number;
  /** Hex SHA-256 of the shared content. */
  digest: string;
  /** Files sorted left before right, then by path. */
  files: DuplicateFile[];
  /** True when the group has files on both sides. */
  crossSide: boolean;
}

/**
 * "cross": groups with files on both sides at different paths (renames, moves, copies across).
 * "all": also groups of identical files that sit on only one side.
 */
export type DuplicateScope = "cross" | "all";

export interface FindDuplicatesOptions {
  scope?: DuplicateScope;
  /** Skip files smaller than this (default 1, so empty files are ignored). */
  minSize?: number;
  /** Skip files larger than this (default 512 MiB). */
  maxSize?: number;
  signal?: AbortSignal;
  /** Called after each file is hashed. */
  onProgress?: (done: number, total: number) => void;
}

export interface FindDuplicatesResult {
  groups: DuplicateGroup[];
  /** Files that were hashed (only files that share a size with another file are read). */
  hashed: number;
  /** Files that could not be read; they are left out of every group. */
  errors: { file: DuplicateFile; message: string }[];
}

export const DEFAULT_DUPLICATE_MAX_SIZE = 512 * 1024 * 1024;

const entryHasSide = (entry: FolderEntry, side: DuplicateSide) =>
  side === "left"
    ? entry.status !== "right_only" && entry.left_size !== null
    : entry.status !== "left_only" && entry.right_size !== null;

/** Collect every regular file on both sides of a folder comparison tree. */
export function collectDuplicateCandidates(entries: readonly FolderEntry[]): DuplicateFile[] {
  const out: DuplicateFile[] = [];
  const walk = (list: readonly FolderEntry[]) => {
    for (const entry of list) {
      if (entry.is_directory) {
        walk(entry.children);
        continue;
      }
      if (entry.status === "link" || entry.is_ignored) continue;
      const hasLeft = entryHasSide(entry, "left");
      const hasRight = entryHasSide(entry, "right");
      if (hasLeft) {
        out.push({
          side: "left",
          path: entry.left_path ?? entry.relative_path,
          size: entry.left_size ?? 0,
          entryPath: entry.relative_path,
          oneSided: !hasRight,
        });
      }
      if (hasRight) {
        out.push({
          side: "right",
          path: entry.right_path ?? entry.relative_path,
          size: entry.right_size ?? 0,
          entryPath: entry.relative_path,
          oneSided: !hasLeft,
        });
      }
    }
  };
  walk(entries);
  return out;
}

function toHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, "0");
  return s;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  // Copy into a plain ArrayBuffer: subtle.digest rejects SharedArrayBuffer-backed views.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return toHex(await globalThis.crypto.subtle.digest("SHA-256", copy.buffer));
}

function compareFiles(a: DuplicateFile, b: DuplicateFile): number {
  if (a.side !== b.side) return a.side === "left" ? -1 : 1;
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

function isSamePathOnly(files: readonly DuplicateFile[]): boolean {
  const left = files.filter((f) => f.side === "left").map((f) => f.path);
  const right = new Set(files.filter((f) => f.side === "right").map((f) => f.path));
  return left.length === right.size && left.every((p) => right.has(p));
}

function keepGroup(files: readonly DuplicateFile[], scope: DuplicateScope): boolean {
  if (files.length < 2) return false;
  const hasLeft = files.some((f) => f.side === "left");
  const hasRight = files.some((f) => f.side === "right");
  // A file that sits unchanged at the same path on both sides is not news.
  if (hasLeft && hasRight && isSamePathOnly(files)) return false;
  return scope === "all" || (hasLeft && hasRight);
}

/**
 * The left/right pair to align as a rename, when the group is exactly one
 * left-only file and one right-only file; otherwise null.
 */
export function renamePairOf(group: DuplicateGroup): { left: DuplicateFile; right: DuplicateFile } | null {
  if (group.files.length !== 2) return null;
  const [left, right] = group.files;
  if (left.side !== "left" || right.side !== "right") return null;
  return left.oneSided && right.oneSided ? { left, right } : null;
}

/** Wasted bytes if all but one copy were removed; used to sort the biggest groups first. */
export function duplicateGroupWaste(group: DuplicateGroup): number {
  return group.size * (group.files.length - 1);
}

/**
 * Group files by identical content. Only files that share a byte size with at
 * least one other candidate are read, so a typical tree hashes few files.
 */
export async function findDuplicates(
  candidates: readonly DuplicateFile[],
  readFile: (file: DuplicateFile) => Promise<Uint8Array>,
  opts: FindDuplicatesOptions = {}
): Promise<FindDuplicatesResult> {
  const scope = opts.scope ?? "cross";
  const minSize = Math.max(0, opts.minSize ?? 1);
  const maxSize = opts.maxSize ?? DEFAULT_DUPLICATE_MAX_SIZE;

  const bySize = new Map<number, DuplicateFile[]>();
  for (const file of candidates) {
    if (file.size < minSize || file.size > maxSize) continue;
    const list = bySize.get(file.size);
    if (list) list.push(file);
    else bySize.set(file.size, [file]);
  }

  // Drop size buckets that cannot produce a group in this scope.
  const toHash: DuplicateFile[][] = [];
  for (const files of bySize.values()) {
    if (files.length < 2) continue;
    // Only the same path on both sides (the usual equal or modified pair): nothing to find.
    if (isSamePathOnly(files)) continue;
    if (scope === "cross") {
      const hasLeft = files.some((f) => f.side === "left");
      const hasRight = files.some((f) => f.side === "right");
      if (!hasLeft || !hasRight) continue;
    }
    toHash.push(files);
  }

  const total = toHash.reduce((n, files) => n + files.length, 0);
  let done = 0;
  const errors: FindDuplicatesResult["errors"] = [];
  const groups: DuplicateGroup[] = [];

  for (const files of toHash) {
    const byDigest = new Map<string, DuplicateFile[]>();
    for (const file of files) {
      if (opts.signal?.aborted) throw opts.signal.reason ?? new DOMException("Aborted", "AbortError");
      try {
        const bytes = await readFile(file);
        // A file that changed size since the scan is not a duplicate of its old bucket.
        if (bytes.byteLength === file.size) {
          const digest = await sha256(bytes);
          const list = byDigest.get(digest);
          if (list) list.push(file);
          else byDigest.set(digest, [file]);
        }
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        errors.push({ file, message: err instanceof Error ? err.message : String(err) });
      }
      done++;
      opts.onProgress?.(done, total);
    }
    for (const [digest, same] of byDigest) {
      if (!keepGroup(same, scope)) continue;
      const sorted = [...same].sort(compareFiles);
      groups.push({
        size: files[0].size,
        digest,
        files: sorted,
        crossSide: sorted.some((f) => f.side === "left") && sorted.some((f) => f.side === "right"),
      });
    }
  }

  groups.sort(
    (a, b) =>
      duplicateGroupWaste(b) - duplicateGroupWaste(a) ||
      compareFiles(a.files[0], b.files[0])
  );
  return { groups, hashed: done, errors };
}
