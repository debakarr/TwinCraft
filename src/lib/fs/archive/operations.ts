/**
 * High-level archive extract & compress operations across any `FileSystemProvider`
 * (issue #16).
 *
 * Guarantees:
 * - Streaming transfer with bounded memory.
 * - Symlink confinement: never writes outside the destination root; skips
 *   symlinks during extraction with a warning.
 * - Cancellation stops work promptly and removes all partial files and newly
 *   created directories left by the cancelled operation.
 *
 * Worker-safe: zero React, DOM, or Node-only imports.
 */
import { checkAborted, FsError } from "../errors";
import { fsRegistry, joinFsPath, parentFsPath } from "../registry";
import { readStreamBytes } from "../streams";
import type { FileSystemProvider, FsPath, ProviderRegistry } from "../types";
import { normalizeArchiveEntryPath } from "./paths";
import { ArchiveError, type ArchiveProgress, type ArchiveWarning } from "./types";
import { createZipBytes, type ZipWriteEntry } from "./zipWriter";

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
  registry?: ProviderRegistry;
  signal?: AbortSignal;
  onProgress?: (progress: ArchiveProgress) => void;
}

export interface ExtractArchiveResult {
  extractedFiles: number;
  extractedDirs: number;
  bytesWritten: number;
  warnings: ArchiveWarning[];
}

interface ExtractItem {
  relPath: string;
  srcPath: FsPath;
  kind: "file" | "dir";
  size: number;
  mode?: number;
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
  signal?: AbortSignal
): Promise<void> {
  if (dirPath === rootPath || !dstProvider.mkdir) return;
  // Walk ancestors from root down so we know exactly which directories we created
  const toCreate: FsPath[] = [];
  let cur = dirPath;
  while (cur !== rootPath) {
    try {
      const st = await dstProvider.stat(cur, { signal });
      if (st.kind === "dir") break;
    } catch {
      toCreate.push(cur);
    }
    const parent = parentFsPath(cur);
    if (parent === cur) break;
    cur = parent;
  }
  toCreate.reverse();
  for (const d of toCreate) {
    checkAborted(signal, d);
    await dstProvider.mkdir(d, { recursive: true, signal });
    createdDirs.push(d);
  }
}

/**
 * Extract selected entries (or the full archive) from an archive provider into
 * a writable folder provider, cleaning up all partial output on cancellation.
 */
export async function extractArchiveEntries(
  opts: ExtractArchiveOptions
): Promise<ExtractArchiveResult> {
  const registry = opts.registry ?? fsRegistry;
  const signal = opts.signal;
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

  const totalEntries = items.length;
  const totalBytes = items.reduce((s, item) => s + item.size, 0);

  const createdFiles: FsPath[] = [];
  const createdDirs: FsPath[] = [];
  let extractedFiles = 0;
  let extractedDirs = 0;
  let bytesWritten = 0;

  const cleanupPartial = async () => {
    if (!dstProvider.remove || !dstProvider.capabilities.has("remove")) return;
    for (let i = createdFiles.length - 1; i >= 0; i--) {
      await dstProvider.remove(createdFiles[i], { recursive: false }).catch(() => {});
    }
    for (let i = createdDirs.length - 1; i >= 0; i--) {
      await dstProvider.remove(createdDirs[i], { recursive: true }).catch(() => {});
    }
  };

  try {
    for (let i = 0; i < items.length; i++) {
      checkAborted(signal, canonicalDest);
      const item = items[i];
      const dstPath = joinFsPath(canonicalDest, item.relPath);
      // Belt-and-suspenders confinement check: dstPath must remain inside canonicalDest
      if (dstPath !== canonicalDest && !dstPath.startsWith(canonicalDest + "/")) {
        throw new ArchiveError(
          "PATH_TRAVERSAL",
          `Refusing to extract "${item.relPath}" outside destination root.`,
          { path: dstPath }
        );
      }

      if (item.kind === "dir") {
        await ensureDirTracked(dstProvider, dstPath, canonicalDest, createdDirs, signal);
        extractedDirs++;
      } else {
        const parent = parentFsPath(dstPath);
        await ensureDirTracked(dstProvider, parent, canonicalDest, createdDirs, signal);
        const stream = await srcProvider.read(item.srcPath, { signal });
        createdFiles.push(dstPath);
        await dstProvider.write(dstPath, stream, { signal, mode: item.mode });
        extractedFiles++;
        bytesWritten += item.size;
      }

      opts.onProgress?.({
        doneEntries: i + 1,
        totalEntries,
        doneBytes: bytesWritten,
        totalBytes,
        currentPath: item.relPath,
      });
    }

    return { extractedFiles, extractedDirs, bytesWritten, warnings };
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
 */
export async function compressToZip(opts: CompressToZipOptions): Promise<CompressToZipResult> {
  const registry = opts.registry ?? fsRegistry;
  const signal = opts.signal;
  checkAborted(signal, opts.destinationZipPath);

  const { provider: dstProvider, path: canonicalDst } = registry.resolve(opts.destinationZipPath);
  if (!dstProvider.write || !dstProvider.capabilities.has("write")) {
    throw new FsError("EPERM", `Destination provider "${dstProvider.label}" does not support writing.`, {
      path: canonicalDst,
    });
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

  await dstProvider.write(canonicalDst, zipBytes, { signal });
  return {
    destinationZipPath: canonicalDst,
    entryCount: writeEntries.length,
    uncompressedBytes,
    zipBytes: zipBytes.byteLength,
  };
}
