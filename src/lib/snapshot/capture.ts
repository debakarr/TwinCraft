/**
 * Streaming, cancellable, bounded-memory folder snapshot capture (issue #24).
 *
 * Walks any `FileSystemProvider` in deterministic UTF-8 byte order using
 * O(depth) memory (never materializes a full-tree array), optionally computes
 * streaming IEEE 802.3 CRC-32 checksums, hashes the entry stream with streaming
 * SHA-256, and pipes JSONL directly through Web `CompressionStream("gzip")`.
 *
 * Pure, worker-safe: zero React, DOM, or Electron dependencies.
 */
import { crc32Stream } from "@/lib/folder/crc32";
import { MAX_SYMLINK_DEPTH, resolveSymlinkForWalk } from "@/lib/folder/symlinks";
import { checkAborted, FsError, isFsError } from "@/lib/fs/errors";
import { fsRegistry, parseFsPath } from "@/lib/fs/registry";
import { readStreamBytes } from "@/lib/fs/streams";
import type { FileSystemProvider, FsDirEntry, FsPath, ProviderRegistry } from "@/lib/fs/types";
import { assertSessionUnlocked } from "@/lib/sessions/lock";
import {
  SNAPSHOT_FORMAT_ID,
  SNAPSHOT_FORMAT_VERSION,
  SnapshotError,
  compareUtf8ByteOrder,
  serializeSnapshotEntry,
  serializeSnapshotFooter,
  serializeSnapshotHeader,
  type SnapshotAnnotations,
  type SnapshotEntry,
  type SnapshotFooter,
  type SnapshotHeader,
} from "./format";
import { Sha256 } from "./sha256";

const utf8Encoder = new TextEncoder();
const CHUNK_FLUSH_BYTES = 64 * 1024;
const PROGRESS_MIN_INTERVAL_MS = 40;

export interface CaptureProgressInfo {
  entries: number;
  bytesHashed: number;
  errors: number;
  currentPath?: string;
}

export interface CaptureSummary {
  entries: number;
  files: number;
  dirs: number;
  symlinks: number;
  errors: number;
  totalBytes: number;
  durationMs: number;
  sha256: string;
}

export interface CaptureSnapshotOptions {
  includeCrc32: boolean;
  followSymlinks: boolean;
  includeEmptyDirs: boolean;
  /** Include dot-prefixed hidden entries (default `true` for complete snapshots). */
  includeHidden?: boolean;
  /** Optional privacy-preserving annotations to store in header. */
  annotations?: SnapshotAnnotations;
  /** Override display root stored in header (never an authorization token). */
  rootDisplayName?: string;
  /** Override `createdAt` ISO timestamp (useful for deterministic tests). */
  createdAt?: string;
  /** Optional tool identifier stored in header. */
  tool?: string;
  registry?: ProviderRegistry;
  signal?: AbortSignal;
  onProgress?: (done: number, total?: number, info?: CaptureProgressInfo) => void;
  /** Invoked once capture finishes streaming with final header & summary stats. */
  onComplete?: (result: { header: SnapshotHeader; footer: SnapshotFooter; summary: CaptureSummary }) => void;
}

export interface SortedWalkEntry {
  relPath: string;
  fsPath: FsPath;
  kind: "file" | "dir" | "symlink";
  size?: number;
  mtimeMs?: number;
  mode?: number;
  attrs?: number;
  uid?: number;
  gid?: number;
  linkTarget?: string;
  error?: { code: string; message: string };
}

export interface SortedWalkOptions {
  followSymlinks: boolean;
  includeEmptyDirs: boolean;
  includeHidden?: boolean;
  signal?: AbortSignal;
}

/**
 * Derive a safe display root label from an `FsPath` without leaking opaque
 * tokens or raw host credentials.
 */
function deriveDisplayRoot(rootPath: FsPath): string {
  const { inner } = parseFsPath(rootPath);
  const parts = inner.split("/").filter(Boolean);
  if (parts.length === 0) return "/";
  // Drop opaque root IDs (e.g. `browser://d1/my-folder` -> `my-folder`).
  if (parts.length >= 2) {
    return parts.slice(1).join("/");
  }
  return parts[0];
}

/**
 * Normalize a symlink target so within-root provider URLs become clean relative
 * paths and NUL bytes are never emitted.
 */
function sanitizeLinkTarget(rootPath: FsPath, rawTarget: string | undefined): string | undefined {
  if (rawTarget === undefined || rawTarget.includes("\0")) return undefined;
  const cleanRoot = rootPath.endsWith("/") ? rootPath : `${rootPath}/`;
  if (rawTarget.startsWith(cleanRoot)) {
    return rawTarget.slice(cleanRoot.length);
  }
  return rawTarget;
}

function isCanceledError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (isFsError(err) && err.code === "ECANCELED") return true;
  if (err instanceof SnapshotError && err.code === "CANCELED") return true;
  return false;
}

/**
 * Walk a provider directory tree and yield entries in strict UTF-8 byte order
 * (`compareUtf8ByteOrder`) using O(depth * branching) memory.
 *
 * Ordering trick: within any directory, a subdirectory `d` has two events:
 *   1. `{ kind: "entry", sortKey: d }` (the directory itself)
 *   2. `{ kind: "descend", sortKey: d + "/" }` (all descendants of `d`)
 * Sorting these work items by `sortKey` guarantees exact global UTF-8 byte
 * order even when sibling names fall between `d` and `d + "/"` (e.g. `a`, `a-b`, `a/x`).
 */
export async function* streamSortedTreeEntries(
  provider: FileSystemProvider,
  rootPath: FsPath,
  opts: SortedWalkOptions
): AsyncGenerator<SortedWalkEntry, void, void> {
  const { followSymlinks, includeEmptyDirs, signal } = opts;
  const includeHidden = opts.includeHidden !== false;
  const needsStatForPosix = provider.capabilities.has("chmod");

  checkAborted(signal, rootPath);
  const rootStat = await provider.stat(rootPath, { followSymlinks: true, signal });
  if (rootStat.kind !== "dir") {
    throw new FsError("ENOTDIR", `"${rootStat.name}" is not a directory.`, { path: rootPath });
  }

  /**
   * Peek whether a directory contains any non-empty content (file, symlink, or
   * unreadable subdir) when `includeEmptyDirs === false`. Uses O(depth) memory.
   */
  async function dirHasNonEmptyContent(
    dirPath: FsPath,
    visited: ReadonlySet<string>,
    symlinkDepth: number,
    prefetched?: FsDirEntry[]
  ): Promise<boolean> {
    checkAborted(signal, dirPath);
    let children: FsDirEntry[];
    try {
      children = prefetched ?? (await provider.list(dirPath, { signal }));
    } catch (err) {
      if (isCanceledError(err, signal)) throw err;
      // Unreadable directory produces an error entry, so treat as non-empty.
      return true;
    }
    for (const child of children) {
      if (!includeHidden && child.name.startsWith(".")) continue;
      if (child.kind === "file") return true;
      if (child.kind === "symlink") {
        if (!followSymlinks) return true;
        const res = await resolveSymlinkForWalk(
          provider,
          rootPath,
          child.path,
          child.linkTarget,
          "always",
          visited,
          symlinkDepth,
          signal
        );
        if (res.action !== "follow" || res.targetStat.kind !== "dir") return true;
        const nextVisited = new Set(visited);
        nextVisited.add(res.resolvedTargetPath ?? res.targetStat.path);
        if (symlinkDepth + 1 >= MAX_SYMLINK_DEPTH) return true;
        if (await dirHasNonEmptyContent(child.path, nextVisited, symlinkDepth + 1)) return true;
      } else if (child.kind === "dir") {
        const nextVisited = new Set(visited);
        nextVisited.add(child.path);
        if (await dirHasNonEmptyContent(child.path, nextVisited, symlinkDepth)) return true;
      }
    }
    return false;
  }

  async function enrichMetadata(
    entry: FsDirEntry,
    relPath: string,
    kind: "file" | "dir" | "symlink"
  ): Promise<SortedWalkEntry> {
    let size = entry.size;
    let mtimeMs = entry.mtimeMs;
    let mode = entry.mode;
    let attrs = entry.attrs;
    let uid = entry.uid;
    let gid = entry.gid;
    let linkTarget = entry.linkTarget;

    const needBasic = kind === "file" && (size === undefined || mtimeMs === undefined);
    const needPosix = needsStatForPosix && mode === undefined;

    if (needBasic || needPosix) {
      try {
        const st = await provider.stat(entry.path, { followSymlinks: false, signal });
        if (kind === "file") {
          size = st.size;
          mtimeMs = st.mtimeMs;
        } else if (st.mtimeMs !== undefined && mtimeMs === undefined) {
          mtimeMs = st.mtimeMs;
        }
        mode = st.mode ?? mode;
        attrs = st.attrs ?? attrs;
        uid = st.uid ?? uid;
        gid = st.gid ?? gid;
        linkTarget = st.linkTarget ?? linkTarget;
      } catch (err) {
        if (isCanceledError(err, signal)) throw err;
        return {
          relPath,
          fsPath: entry.path,
          kind,
          error: {
            code: isFsError(err) ? err.code : "EIO",
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }
    }

    const cleanTarget =
      kind === "symlink" ? sanitizeLinkTarget(rootPath, linkTarget) : undefined;

    return {
      relPath,
      fsPath: entry.path,
      kind,
      ...(kind === "file" && size !== undefined ? { size } : {}),
      ...(mtimeMs !== undefined ? { mtimeMs } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(attrs !== undefined ? { attrs } : {}),
      ...(uid !== undefined ? { uid } : {}),
      ...(gid !== undefined ? { gid } : {}),
      ...(cleanTarget !== undefined ? { linkTarget: cleanTarget } : {}),
    };
  }

  interface WorkItem {
    action: "emit" | "descend";
    sortKey: string;
    name: string;
    entry: FsDirEntry;
    descendPath?: FsPath;
    descendVisited?: Set<string>;
    descendDepth?: number;
    prefetchedChildren?: FsDirEntry[];
    resolvedStat?: {
      kind: "file" | "dir" | "symlink";
      size?: number;
      mtimeMs?: number;
      mode?: number;
      attrs?: number;
      uid?: number;
      gid?: number;
    };
    error?: { code: string; message: string };
  }

  async function* visitDir(
    dirPath: FsPath,
    relPrefix: string,
    visitedDirs: ReadonlySet<string>,
    symlinkDepth: number,
    prefetched?: FsDirEntry[]
  ): AsyncGenerator<SortedWalkEntry, void, void> {
    checkAborted(signal, dirPath);
    let children: FsDirEntry[];
    try {
      children = prefetched ?? (await provider.list(dirPath, { signal }));
    } catch (err) {
      if (isCanceledError(err, signal)) throw err;
      if (!relPrefix) throw err;
      yield {
        relPath: relPrefix,
        fsPath: dirPath,
        kind: "dir",
        error: {
          code: isFsError(err) ? err.code : "EIO",
          message: err instanceof Error ? err.message : String(err),
        },
      };
      return;
    }

    const work: WorkItem[] = [];
    for (const child of children) {
      checkAborted(signal, child.path);
      if (!includeHidden && child.name.startsWith(".")) continue;
      if (child.kind === "other") continue;

      if (child.kind === "symlink") {
        if (!followSymlinks) {
          work.push({ action: "emit", sortKey: child.name, name: child.name, entry: child });
          continue;
        }
        const res = await resolveSymlinkForWalk(
          provider,
          rootPath,
          child.path,
          child.linkTarget,
          "always",
          visitedDirs,
          symlinkDepth,
          signal
        );
        if (res.action === "error") {
          work.push({
            action: "emit",
            sortKey: child.name,
            name: child.name,
            entry: child,
            error: { code: res.code, message: res.message },
          });
          continue;
        }
        if (res.action === "keep-link") {
          work.push({ action: "emit", sortKey: child.name, name: child.name, entry: child });
          continue;
        }
        const st = res.targetStat;
        if (st.kind === "dir") {
          if (symlinkDepth + 1 >= MAX_SYMLINK_DEPTH) {
            work.push({
              action: "emit",
              sortKey: child.name,
              name: child.name,
              entry: child,
              error: {
                code: "ELOOP",
                message: `Symbolic link depth limit (${MAX_SYMLINK_DEPTH}) exceeded.`,
              },
            });
            continue;
          }
          const nextVisited = new Set(visitedDirs);
          nextVisited.add(res.resolvedTargetPath ?? st.path);
          work.push({
            action: "emit",
            sortKey: child.name,
            name: child.name,
            entry: child,
            resolvedStat: {
              kind: "dir",
              mtimeMs: st.mtimeMs,
              mode: st.mode,
              attrs: st.attrs,
              uid: st.uid,
              gid: st.gid,
            },
            descendVisited: nextVisited,
            descendDepth: symlinkDepth + 1,
          });
          work.push({
            action: "descend",
            sortKey: `${child.name}/`,
            name: child.name,
            entry: child,
            descendPath: child.path,
            descendVisited: nextVisited,
            descendDepth: symlinkDepth + 1,
          });
        } else if (st.kind === "file") {
          work.push({
            action: "emit",
            sortKey: child.name,
            name: child.name,
            entry: child,
            resolvedStat: {
              kind: "file",
              size: st.size,
              mtimeMs: st.mtimeMs,
              mode: st.mode,
              attrs: st.attrs,
              uid: st.uid,
              gid: st.gid,
            },
          });
        }
        continue;
      }

      if (child.kind === "dir") {
        const nextVisited = new Set(visitedDirs);
        nextVisited.add(child.path);
        work.push({
          action: "emit",
          sortKey: child.name,
          name: child.name,
          entry: child,
          descendVisited: nextVisited,
          descendDepth: symlinkDepth,
        });
        work.push({
          action: "descend",
          sortKey: `${child.name}/`,
          name: child.name,
          entry: child,
          descendPath: child.path,
          descendVisited: nextVisited,
          descendDepth: symlinkDepth,
        });
        continue;
      }

      // file
      work.push({ action: "emit", sortKey: child.name, name: child.name, entry: child });
    }

    work.sort((a, b) => compareUtf8ByteOrder(a.sortKey, b.sortKey));

    // Track empty-dir decisions between a dir's `emit` and its later `descend`
    const skippedEmptyDirs = new Set<string>();
    const prefetchedDirChildren = new Map<string, FsDirEntry[]>();

    for (const item of work) {
      checkAborted(signal, item.entry.path);
      const relPath = relPrefix ? `${relPrefix}/${item.name}` : item.name;

      if (item.action === "descend") {
        if (skippedEmptyDirs.has(item.name)) continue;
        const cached = prefetchedDirChildren.get(item.name);
        prefetchedDirChildren.delete(item.name);
        yield* visitDir(
          item.descendPath ?? item.entry.path,
          relPath,
          item.descendVisited ?? visitedDirs,
          item.descendDepth ?? symlinkDepth,
          cached
        );
        continue;
      }

      // action === "emit"
      if (item.error) {
        const cleanTarget = sanitizeLinkTarget(rootPath, item.entry.linkTarget);
        yield {
          relPath,
          fsPath: item.entry.path,
          kind: "symlink",
          ...(item.entry.mtimeMs !== undefined ? { mtimeMs: item.entry.mtimeMs } : {}),
          ...(cleanTarget !== undefined ? { linkTarget: cleanTarget } : {}),
          error: item.error,
        };
        continue;
      }

      const effectiveKind = item.resolvedStat?.kind ?? (item.entry.kind as "file" | "dir" | "symlink");

      if (effectiveKind === "dir") {
        // Check if directory is readable / non-empty when `includeEmptyDirs === false`
        let subChildren: FsDirEntry[] | undefined;
        let listError: { code: string; message: string } | undefined;
        if (!includeEmptyDirs) {
          try {
            subChildren = await provider.list(item.entry.path, { signal });
          } catch (err) {
            if (isCanceledError(err, signal)) throw err;
            listError = {
              code: isFsError(err) ? err.code : "EIO",
              message: err instanceof Error ? err.message : String(err),
            };
          }
          if (!listError) {
            const hasContent = await dirHasNonEmptyContent(
              item.entry.path,
              item.descendVisited ?? visitedDirs,
              item.descendDepth ?? symlinkDepth,
              subChildren
            );
            if (!hasContent) {
              skippedEmptyDirs.add(item.name);
              continue;
            }
            if (subChildren) prefetchedDirChildren.set(item.name, subChildren);
          } else {
            // Emit the unreadable directory with its error and don't descend again.
            skippedEmptyDirs.add(item.name);
            yield {
              relPath,
              fsPath: item.entry.path,
              kind: "dir",
              error: listError,
            };
            continue;
          }
        }

        if (item.resolvedStat) {
          yield {
            relPath,
            fsPath: item.entry.path,
            kind: "dir",
            ...(item.resolvedStat.mtimeMs !== undefined ? { mtimeMs: item.resolvedStat.mtimeMs } : {}),
            ...(item.resolvedStat.mode !== undefined ? { mode: item.resolvedStat.mode } : {}),
            ...(item.resolvedStat.attrs !== undefined ? { attrs: item.resolvedStat.attrs } : {}),
            ...(item.resolvedStat.uid !== undefined ? { uid: item.resolvedStat.uid } : {}),
            ...(item.resolvedStat.gid !== undefined ? { gid: item.resolvedStat.gid } : {}),
          };
        } else {
          yield await enrichMetadata(item.entry, relPath, "dir");
        }
        continue;
      }

      if (item.resolvedStat && effectiveKind === "file") {
        yield {
          relPath,
          fsPath: item.entry.path,
          kind: "file",
          ...(item.resolvedStat.size !== undefined ? { size: item.resolvedStat.size } : {}),
          ...(item.resolvedStat.mtimeMs !== undefined ? { mtimeMs: item.resolvedStat.mtimeMs } : {}),
          ...(item.resolvedStat.mode !== undefined ? { mode: item.resolvedStat.mode } : {}),
          ...(item.resolvedStat.attrs !== undefined ? { attrs: item.resolvedStat.attrs } : {}),
          ...(item.resolvedStat.uid !== undefined ? { uid: item.resolvedStat.uid } : {}),
          ...(item.resolvedStat.gid !== undefined ? { gid: item.resolvedStat.gid } : {}),
        };
        continue;
      }

      yield await enrichMetadata(item.entry, relPath, effectiveKind);
    }
  }

  const visited = new Set<string>([rootPath]);
  yield* visitDir(rootPath, "", visited, 0);
}

/**
 * Capture a point-in-time folder snapshot as a deterministic, gzip-compressed
 * JSON Lines `ReadableStream<Uint8Array>`.
 *
 * Capture is strictly read-only and works on locked sessions.
 */
export async function captureSnapshot(
  root: FsPath,
  opts: CaptureSnapshotOptions
): Promise<ReadableStream<Uint8Array>> {
  const registry = opts.registry ?? fsRegistry;
  const signal = opts.signal;
  checkAborted(signal, root);

  const { provider, path: canonicalRoot } = registry.resolve(root);
  // Validate root exists and is a directory before creating the output stream.
  const rootStat = await provider.stat(canonicalRoot, { followSymlinks: true, signal });
  if (rootStat.kind !== "dir") {
    throw new FsError("ENOTDIR", `"${rootStat.name}" is not a directory.`, { path: canonicalRoot });
  }

  const header: SnapshotHeader = {
    format: SNAPSHOT_FORMAT_ID,
    version: SNAPSHOT_FORMAT_VERSION,
    root: opts.rootDisplayName ?? deriveDisplayRoot(canonicalRoot),
    createdAt: opts.createdAt ?? new Date().toISOString(),
    provider: provider.id,
    options: {
      includeCrc32: opts.includeCrc32,
      followSymlinks: opts.followSymlinks,
      includeEmptyDirs: opts.includeEmptyDirs,
    },
    ...(opts.tool !== undefined ? { tool: opts.tool } : { tool: "twincraft" }),
    ...(opts.annotations && Object.keys(opts.annotations).length > 0
      ? { annotations: opts.annotations }
      : {}),
  };

  const startedAt = Date.now();
  const sha256 = new Sha256();
  let entriesCount = 0;
  let filesCount = 0;
  let dirsCount = 0;
  let symlinksCount = 0;
  let errorsCount = 0;
  let totalBytes = 0;
  let bytesHashed = 0;
  let lastProgressAt = 0;

  const emitProgress = (currentPath?: string, force = false) => {
    if (!opts.onProgress) return;
    const now = Date.now();
    if (force || now - lastProgressAt >= PROGRESS_MIN_INTERVAL_MS) {
      lastProgressAt = now;
      opts.onProgress(entriesCount, undefined, {
        entries: entriesCount,
        bytesHashed,
        errors: errorsCount,
        currentPath,
      });
    }
  };

  const iterator = streamSortedTreeEntries(provider, canonicalRoot, {
    followSymlinks: opts.followSymlinks,
    includeEmptyDirs: opts.includeEmptyDirs,
    includeHidden: opts.includeHidden,
    signal,
  });

  let headerSent = false;
  let finished = false;

  const rawJsonlStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) {
        controller.close();
        return;
      }
      if (signal?.aborted) {
        finished = true;
        await iterator.return().catch(() => {});
        controller.error(
          new SnapshotError("CANCELED", "Snapshot capture was cancelled.", { cause: signal.reason })
        );
        return;
      }

      try {
        const chunks: Uint8Array[] = [];
        let bufferedBytes = 0;

        if (!headerSent) {
          headerSent = true;
          const headerBytes = utf8Encoder.encode(serializeSnapshotHeader(header));
          chunks.push(headerBytes);
          bufferedBytes += headerBytes.byteLength;
          emitProgress(undefined, true);
        }

        while (bufferedBytes < CHUNK_FLUSH_BYTES) {
          if (signal?.aborted) {
            finished = true;
            await iterator.return().catch(() => {});
            controller.error(
              new SnapshotError("CANCELED", "Snapshot capture was cancelled.", {
                cause: signal.reason,
              })
            );
            return;
          }

          const step = await iterator.next();
          if (step.done) {
            const digest = sha256.digestHex();
            const footer: SnapshotFooter = {
              end: true,
              entries: entriesCount,
              ...(errorsCount > 0 ? { errors: errorsCount } : {}),
              totalBytes,
              sha256: digest,
            };
            const footerBytes = utf8Encoder.encode(serializeSnapshotFooter(footer));
            chunks.push(footerBytes);
            bufferedBytes += footerBytes.byteLength;
            finished = true;

            emitProgress(undefined, true);
            opts.onComplete?.({
              header,
              footer,
              summary: {
                entries: entriesCount,
                files: filesCount,
                dirs: dirsCount,
                symlinks: symlinksCount,
                errors: errorsCount,
                totalBytes,
                durationMs: Date.now() - startedAt,
                sha256: digest,
              },
            });
            break;
          }

          const walked = step.value;
          const snapEntry: SnapshotEntry = {
            path: walked.relPath,
            kind: walked.kind,
            ...(walked.size !== undefined ? { size: walked.size } : {}),
            ...(walked.mtimeMs !== undefined ? { mtimeMs: walked.mtimeMs } : {}),
            ...(walked.mode !== undefined ? { mode: walked.mode } : {}),
            ...(walked.attrs !== undefined ? { attrs: walked.attrs } : {}),
            ...(walked.uid !== undefined ? { uid: walked.uid } : {}),
            ...(walked.gid !== undefined ? { gid: walked.gid } : {}),
            ...(walked.linkTarget !== undefined ? { linkTarget: walked.linkTarget } : {}),
            ...(walked.error ? { error: walked.error } : {}),
          };

          if (walked.kind === "file") {
            filesCount++;
            if (walked.size !== undefined) totalBytes += walked.size;
            if (opts.includeCrc32 && !snapEntry.error) {
              try {
                const fileStream = await provider.read(walked.fsPath, { signal });
                const crc = await crc32Stream(fileStream, signal, {
                  onBytes: (n) => {
                    bytesHashed += n;
                    emitProgress(walked.relPath, false);
                  },
                });
                snapEntry.crc32 = crc;
              } catch (err) {
                if (isCanceledError(err, signal)) {
                  finished = true;
                  await iterator.return().catch(() => {});
                  controller.error(
                    new SnapshotError("CANCELED", "Snapshot capture was cancelled.", { cause: err })
                  );
                  return;
                }
                snapEntry.error = {
                  code: isFsError(err) ? err.code : "EIO",
                  message: err instanceof Error ? err.message : String(err),
                };
              }
            }
          } else if (walked.kind === "dir") {
            dirsCount++;
          } else if (walked.kind === "symlink") {
            symlinksCount++;
          }

          if (snapEntry.error) {
            errorsCount++;
          }
          entriesCount++;

          const lineBytes = utf8Encoder.encode(serializeSnapshotEntry(snapEntry));
          sha256.update(lineBytes);
          chunks.push(lineBytes);
          bufferedBytes += lineBytes.byteLength;
          emitProgress(walked.relPath, false);
        }

        if (chunks.length === 1) {
          controller.enqueue(chunks[0]);
        } else if (chunks.length > 1) {
          const merged = new Uint8Array(bufferedBytes);
          let pos = 0;
          for (const c of chunks) {
            merged.set(c, pos);
            pos += c.byteLength;
          }
          controller.enqueue(merged);
        }

        if (finished) {
          controller.close();
        }
      } catch (err) {
        finished = true;
        await iterator.return().catch(() => {});
        if (isCanceledError(err, signal)) {
          controller.error(
            new SnapshotError("CANCELED", "Snapshot capture was cancelled.", { cause: err })
          );
        } else {
          controller.error(err);
        }
      }
    },

    async cancel() {
      finished = true;
      await iterator.return().catch(() => {});
    },
  });

  if (typeof CompressionStream === "undefined") {
    throw new SnapshotError(
      "CORRUPT_GZIP",
      "GZIP CompressionStream is unavailable in this runtime."
    );
  }

  return rawJsonlStream.pipeThrough(
    new CompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>
  );
}

/**
 * Convenience wrapper that captures a snapshot into an in-memory `Blob` plus
 * header/footer/summary metadata (suitable for Save File Picker / download).
 */
export async function captureSnapshotBlob(
  root: FsPath,
  opts: CaptureSnapshotOptions
): Promise<{
  blob: Blob;
  bytes: Uint8Array;
  header: SnapshotHeader;
  footer: SnapshotFooter;
  summary: CaptureSummary;
}> {
  let completed:
    | { header: SnapshotHeader; footer: SnapshotFooter; summary: CaptureSummary }
    | undefined;
  const stream = await captureSnapshot(root, {
    ...opts,
    onComplete: (res) => {
      completed = res;
      opts.onComplete?.(res);
    },
  });
  const bytes = await readStreamBytes(stream, { signal: opts.signal });
  if (!completed) {
    throw new SnapshotError("CANCELED", "Snapshot capture did not complete.");
  }
  const exact = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  exact.set(bytes);
  return {
    blob: new Blob([exact], { type: "application/gzip" }),
    bytes: exact,
    ...completed,
  };
}

export interface SaveSnapshotOptions extends CaptureSnapshotOptions {
  /** Enforce the session lock write guard when saving into a locked session destination. */
  locked?: boolean;
}

export interface SaveSnapshotResult {
  destPath: FsPath;
  header: SnapshotHeader;
  footer: SnapshotFooter;
  summary: CaptureSummary;
}

/**
 * Capture a snapshot from `root` and stream it directly to `destPath` via
 * `@/lib/fs`, enforcing the session lock write guard (`assertSessionUnlocked`)
 * and leaving no partial file if cancelled or failed mid-stream.
 */
export async function saveSnapshotToPath(
  root: FsPath,
  destPath: FsPath,
  opts: SaveSnapshotOptions
): Promise<SaveSnapshotResult> {
  assertSessionUnlocked(opts.locked);
  const registry = opts.registry ?? fsRegistry;
  const { provider: dstProvider, path: canonicalDest } = registry.resolve(destPath);
  if (!dstProvider.write || !dstProvider.capabilities.has("write")) {
    throw new FsError("EPERM", `Provider "${dstProvider.label}" does not support writing.`, {
      path: canonicalDest,
    });
  }

  let completed:
    | { header: SnapshotHeader; footer: SnapshotFooter; summary: CaptureSummary }
    | undefined;

  const stream = await captureSnapshot(root, {
    ...opts,
    onComplete: (res) => {
      completed = res;
      opts.onComplete?.(res);
    },
  });

  try {
    await dstProvider.write(canonicalDest, stream, { signal: opts.signal });
  } catch (err) {
    if (isCanceledError(err, opts.signal)) {
      throw new SnapshotError("CANCELED", "Snapshot capture was cancelled.", { cause: err });
    }
    throw err;
  }

  if (!completed) {
    throw new SnapshotError("CANCELED", "Snapshot capture did not complete.");
  }

  return {
    destPath: canonicalDest,
    ...completed,
  };
}
