/**
 * High-level archive extract & compress operations across any `FileSystemProvider`
 * (issue #16).
 *
 * Guarantees:
 * - Enforces session write lock (`assertSessionUnlocked`) in the operation layer.
 * - Preflight overwrite protection: never silently overwrites existing files or
 *   archives; `onConflict: "fail"` (default) reports all conflicts before the
 *   first write so nothing is half-written.
 * - Transactional rollback on cancel/error: removes only files and directories
 *   created by this run; pre-existing files are preserved via temp-sibling
 *   staging and never deleted on rollback.
 * - Symlink confinement: never writes outside the destination root; skips
 *   symlinks during extraction with a warning.
 *
 * Worker-safe: zero React, DOM, or Node-only imports.
 */
import { assertSessionUnlocked } from "@/lib/sessions/lock";
import { checkAborted, FsError } from "../errors";
import { fsRegistry, joinFsPath, parentFsPath } from "../registry";
import { readStreamBytes } from "../streams";
import type { FileSystemProvider, FsPath, ProviderRegistry } from "../types";
import { normalizeArchiveEntryPath } from "./paths";
import { invalidateArchiveCache } from "./provider";
import { ArchiveError, type ArchiveProgress, type ArchiveWarning } from "./types";
import { createZipBytes, type ZipWriteEntry } from "./zipWriter";

export type ExtractConflictPolicy = "skip" | "overwrite" | "fail";

/**
 * Structured `FsError("EEXIST")` thrown when extraction or ZIP creation would
 * overwrite existing destination file(s) under the default non-overwriting policy.
 */
export class ArchiveConflictError extends FsError {
  readonly conflicts: readonly string[];

  constructor(conflicts: readonly string[], path?: string, message?: string) {
    const preview = conflicts.slice(0, 3).join(", ");
    const extra = conflicts.length > 3 ? ` (+${conflicts.length - 3} more)` : "";
    super(
      "EEXIST",
      message ??
        `${conflicts.length} destination file(s) already exist (${preview}${extra}).`,
      { path }
    );
    this.name = "ArchiveConflictError";
    this.conflicts = [...conflicts];
  }
}

export function isArchiveConflictError(err: unknown): err is ArchiveConflictError {
  return err instanceof ArchiveConflictError;
}

export interface ExtractArchiveOptions {
  /** Root `FsPath` of the archive (e.g. `zip+browser://d1/bundle.zip!`). */
  archiveRoot: FsPath;
  /** Destination directory `FsPath` on a writable `FileSystemProvider`. */
  destinationDir: FsPath;
  /**
   * Optional subset of relative entry paths (files or folders) inside the
   * archive to extract. When omitted, extracts the entire archive.
   */
  entryPaths?: readonly string[];
  /**
   * Conflict policy when a destination file already exists:
   * - `"fail"` (default): preflight-checks all targets and throws
   *   `ArchiveConflictError` before writing anything.
   * - `"skip"`: leaves existing files untouched and lists them in `skippedPaths`.
   * - `"overwrite"`: replaces existing files safely via temp-sibling staging.
   */
  onConflict?: ExtractConflictPolicy;
  /** Session lock state; throws `SessionLockedError` when `true`. */
  locked?: boolean;
  registry?: ProviderRegistry;
  signal?: AbortSignal;
  onProgress?: (progress: ArchiveProgress) => void;
}

export interface ExtractArchiveResult {
  extractedFiles: number;
  extractedDirs: number;
  bytesWritten: number;
  skippedPaths: string[];
  warnings: ArchiveWarning[];
}

interface ExtractItem {
  relPath: string;
  srcPath: FsPath;
  kind: "file" | "dir";
  size: number;
  mode?: number;
}

let tempSeq = 0;
function makeTempSiblingPath(targetPath: FsPath): FsPath {
  tempSeq += 1;
  const parent = parentFsPath(targetPath);
  const token = `${Date.now().toString(36)}-${tempSeq.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  return joinFsPath(parent, `.twincraft-tmp-${token}`);
}

async function pathExists(
  provider: FileSystemProvider,
  path: FsPath,
  signal?: AbortSignal
): Promise<boolean> {
  try {
    await provider.stat(path, { followSymlinks: false, signal });
    return true;
  } catch (err) {
    if (err instanceof FsError && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      return false;
    }
    throw err;
  }
}

async function collectExtractItems(
  srcProvider: FileSystemProvider,
  archiveRoot: FsPath,
  entryPaths: readonly string[] | undefined,
  warnings: ArchiveWarning[],
  signal?: AbortSignal
): Promise<ExtractItem[]> {
  const items: ExtractItem[] = [];
  const seen = new Set<string>();

  const walkDir = async (dirPath: FsPath, relPrefix: string): Promise<void> => {
    checkAborted(signal, dirPath);
    const children = await srcProvider.list(dirPath, { signal });
    for (const child of children) {
      checkAborted(signal, child.path);
      const rawRel = relPrefix ? `${relPrefix}/${child.name}` : child.name;
      const norm = normalizeArchiveEntryPath(rawRel, archiveRoot);
      if (!norm || seen.has(norm.path)) continue;

      if (child.kind === "symlink") {
        warnings.push({
          code: "SKIPPED_SYMLINK",
          path: norm.path,
          message: `Skipped symlink "${norm.path}" during extraction for safety.`,
        });
        continue;
      }
      if (child.kind === "dir") {
        seen.add(norm.path);
        items.push({ relPath: norm.path, srcPath: child.path, kind: "dir", size: 0, mode: child.mode });
        await walkDir(child.path, norm.path);
      } else if (child.kind === "file") {
        seen.add(norm.path);
        let size = child.size;
        if (size === undefined) {
          const st = await srcProvider.stat(child.path, { signal });
          size = st.size;
        }
        items.push({ relPath: norm.path, srcPath: child.path, kind: "file", size, mode: child.mode });
      }
    }
  };

  if (!entryPaths || entryPaths.length === 0) {
    await walkDir(archiveRoot, "");
    return items;
  }

  for (const rawTarget of entryPaths) {
    checkAborted(signal, archiveRoot);
    const norm = normalizeArchiveEntryPath(rawTarget, archiveRoot);
    if (!norm || seen.has(norm.path)) continue;
    const targetPath = joinFsPath(archiveRoot, norm.path);
    const st = await srcProvider.stat(targetPath, { followSymlinks: false, signal });
    if (st.kind === "symlink") {
      warnings.push({
        code: "SKIPPED_SYMLINK",
        path: norm.path,
        message: `Skipped symlink "${norm.path}" during extraction for safety.`,
      });
      continue;
    }
    if (st.kind === "dir") {
      seen.add(norm.path);
      items.push({ relPath: norm.path, srcPath: targetPath, kind: "dir", size: 0, mode: st.mode });
      await walkDir(targetPath, norm.path);
    } else if (st.kind === "file") {
      seen.add(norm.path);
      items.push({
        relPath: norm.path,
        srcPath: targetPath,
        kind: "file",
        size: st.size,
        mode: st.mode,
      });
    }
  }

  return items;
}

async function ensureDirTracked(
  dstProvider: FileSystemProvider,
  dirPath: FsPath,
  rootPath: FsPath,
  createdDirs: FsPath[],
  createdDirSet: Set<FsPath>,
  signal?: AbortSignal
): Promise<void> {
  if (dirPath === rootPath || !dstProvider.mkdir) return;
  const toCreate: FsPath[] = [];
  let cur = dirPath;
  while (cur !== rootPath) {
    try {
      const st = await dstProvider.stat(cur, { signal });
      if (st.kind === "dir") break;
    } catch {
      if (!createdDirSet.has(cur)) toCreate.push(cur);
    }
    const parent = parentFsPath(cur);
    if (parent === cur) break;
    cur = parent;
  }
  toCreate.reverse();
  for (const d of toCreate) {
    checkAborted(signal, d);
    await dstProvider.mkdir(d, { recursive: true, signal });
    createdDirSet.add(d);
    createdDirs.push(d);
  }
}

/**
 * Extract selected entries (or the full archive) from an archive provider into
 * a writable folder provider, honoring session locks, overwrite protection,
 * and safe rollback that never deletes pre-existing destination files.
 */
export async function extractArchiveEntries(
  opts: ExtractArchiveOptions
): Promise<ExtractArchiveResult> {
  assertSessionUnlocked(opts.locked);

  const registry = opts.registry ?? fsRegistry;
  const signal = opts.signal;
  const onConflict: ExtractConflictPolicy = opts.onConflict ?? "fail";
  checkAborted(signal, opts.archiveRoot);

  const { provider: srcProvider, path: canonicalRoot } = registry.resolve(opts.archiveRoot);
  const { provider: dstProvider, path: canonicalDest } = registry.resolve(opts.destinationDir);

  if (!dstProvider.write || !dstProvider.capabilities.has("write")) {
    throw new FsError("EPERM", `Destination provider "${dstProvider.label}" does not support writing.`, {
      path: canonicalDest,
    });
  }

  const warnings: ArchiveWarning[] = [];
  const items = await collectExtractItems(
    srcProvider,
    canonicalRoot,
    opts.entryPaths,
    warnings,
    signal
  );

  // Preflight: validate confinement and stat every target file BEFORE writing anything.
  const existingTargets = new Set<FsPath>();
  const conflicts: string[] = [];

  for (const item of items) {
    checkAborted(signal, canonicalDest);
    const dstPath = joinFsPath(canonicalDest, item.relPath);
    if (dstPath !== canonicalDest && !dstPath.startsWith(canonicalDest + "/")) {
      throw new ArchiveError(
        "PATH_TRAVERSAL",
        `Refusing to extract "${item.relPath}" outside destination root.`,
        { path: dstPath }
      );
    }
    if (item.kind === "file") {
      if (await pathExists(dstProvider, dstPath, signal)) {
        existingTargets.add(dstPath);
        conflicts.push(item.relPath);
      }
    }
  }

  if (conflicts.length > 0 && onConflict === "fail") {
    throw new ArchiveConflictError(conflicts, canonicalDest);
  }

  const skippedPaths: string[] = [];
  const totalEntries = items.length;
  const totalBytes = items.reduce(
    (s, item) =>
      onConflict === "skip" &&
      item.kind === "file" &&
      existingTargets.has(joinFsPath(canonicalDest, item.relPath))
        ? s
        : s + item.size,
    0
  );

  // Track ONLY paths newly created by this run (never pre-existing destination files).
  const createdFiles: FsPath[] = [];
  const tempFiles: FsPath[] = [];
  const stagedOverwrites: Array<{ tempPath: FsPath; targetPath: FsPath }> = [];
  const deferredDirectOverwrites: Array<{ item: ExtractItem; dstPath: FsPath }> = [];
  const createdDirs: FsPath[] = [];
  const createdDirSet = new Set<FsPath>();
  const canStageViaMove = Boolean(dstProvider.move && dstProvider.capabilities.has("move"));

  let extractedFiles = 0;
  let extractedDirs = 0;
  let bytesWritten = 0;

  const cleanupPartial = async () => {
    if (!dstProvider.remove || !dstProvider.capabilities.has("remove")) return;
    for (let i = tempFiles.length - 1; i >= 0; i--) {
      await dstProvider.remove(tempFiles[i], { recursive: false }).catch(() => {});
    }
    for (let i = createdFiles.length - 1; i >= 0; i--) {
      await dstProvider.remove(createdFiles[i], { recursive: false }).catch(() => {});
    }
    // Remove only newly created directories that are now empty (recursive: false
    // ensures any pre-existing files inside a directory are never touched).
    for (let i = createdDirs.length - 1; i >= 0; i--) {
      await dstProvider.remove(createdDirs[i], { recursive: false }).catch(() => {});
    }
  };

  try {
    for (let i = 0; i < items.length; i++) {
      checkAborted(signal, canonicalDest);
      const item = items[i];
      const dstPath = joinFsPath(canonicalDest, item.relPath);

      if (item.kind === "dir") {
        await ensureDirTracked(dstProvider, dstPath, canonicalDest, createdDirs, createdDirSet, signal);
        extractedDirs++;
      } else {
        const alreadyExists = existingTargets.has(dstPath);
        if (alreadyExists && onConflict === "skip") {
          skippedPaths.push(item.relPath);
        } else if (alreadyExists && onConflict === "overwrite") {
          if (canStageViaMove) {
            // Stage overwrite into a temp sibling and commit only after all entries succeed,
            // so cancelling mid-extract leaves pre-existing files with their original bytes.
            const tempPath = makeTempSiblingPath(dstPath);
            const stream = await srcProvider.read(item.srcPath, { signal });
            tempFiles.push(tempPath);
            await dstProvider.write(tempPath, stream, { signal, mode: item.mode });
            stagedOverwrites.push({ tempPath, targetPath: dstPath });
            extractedFiles++;
            bytesWritten += item.size;
          } else {
            // Provider lacks `move`: defer overwrites until all new files succeed so an
            // earlier cancellation never modifies pre-existing targets.
            deferredDirectOverwrites.push({ item, dstPath });
          }
        } else {
          const parent = parentFsPath(dstPath);
          await ensureDirTracked(dstProvider, parent, canonicalDest, createdDirs, createdDirSet, signal);
          const stream = await srcProvider.read(item.srcPath, { signal });
          createdFiles.push(dstPath);
          await dstProvider.write(dstPath, stream, { signal, mode: item.mode });
          extractedFiles++;
          bytesWritten += item.size;
        }
      }

      opts.onProgress?.({
        doneEntries: i + 1,
        totalEntries,
        doneBytes: bytesWritten,
        totalBytes,
        currentPath: item.relPath,
      });
    }

    // Commit staged overwrites (move temp sibling -> target) after all reads succeeded
    for (const staged of stagedOverwrites) {
      checkAborted(signal, staged.targetPath);
      await dstProvider.move!(staged.tempPath, staged.targetPath, { overwrite: true, signal });
    }

    // For providers without `move`, perform direct overwrites last (never in createdFiles)
    for (const { item, dstPath } of deferredDirectOverwrites) {
      checkAborted(signal, dstPath);
      const stream = await srcProvider.read(item.srcPath, { signal });
      await dstProvider.write(dstPath, stream, { signal, mode: item.mode });
      extractedFiles++;
      bytesWritten += item.size;
    }

    return { extractedFiles, extractedDirs, bytesWritten, skippedPaths, warnings };
  } catch (err) {
    await cleanupPartial();
    if (signal?.aborted) {
      throw new FsError("ECANCELED", "Archive extraction was cancelled.", {
        path: canonicalDest,
        cause: err,
      });
    }
    throw err;
  }
}

export interface CompressSource {
  /** Provider-qualified path of a file or directory to include. */
  path: FsPath;
  /** Optional relative path inside the resulting ZIP (defaults to basename). */
  archiveName?: string;
}

export interface CompressToZipOptions {
  sources: readonly CompressSource[];
  destinationZipPath: FsPath;
  compression?: "store" | "deflate";
  /** Overwrite an existing destination archive (default `false` -> throws `ArchiveConflictError`). */
  overwrite?: boolean;
  /** Session lock state; throws `SessionLockedError` when `true`. */
  locked?: boolean;
  registry?: ProviderRegistry;
  signal?: AbortSignal;
  onProgress?: (progress: ArchiveProgress) => void;
}

export interface CompressToZipResult {
  destinationZipPath: FsPath;
  entryCount: number;
  uncompressedBytes: number;
  zipBytes: number;
}

/**
 * Create a ZIP archive from selected files and folders across any
 * `FileSystemProvider` and write it atomically to `destinationZipPath`.
 * Enforces session lock and refuses to overwrite an existing archive unless
 * `overwrite: true` is explicitly passed.
 */
export async function compressToZip(opts: CompressToZipOptions): Promise<CompressToZipResult> {
  assertSessionUnlocked(opts.locked);

  const registry = opts.registry ?? fsRegistry;
  const signal = opts.signal;
  checkAborted(signal, opts.destinationZipPath);

  const { provider: dstProvider, path: canonicalDst } = registry.resolve(opts.destinationZipPath);
  if (!dstProvider.write || !dstProvider.capabilities.has("write")) {
    throw new FsError("EPERM", `Destination provider "${dstProvider.label}" does not support writing.`, {
      path: canonicalDst,
    });
  }

  const destAlreadyExists = await pathExists(dstProvider, canonicalDst, signal);
  if (destAlreadyExists && !opts.overwrite) {
    throw new ArchiveConflictError(
      [canonicalDst],
      canonicalDst,
      `Destination archive "${canonicalDst}" already exists.`
    );
  }

  const writeEntries: ZipWriteEntry[] = [];
  let uncompressedBytes = 0;

  const walkSource = async (
    provider: FileSystemProvider,
    srcPath: FsPath,
    archiveRel: string
  ): Promise<void> => {
    checkAborted(signal, srcPath);
    const st = await provider.stat(srcPath, { followSymlinks: false, signal });
    if (st.kind === "symlink") {
      // Do not dereference arbitrary host symlinks when compressing.
      return;
    }
    if (st.kind === "dir") {
      writeEntries.push({
        path: archiveRel,
        kind: "dir",
        mtimeMs: st.mtimeMs,
        mode: st.mode,
      });
      const children = await provider.list(srcPath, { signal });
      for (const child of children) {
        const childRel = `${archiveRel}/${child.name}`;
        await walkSource(provider, child.path, childRel);
      }
      return;
    }
    if (st.kind === "file") {
      const data = await readStreamBytes(await provider.read(srcPath, { signal }), { signal });
      uncompressedBytes += data.byteLength;
      writeEntries.push({
        path: archiveRel,
        kind: "file",
        data,
        mtimeMs: st.mtimeMs,
        mode: st.mode,
        compression: opts.compression ?? "deflate",
      });
    }
  };

  for (const src of opts.sources) {
    checkAborted(signal, src.path);
    const { provider, path: canonicalSrc } = registry.resolve(src.path);
    const st = await provider.stat(canonicalSrc, { followSymlinks: false, signal });
    const baseName = src.archiveName ?? st.name;
    const norm = normalizeArchiveEntryPath(baseName, canonicalDst);
    if (!norm) {
      throw new ArchiveError("PATH_TRAVERSAL", `Invalid archive entry name "${baseName}".`, {
        path: src.path,
      });
    }
    await walkSource(provider, canonicalSrc, norm.path);
  }

  const zipBytes = await createZipBytes(writeEntries, {
    compression: opts.compression ?? "deflate",
    signal,
    onProgress: opts.onProgress,
  });

  if (destAlreadyExists && dstProvider.move && dstProvider.capabilities.has("move")) {
    const tempPath = makeTempSiblingPath(canonicalDst);
    try {
      await dstProvider.write(tempPath, zipBytes, { signal });
      await dstProvider.move(tempPath, canonicalDst, { overwrite: true, signal });
    } catch (err) {
      if (dstProvider.remove && dstProvider.capabilities.has("remove")) {
        await dstProvider.remove(tempPath, { recursive: false }).catch(() => {});
      }
      throw err;
    }
  } else {
    await dstProvider.write(canonicalDst, zipBytes, { signal });
  }

  invalidateArchiveCache(canonicalDst);
  return {
    destinationZipPath: canonicalDst,
    entryCount: writeEntries.length,
    uncompressedBytes,
    zipBytes: zipBytes.byteLength,
  };
}
