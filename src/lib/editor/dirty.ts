import { hashString } from "@/lib/jobs";
import type { DocDigest, FileStatSnapshot } from "./types";

/** Compute a compact length + 64-bit FNV-1a digest for dirty checking without retaining a duplicate string. */
export function digestDoc(doc: string): DocDigest {
  return {
    hash: hashString(doc),
    length: doc.length,
  };
}

/**
 * Check whether `doc` differs from the saved digest.
 * Fast-paths in O(1) when lengths differ; computes content hash only when lengths match.
 */
export function isDocDirty(doc: string, saved: DocDigest | null): boolean {
  if (!saved) return false;
  if (doc.length !== saved.length) return true;
  return hashString(doc) !== saved.hash;
}

/** Return true when on-disk `{ size, lastModified }` changed compared to the snapshot at load/save. */
export function hasExternalFileChange(
  prev: FileStatSnapshot | null,
  current: FileStatSnapshot | null
): boolean {
  if (!prev || !current) return false;
  return prev.size !== current.size || prev.lastModified !== current.lastModified;
}
