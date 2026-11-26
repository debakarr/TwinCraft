/**
 * Symlink confinement, resolution, and cycle detection helpers for folder scanning.
 * Pure, worker-safe, provider-agnostic.
 */
import { FsError, isFsError } from "@/lib/fs/errors";
import { parseFsPath } from "@/lib/fs/registry";
import type { FileSystemProvider, FsPath, FsStat } from "@/lib/fs/types";
import type { FolderCriteria } from "./criteria";

/** Maximum symlink / followed-directory traversal depth to prevent cycles. */
export const MAX_SYMLINK_DEPTH = 40;

/**
 * Returns true if `targetPath` resolves within (or equal to) `rootPath` on the
 * same provider.
 */
export function isTargetWithinRoot(rootPath: FsPath, targetPath: FsPath): boolean {
  const root = parseFsPath(rootPath);
  const target = parseFsPath(targetPath);
  if (root.providerId !== target.providerId) return false;
  if (root.inner === "") return true;
  return target.inner === root.inner || target.inner.startsWith(`${root.inner}/`);
}

export type SymlinkResolution =
  | { action: "keep-link"; linkTarget?: FsPath; reason?: string }
  | { action: "follow"; targetStat: FsStat; resolvedTargetPath?: FsPath }
  | { action: "error"; code: string; message: string };

/**
 * Resolve a symlink entry according to `mode` (`"never" | "within-root" | "always"`).
 *
 * - `"never"`: never reads or follows target; returns `keep-link`.
 * - `"within-root"`: follows only if target stays under `rootPath`; outside-root
 *   targets are kept as links without following. Broken links yield `ENOENT`,
 *   cycles yield `ELOOP`.
 * - `"always"`: attempts to follow via `provider.stat(..., { followSymlinks: true })`;
 *   cycles yield `ELOOP`, broken links yield `ENOENT`, sandbox escapes yield `EACCES`.
 */
export async function resolveSymlinkForWalk(
  provider: FileSystemProvider,
  rootPath: FsPath,
  entryPath: FsPath,
  linkTarget: FsPath | undefined,
  mode: FolderCriteria["followSymlinks"],
  visitedTargets: ReadonlySet<string>,
  depth: number,
  signal?: AbortSignal
): Promise<SymlinkResolution> {
  if (mode === "never") {
    return { action: "keep-link", linkTarget };
  }

  if (depth >= MAX_SYMLINK_DEPTH) {
    return {
      action: "error",
      code: "ELOOP",
      message: `Symbolic link cycle or depth limit (${MAX_SYMLINK_DEPTH}) exceeded.`,
    };
  }

  if (mode === "within-root") {
    if (!linkTarget || !isTargetWithinRoot(rootPath, linkTarget)) {
      // Distinguish broken inside-root symlink from escaping symlink by probing stat.
      if (!linkTarget) {
        try {
          await provider.stat(entryPath, { followSymlinks: true, signal });
        } catch (err) {
          if (isFsError(err)) {
            if (err.code === "ECANCELED") throw err;
            if (err.code === "ENOENT") {
              return { action: "error", code: "ENOENT", message: err.message };
            }
            if (err.code === "ELOOP") {
              return { action: "error", code: "ELOOP", message: err.message };
            }
            if (err.code === "EACCES") {
              // Target escapes provider root: keep as unfollowed link in within-root mode.
              return {
                action: "keep-link",
                linkTarget: undefined,
                reason: "symlink target outside root (not followed)",
              };
            }
          }
        }
      }
      return {
        action: "keep-link",
        linkTarget,
        reason: "symlink target outside root (not followed)",
      };
    }
  }

  if (linkTarget && visitedTargets.has(linkTarget)) {
    return {
      action: "error",
      code: "ELOOP",
      message: `Symbolic link cycle detected targeting "${linkTarget}".`,
    };
  }

  try {
    const targetStat = await provider.stat(entryPath, { followSymlinks: true, signal });
    const targetKey = linkTarget ?? targetStat.path;
    if (targetStat.kind === "dir" && visitedTargets.has(targetKey)) {
      return {
        action: "error",
        code: "ELOOP",
        message: `Symbolic link directory cycle detected targeting "${targetKey}".`,
      };
    }
    return {
      action: "follow",
      targetStat,
      resolvedTargetPath: linkTarget,
    };
  } catch (err) {
    if (err instanceof FsError) {
      if (err.code === "ECANCELED") throw err;
      return { action: "error", code: err.code, message: err.message };
    }
    if (isFsError(err)) {
      if (err.code === "ECANCELED") throw err;
      return { action: "error", code: err.code, message: err.message };
    }
    return {
      action: "error",
      code: "EIO",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
