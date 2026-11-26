/**
 * Streaming snapshot vs live-tree comparison and verification engine (issue #24).
 *
 * Performs a deterministic O(depth) memory sorted merge join between a
 * `SnapshotReader` stream and a live `FileSystemProvider` walk, applying
 * session criteria (#18: size, mtime tolerance/DST/timezone, Unix mode/uid/gid,
 * Windows attrs) and optional streaming CRC-32 content verification.
 *
 * Pure, worker-safe: zero React, DOM, or Electron dependencies.
 */
import { compareAttributes } from "@/lib/folder/attributes";
import { crc32Stream } from "@/lib/folder/crc32";
import {
  DEFAULT_FOLDER_CRITERIA,
  DEFAULT_WINDOWS_ATTR_MASK,
  mergeFolderCriteria,
  type FolderCriteria,
  type PartialFolderCriteria,
} from "@/lib/folder/criteria";
import { compareTimestamps } from "@/lib/folder/timestamp";
import { checkAborted, isFsError } from "@/lib/fs/errors";
import { fsRegistry } from "@/lib/fs/registry";
import type { FsPath, FsStat, ProviderRegistry } from "@/lib/fs/types";
import { streamSortedTreeEntries, type SortedWalkEntry } from "./capture";
import {
  SnapshotError,
  compareUtf8ByteOrder,
  isSnapshotError,
  type SnapshotEntry,
} from "./format";
import type { SnapshotReader } from "./reader";

export type SnapshotDiffStatus =
  | "unchanged"
  | "added"
  | "deleted"
  | "modified"
  | "metadata-changed"
  | "type-changed"
  | "error";

export interface SnapshotDiffEntry {
  path: string;
  status: SnapshotDiffStatus;
  snapshot?: SnapshotEntry;
  live?: FsStat & { crc32?: number };
  /** Specific fields that differed: size, mtime, crc32, mode, uid, gid, attrs, type, linkTarget, error. */
  reasons: string[];
}

export interface SnapshotCompareSummary {
  total: number;
  unchanged: number;
  added: number;
  deleted: number;
  modified: number;
  metadataChanged: number;
  typeChanged: number;
  errors: number;
  bytesAdded: number;
  bytesDeleted: number;
  bytesModified: number;
  totalBytesChanged: number;
  /** True when CRC-32 verification ran on snapshot entries containing CRC-32 digests. */
  verifiedContent: boolean;
  /** Truthful verification confidence level. */
  confidence: "content-crc32" | "metadata-only";
  durationMs: number;
  strategy: "merge-join" | "indexed";
  /** True when `diffs` array was capped by `maxCollectedDiffs` (summary counts remain exact). */
  truncatedDiffs?: boolean;
}

export interface SnapshotCompareProgress {
  done: number;
  bytesHashed: number;
  currentPath?: string;
}

export interface SnapshotCompareOptions {
  /** Criteria overrides (#18). Defaults to size + mtime tolerance + metadata attributes when available. */
  criteria?: PartialFolderCriteria;
  /** Opt-in live CRC-32 content verification ("Verify content"). Requires snapshot CRCs. */
  verifyContent?: boolean;
  /** Include unchanged entries in returned `diffs` array (default `false`). */
  includeUnchanged?: boolean;
  /** Cap collected `diffs` entries in memory (default `10000`; `onEntry` always receives every entry). */
  maxCollectedDiffs?: number;
  /** Stream every compared entry (including unchanged when `emitUnchanged` is true) without buffering. */
  onEntry?: (entry: SnapshotDiffEntry) => void;
  /** Include unchanged entries in `onEntry` stream (default `false`). */
  emitUnchanged?: boolean;
  /** Override followSymlinks (defaults to snapshot header's `options.followSymlinks`). */
  followSymlinks?: boolean;
  /** Override includeEmptyDirs (defaults to snapshot header's `options.includeEmptyDirs`). */
  includeEmptyDirs?: boolean;
  includeHidden?: boolean;
  registry?: ProviderRegistry;
  signal?: AbortSignal;
  onProgress?: (progress: SnapshotCompareProgress) => void;
}

export interface SnapshotCompareResult {
  summary: SnapshotCompareSummary;
  diffs: SnapshotDiffEntry[];
}

export interface VerifySnapshotOptions extends SnapshotCompareOptions {
  /** When true (useful for automation/CLI #26), `ok` is false if any drift or error is detected. */
  failOnDifference?: boolean;
}

export interface VerifySnapshotResult extends SnapshotCompareResult {
  /** True when verification passed (`!drifted && errors === 0` if `failOnDifference`, else `errors === 0`). */
  ok: boolean;
  /** True when any entry was added, deleted, modified, metadata-changed, or type-changed. */
  drifted: boolean;
}

const DEFAULT_MAX_COLLECTED_DIFFS = 10_000;
const PROGRESS_INTERVAL_MS = 40;

/**
 * Default criteria for snapshot comparison: checks size, mtime (with 2s FAT
 * tolerance), and attributes/Unix metadata when supplied by both snapshot and
 * live provider (unsupported provider fields are skipped cleanly without false diffs).
 */
export const DEFAULT_SNAPSHOT_CRITERIA: FolderCriteria = mergeFolderCriteria(
  DEFAULT_FOLDER_CRITERIA,
  {
    quick: {
      size: true,
      mtime: { enabled: true, toleranceMs: 2000, ignoreDst: false, timezone: "utc" },
      attributes: {
        enabled: true,
        windowsMask: DEFAULT_WINDOWS_ATTR_MASK,
        unixMode: true,
        uid: true,
        gid: true,
      },
    },
    content: "none",
  }
);

function walkedToFsStat(w: SortedWalkEntry, crc32?: number): FsStat & { crc32?: number } {
  const name = w.relPath.split("/").pop() ?? w.relPath;
  return {
    path: w.fsPath,
    name,
    kind: w.kind,
    size: w.size ?? 0,
    mtimeMs: w.mtimeMs ?? 0,
    ...(w.mode !== undefined ? { mode: w.mode } : {}),
    ...(w.uid !== undefined ? { uid: w.uid } : {}),
    ...(w.gid !== undefined ? { gid: w.gid } : {}),
    ...(w.attrs !== undefined ? { attrs: w.attrs } : {}),
    ...(w.linkTarget !== undefined ? { linkTarget: w.linkTarget } : {}),
    ...(crc32 !== undefined ? { crc32 } : {}),
    readable: !w.error,
    writable: false,
  };
}

function isCancelErr(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (isFsError(err) && err.code === "ECANCELED") return true;
  if (isSnapshotError(err) && err.code === "CANCELED") return true;
  return false;
}

/**
 * Compare a snapshot against a live folder tree using a bounded-memory sorted
 * streaming merge join.
 */
export async function compareSnapshotWithLive(
  snapshot: SnapshotReader,
  liveRoot: FsPath,
  opts: SnapshotCompareOptions = {}
): Promise<SnapshotCompareResult> {
  const registry = opts.registry ?? fsRegistry;
  const signal = opts.signal;
  checkAborted(signal, liveRoot);

  const startedAt = Date.now();
  const criteria = opts.criteria
    ? mergeFolderCriteria(DEFAULT_SNAPSHOT_CRITERIA, opts.criteria)
    : DEFAULT_SNAPSHOT_CRITERIA;
  const verifyContent = Boolean(opts.verifyContent && snapshot.header.options.includeCrc32);
  const followSymlinks = opts.followSymlinks ?? snapshot.header.options.followSymlinks;
  const includeEmptyDirs = opts.includeEmptyDirs ?? snapshot.header.options.includeEmptyDirs;
  const includeUnchanged = Boolean(opts.includeUnchanged);
  const emitUnchanged = Boolean(opts.emitUnchanged);
  const maxCollected = opts.maxCollectedDiffs ?? DEFAULT_MAX_COLLECTED_DIFFS;

  const { provider: liveProvider, path: canonicalLiveRoot } = registry.resolve(liveRoot);

  const snapIter = snapshot.entries(signal)[Symbol.asyncIterator]();
  const liveIter = streamSortedTreeEntries(liveProvider, canonicalLiveRoot, {
    followSymlinks,
    includeEmptyDirs,
    includeHidden: opts.includeHidden,
    signal,
  });

  const summary: SnapshotCompareSummary = {
    total: 0,
    unchanged: 0,
    added: 0,
    deleted: 0,
    modified: 0,
    metadataChanged: 0,
    typeChanged: 0,
    errors: 0,
    bytesAdded: 0,
    bytesDeleted: 0,
    bytesModified: 0,
    totalBytesChanged: 0,
    verifiedContent: verifyContent,
    confidence: verifyContent ? "content-crc32" : "metadata-only",
    durationMs: 0,
    strategy: "merge-join",
  };

  const diffs: SnapshotDiffEntry[] = [];
  let bytesHashed = 0;
  let lastProgressAt = 0;

  const reportProgress = (currentPath?: string, force = false) => {
    if (!opts.onProgress) return;
    const now = Date.now();
    if (force || now - lastProgressAt >= PROGRESS_INTERVAL_MS) {
      lastProgressAt = now;
      opts.onProgress({ done: summary.total, bytesHashed, currentPath });
    }
  };

  const record = (entry: SnapshotDiffEntry) => {
    summary.total++;
    switch (entry.status) {
      case "unchanged":
        summary.unchanged++;
        break;
      case "added":
        summary.added++;
        summary.bytesAdded += entry.live?.size ?? 0;
        break;
      case "deleted":
        summary.deleted++;
        summary.bytesDeleted += entry.snapshot?.size ?? 0;
        break;
      case "modified":
        summary.modified++;
        summary.bytesModified += Math.max(entry.live?.size ?? 0, entry.snapshot?.size ?? 0);
        break;
      case "metadata-changed":
        summary.metadataChanged++;
        break;
      case "type-changed":
        summary.typeChanged++;
        summary.bytesModified += Math.max(entry.live?.size ?? 0, entry.snapshot?.size ?? 0);
        break;
      case "error":
        summary.errors++;
        break;
    }

    if (entry.status !== "unchanged" || emitUnchanged) {
      opts.onEntry?.(entry);
    }
    if (entry.status !== "unchanged" || includeUnchanged) {
      if (diffs.length < maxCollected) {
        diffs.push(entry);
      } else {
        summary.truncatedDiffs = true;
      }
    }
    reportProgress(entry.path, false);
  };

  try {
    let snapNext = await snapIter.next();
    let liveNext = await liveIter.next();

    while (!snapNext.done || !liveNext.done) {
      checkAborted(signal, canonicalLiveRoot);

      if (!snapNext.done && (liveNext.done || compareUtf8ByteOrder(snapNext.value.path, liveNext.value.relPath) < 0)) {
        const s = snapNext.value;
        record({
          path: s.path,
          status: s.error ? "error" : "deleted",
          snapshot: s,
          reasons: s.error ? ["error"] : ["deleted"],
        });
        snapNext = await snapIter.next();
        continue;
      }

      if (!liveNext.done && (snapNext.done || compareUtf8ByteOrder(liveNext.value.relPath, snapNext.value.path) < 0)) {
        const l = liveNext.value;
        record({
          path: l.relPath,
          status: l.error ? "error" : "added",
          live: walkedToFsStat(l),
          reasons: l.error ? ["error"] : ["added"],
        });
        liveNext = await liveIter.next();
        continue;
      }

      // Both present at the exact same relative path
      const s = snapNext.value!;
      const l = liveNext.value!;

      if (s.error || l.error) {
        record({
          path: s.path,
          status: "error",
          snapshot: s,
          live: walkedToFsStat(l),
          reasons: ["error"],
        });
      } else if (s.kind !== l.kind) {
        record({
          path: s.path,
          status: "type-changed",
          snapshot: s,
          live: walkedToFsStat(l),
          reasons: ["type"],
        });
      } else if (s.kind === "symlink") {
        const reasons: string[] = [];
        let contentDiff = false;
        let metaDiff = false;
        if (s.linkTarget !== l.linkTarget) {
          contentDiff = true;
          reasons.push("linkTarget");
        }
        const attr = compareAttributes(s, l, criteria.quick.attributes);
        if (attr && attr.metadata.result === "different") {
          metaDiff = true;
          reasons.push(...attr.metadata.fields);
        }
        record({
          path: s.path,
          status: contentDiff ? "modified" : metaDiff ? "metadata-changed" : "unchanged",
          snapshot: s,
          live: walkedToFsStat(l),
          reasons,
        });
      } else if (s.kind === "dir") {
        const reasons: string[] = [];
        const attr = compareAttributes(s, l, criteria.quick.attributes);
        if (attr && attr.metadata.result === "different") {
          reasons.push(...attr.metadata.fields);
        }
        record({
          path: s.path,
          status: reasons.length > 0 ? "metadata-changed" : "unchanged",
          snapshot: s,
          live: walkedToFsStat(l),
          reasons,
        });
      } else {
        // Both are regular files
        const reasons: string[] = [];
        let contentDiff = false;
        let metaDiff = false;
        let liveCrc32: number | undefined;
        let readFailed = false;

        if (criteria.quick.size && s.size !== undefined && l.size !== undefined && s.size !== l.size) {
          contentDiff = true;
          reasons.push("size");
        }

        if (criteria.quick.mtime.enabled && s.mtimeMs !== undefined && l.mtimeMs !== undefined) {
          const ts = compareTimestamps(s.mtimeMs, l.mtimeMs, criteria.quick.mtime);
          if (ts.result !== "equal") {
            metaDiff = true;
            reasons.push("mtime");
          }
        }

        const attr = compareAttributes(s, l, criteria.quick.attributes);
        if (attr && attr.metadata.result === "different") {
          metaDiff = true;
          reasons.push(...attr.metadata.fields);
        }

        if (verifyContent && s.crc32 !== undefined && !contentDiff) {
          try {
            const stream = await liveProvider.read(l.fsPath, { signal });
            liveCrc32 = await crc32Stream(stream, signal, {
              onBytes: (n) => {
                bytesHashed += n;
                reportProgress(s.path, false);
              },
            });
            if (liveCrc32 !== s.crc32) {
              contentDiff = true;
              reasons.push("crc32");
            }
          } catch (err) {
            if (isCancelErr(err, signal)) {
              throw new SnapshotError("CANCELED", "Snapshot comparison was cancelled.", {
                cause: err,
              });
            }
            readFailed = true;
            reasons.push("error");
          }
        }

        const status: SnapshotDiffStatus = readFailed
          ? "error"
          : contentDiff
            ? "modified"
            : metaDiff
              ? "metadata-changed"
              : "unchanged";

        record({
          path: s.path,
          status,
          snapshot: s,
          live: walkedToFsStat(l, liveCrc32),
          reasons,
        });
      }

      snapNext = await snapIter.next();
      liveNext = await liveIter.next();
    }
  } finally {
    await Promise.allSettled([
      snapIter.return?.() ?? Promise.resolve(),
      liveIter.return?.() ?? Promise.resolve(),
    ]);
  }

  summary.totalBytesChanged = summary.bytesAdded + summary.bytesDeleted + summary.bytesModified;
  summary.durationMs = Date.now() - startedAt;
  reportProgress(undefined, true);

  return { summary, diffs };
}

/**
 * Verify a live directory tree against a snapshot and report drift.
 *
 * Defaults to verifying content CRC-32 when the snapshot includes CRCs, and
 * truthfully reports `summary.confidence` (`"content-crc32"` vs `"metadata-only"`).
 */
export async function verifySnapshot(
  snapshot: SnapshotReader,
  liveRoot: FsPath,
  opts: VerifySnapshotOptions = {}
): Promise<VerifySnapshotResult> {
  const verifyContent = opts.verifyContent ?? snapshot.header.options.includeCrc32;
  const result = await compareSnapshotWithLive(snapshot, liveRoot, {
    ...opts,
    verifyContent,
  });

  const { summary } = result;
  const drifted =
    summary.added > 0 ||
    summary.deleted > 0 ||
    summary.modified > 0 ||
    summary.metadataChanged > 0 ||
    summary.typeChanged > 0;

  const failOnDifference = opts.failOnDifference ?? true;
  const ok = summary.errors === 0 && (!failOnDifference || !drifted);

  return {
    ...result,
    ok,
    drifted,
  };
}
