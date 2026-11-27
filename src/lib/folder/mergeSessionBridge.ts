/**
 * Lightweight in-memory bridge connecting child `TextMergeView` sessions back
 * to their parent `FolderMergeView` session (issue #23), plus bounded in-memory
 * storage for merged text payloads so `localStorage` session persistence stays
 * well under quota.
 *
 * Pure module: zero React, DOM, window, or localStorage imports.
 */
import type { LineEnding } from "@/lib/text";

export interface ParentFolderMergeRef {
  sessionId: string;
  relPath: string;
  identityHash: string;
}

export interface ChildMergeSavePayload {
  relPath: string;
  identityHash: string;
  mergedText: string;
  encoding: string;
  bom: boolean;
  lineEnding: LineEnding;
  finalNewline: boolean;
  hasConflictMarkers: boolean;
  resolved: boolean;
  savedAt: number;
}

const pendingChildResults = new Map<string, Map<string, ChildMergeSavePayload>>();
const cachedMergedTexts = new Map<string, Map<string, ChildMergeSavePayload>>();

function cacheKey(relPath: string, identityHash: string): string {
  return `${relPath}\0${identityHash}`;
}

/** Called by child `TextMergeView` when user saves a resolution back to parent Folder Merge. */
export function commitChildMergeResult(
  parent: ParentFolderMergeRef,
  payload: Omit<ChildMergeSavePayload, "relPath" | "identityHash" | "savedAt">
): void {
  const full: ChildMergeSavePayload = {
    ...payload,
    relPath: parent.relPath,
    identityHash: parent.identityHash,
    savedAt: Date.now(),
  };

  if (full.resolved) {
    let pending = pendingChildResults.get(parent.sessionId);
    if (!pending) {
      pending = new Map();
      pendingChildResults.set(parent.sessionId, pending);
    }
    pending.set(parent.relPath, full);

    let cache = cachedMergedTexts.get(parent.sessionId);
    if (!cache) {
      cache = new Map();
      cachedMergedTexts.set(parent.sessionId, cache);
    }
    cache.set(cacheKey(parent.relPath, parent.identityHash), full);
  }
}

/** Consume all pending child merge results for a parent `FolderMergeView` session. */
export function consumeChildMergeResults(parentSessionId: string): ChildMergeSavePayload[] {
  const pending = pendingChildResults.get(parentSessionId);
  if (!pending) return [];
  pendingChildResults.delete(parentSessionId);
  return [...pending.values()];
}

/** Store or look up resolved merged text in memory for a `(sessionId, relPath, identityHash)`. */
export function setCachedMergedText(
  sessionId: string,
  relPath: string,
  identityHash: string,
  payload: ChildMergeSavePayload
): void {
  let cache = cachedMergedTexts.get(sessionId);
  if (!cache) {
    cache = new Map();
    cachedMergedTexts.set(sessionId, cache);
  }
  cache.set(cacheKey(relPath, identityHash), payload);
}

export function getCachedMergedText(
  sessionId: string,
  relPath: string,
  identityHash: string
): ChildMergeSavePayload | undefined {
  return cachedMergedTexts.get(sessionId)?.get(cacheKey(relPath, identityHash));
}

export function clearFolderMergeSessionCache(sessionId: string): void {
  pendingChildResults.delete(sessionId);
  cachedMergedTexts.delete(sessionId);
}
