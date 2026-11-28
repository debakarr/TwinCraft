/**
 * In-place immutable tree patching for `FolderCompareResult` (issue #20).
 *
 * Updates only the affected entry and its ancestor chain (O(depth)) after a
 * folder operation completes — never re-scanning the entire folder tree.
 *
 * Worker-safe: zero React, DOM, or Node-only imports.
 */
import { fsRegistry, joinFsPath, parseFsPath } from "@/lib/fs/registry";
import { FsError } from "@/lib/fs/errors";
import type { FileSystemProvider, FsPath, FsStat, ProviderRegistry } from "@/lib/fs/types";
import type { FolderCompareOptions, FolderCompareResult, FolderEntry, FolderStats } from "@/types";
import { resolveFolderCriteria } from "./criteria";
import {
  aggregateFolderChildren,
  buildEntrySideInfo,
  combineVerdict,
  compareContentFromProviders,
  evaluateQuickTest,
  folderStatusFrom,
  recordLeafStat,
  shouldRunContentTest,
} from "./engine";

function extractRelPathUnderRoot(
  targetPath: FsPath,
  rootPath: FsPath,
  caseSensitive: boolean
): string | null {
  try {
    const t = parseFsPath(targetPath);
    const r = parseFsPath(rootPath);
    if (t.providerId !== r.providerId) return null;
    if (!r.inner) return t.inner;
    const tCmp = caseSensitive ? t.inner : t.inner.toLowerCase();
    const rCmp = caseSensitive ? r.inner : r.inner.toLowerCase();
    if (tCmp === rCmp) return "";
    if (tCmp.startsWith(rCmp + "/")) {
      return t.inner.slice(r.inner.length + 1);
    }
    return null;
  } catch {
    return null;
  }
}

async function safeStat(
  provider: FileSystemProvider,
  path: FsPath,
  signal?: AbortSignal
): Promise<FsStat | null> {
  try {
    return await provider.stat(path, { followSymlinks: false, signal });
  } catch (err) {
    if (err instanceof FsError && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      return null;
    }
    throw err;
  }
}

function statToSideInfo(st: FsStat) {
  return buildEntrySideInfo({
    size: st.size,
    mtimeMs: st.mtimeMs,
    kind: st.kind,
    mode: st.mode,
    uid: st.uid,
    gid: st.gid,
    attrs: st.attrs,
    linkTarget: st.linkTarget,
  });
}

function recomputeStats(entries: readonly FolderEntry[]): FolderStats {
  const stats: FolderStats = {
    equal: 0,
    different: 0,
    left_only: 0,
    right_only: 0,
    folders_compared: 0,
  };
  const walk = (list: readonly FolderEntry[]) => {
    for (const e of list) {
      if (e.is_directory) {
        stats.folders_compared += 1;
        walk(e.children);
      } else {
        recordLeafStat(stats, e.status);
      }
    }
  };
  walk(entries);
  return stats;
}

function sameSegment(a: string, b: string, caseSensitive: boolean): boolean {
  return caseSensitive ? a === b : a.toLowerCase() === b.toLowerCase();
}

function sortSiblings(entries: FolderEntry[]): FolderEntry[] {
  return [...entries].sort((a, b) =>
    a.is_directory !== b.is_directory ? (a.is_directory ? -1 : 1) : a.name.localeCompare(b.name)
  );
}

function makeFolderNode(
  name: string,
  relPath: string,
  children: FolderEntry[],
  onLeft: boolean,
  onRight: boolean
): FolderEntry {
  const agg = aggregateFolderChildren(children);
  return {
    name,
    relative_path: relPath,
    is_directory: true,
    status: folderStatusFrom(agg, onLeft, onRight, children.length > 0),
    left_size: null,
    right_size: null,
    left_modified: null,
    right_modified: null,
    rollup: agg.rollup,
    children,
  };
}

function entryExistsOnSide(entry: FolderEntry, side: "left" | "right"): boolean {
  if (entry.is_directory) {
    if (side === "left") return entry.status !== "folder_right_only";
    return entry.status !== "folder_left_only";
  }
  if (side === "left") return entry.status !== "right_only";
  return entry.status !== "left_only";
}

/**
 * Pure immutable tree patch: insert, replace, or remove the entry at `relPath`
 * and recompute ancestor directory rollups and root stats in O(depth).
 */
export function patchFolderTree(
  result: FolderCompareResult,
  relPath: string,
  nextEntry: FolderEntry | null,
  opts?: {
    caseSensitive?: boolean;
    /** Optional side presence override when updating/creating a directory node. */
    dirPresence?: { onLeft: boolean; onRight: boolean };
  }
): FolderCompareResult {
  const caseSensitive = opts?.caseSensitive ?? false;
  const parts = relPath.split("/").filter(Boolean);
  if (parts.length === 0) return result;

  const patchLevel = (
    siblings: readonly FolderEntry[],
    depth: number,
    prefix: string
  ): FolderEntry[] => {
    const seg = parts[depth];
    const isLeaf = depth === parts.length - 1;
    const idx = siblings.findIndex((e) => sameSegment(e.name, seg, caseSensitive));

    if (isLeaf) {
      const nextSiblings = [...siblings];
      if (nextEntry === null) {
        if (idx >= 0) nextSiblings.splice(idx, 1);
        return nextSiblings;
      }
      if (idx >= 0) {
        const existing = nextSiblings[idx];
        // When updating a directory in place without replacing its children, preserve existing children
        // unless the caller supplied a fresh children array.
        const merged: FolderEntry =
          nextEntry.is_directory && existing.is_directory && nextEntry.children.length === 0 && existing.children.length > 0
            ? makeFolderNode(
                nextEntry.name,
                nextEntry.relative_path,
                existing.children,
                opts?.dirPresence?.onLeft ?? entryExistsOnSide(nextEntry, "left"),
                opts?.dirPresence?.onRight ?? entryExistsOnSide(nextEntry, "right")
              )
            : nextEntry;
        nextSiblings[idx] = merged;
      } else {
        nextSiblings.push(nextEntry);
      }
      return sortSiblings(nextSiblings);
    }

    // Intermediate directory
    const dirRel = prefix ? `${prefix}/${seg}` : seg;
    if (idx < 0) {
      if (nextEntry === null) return [...siblings];
      const newChildren = patchLevel([], depth + 1, dirRel);
      const onLeft = newChildren.some((c) => entryExistsOnSide(c, "left"));
      const onRight = newChildren.some((c) => entryExistsOnSide(c, "right"));
      const createdDir = makeFolderNode(seg, dirRel, newChildren, onLeft, onRight);
      return sortSiblings([...siblings, createdDir]);
    }

    const existingDir = siblings[idx];
    const updatedChildren = patchLevel(existingDir.children, depth + 1, existingDir.relative_path);
    const nextSiblings = [...siblings];
    const onLeft =
      updatedChildren.some((c) => entryExistsOnSide(c, "left")) ||
      entryExistsOnSide(existingDir, "left");
    const onRight =
      updatedChildren.some((c) => entryExistsOnSide(c, "right")) ||
      entryExistsOnSide(existingDir, "right");
    nextSiblings[idx] = makeFolderNode(
      existingDir.name,
      existingDir.relative_path,
      updatedChildren,
      onLeft,
      onRight
    );
    return nextSiblings;
  };

  const nextEntries = patchLevel(result.entries, 0, "");
  return {
    entries: nextEntries,
    stats: recomputeStats(nextEntries),
  };
}

/**
 * Find an existing `FolderEntry` by relative path inside `entries`.
 */
export function findFolderEntry(
  entries: readonly FolderEntry[],
  relPath: string,
  caseSensitive = false
): FolderEntry | null {
  const parts = relPath.split("/").filter(Boolean);
  let cur: readonly FolderEntry[] = entries;
  let found: FolderEntry | null = null;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    const match = cur.find((e) => sameSegment(e.name, seg, caseSensitive));
    if (!match) return null;
    found = match;
    cur = match.children;
  }
  return found;
}

/**
 * Re-stat ONLY the affected `relPath` on both sides (and optionally walk a newly
 * created/moved subtree) to patch `result` in place without rescanning the full tree.
 */
export async function refreshRelativePathInResult(
  result: FolderCompareResult,
  relPath: string,
  ctx: {
    leftRoot: FsPath;
    rightRoot: FsPath;
    options: FolderCompareOptions;
    registry?: ProviderRegistry;
    signal?: AbortSignal;
  }
): Promise<FolderCompareResult> {
  const registry = ctx.registry ?? fsRegistry;
  const criteria = resolveFolderCriteria(ctx.options);
  const caseSensitive = criteria.quick.caseSensitiveNames;
  const leftResolved = registry.resolve(ctx.leftRoot);
  const rightResolved = registry.resolve(ctx.rightRoot);

  const buildEntryForRel = async (rel: string): Promise<FolderEntry | null> => {
    const leftTarget = joinFsPath(leftResolved.path, rel);
    const rightTarget = joinFsPath(rightResolved.path, rel);
    const [leftStat, rightStat] = await Promise.all([
      safeStat(leftResolved.provider, leftTarget, ctx.signal),
      safeStat(rightResolved.provider, rightTarget, ctx.signal),
    ]);

    if (!leftStat && !rightStat) return null;

    const name = rel.split("/").pop() ?? rel;
    const isDir = leftStat?.kind === "dir" || rightStat?.kind === "dir";

    if (isDir) {
      const existing = findFolderEntry(result.entries, rel, caseSensitive);
      // Inspect direct children of the directory so newly copied/moved folders populate immediately.
      const childNames = new Map<string, string>();
      const addChildren = async (provider: FileSystemProvider, dirPath: FsPath) => {
        try {
          const items = await provider.list(dirPath, { signal: ctx.signal });
          for (const item of items) {
            if (item.name === ".twincraft-trash" || item.name.startsWith(".twincraft-tmp-")) continue;
            const key = caseSensitive ? item.name : item.name.toLowerCase();
            if (!childNames.has(key)) childNames.set(key, item.name);
          }
        } catch {
          // Missing on this side.
        }
      };
      if (leftStat?.kind === "dir") await addChildren(leftResolved.provider, leftTarget);
      if (rightStat?.kind === "dir") await addChildren(rightResolved.provider, rightTarget);

      // If existing already has the same children and we are only touching directory presence,
      // rebuild only children that exist on either side.
      const children: FolderEntry[] = [];
      for (const childName of childNames.values()) {
        const childRel = `${rel}/${childName}`;
        const prevChild = existing?.children.find((c) => sameSegment(c.name, childName, caseSensitive));
        if (prevChild && leftStat?.kind === "dir" && rightStat?.kind === "dir") {
          // Re-evaluate child only if its presence could have changed or it wasn't present before.
          const rebuilt = await buildEntryForRel(childRel);
          if (rebuilt) children.push(rebuilt);
        } else {
          const rebuilt = await buildEntryForRel(childRel);
          if (rebuilt) children.push(rebuilt);
        }
      }
      return makeFolderNode(name, rel, sortSiblings(children), Boolean(leftStat), Boolean(rightStat));
    }

    const leftInfo = leftStat ? statToSideInfo(leftStat) : undefined;
    const rightInfo = rightStat ? statToSideInfo(rightStat) : undefined;

    if (leftInfo && !rightInfo) {
      return {
        name,
        relative_path: rel,
        is_directory: false,
        status: "left_only",
        left_size: leftStat!.size,
        right_size: null,
        left_modified: leftStat!.mtimeMs ?? null,
        right_modified: null,
        left: leftInfo,
        detail: {
          method: "none",
          quick: { result: "different", reasons: ["present on left side only"] },
        },
        children: [],
      };
    }

    if (!leftInfo && rightInfo) {
      return {
        name,
        relative_path: rel,
        is_directory: false,
        status: "right_only",
        left_size: null,
        right_size: rightStat!.size,
        left_modified: null,
        right_modified: rightStat!.mtimeMs ?? null,
        right: rightInfo,
        detail: {
          method: "none",
          quick: { result: "different", reasons: ["present on right side only"] },
        },
        children: [],
      };
    }

    const quick = evaluateQuickTest(leftInfo!, rightInfo!, criteria);
    let contentOutcome;
    if (shouldRunContentTest(quick, criteria)) {
      contentOutcome = await compareContentFromProviders({
        leftProvider: leftResolved.provider,
        rightProvider: rightResolved.provider,
        leftFsPath: leftTarget,
        rightFsPath: rightTarget,
        leftRelPath: rel,
        rightRelPath: rel,
        leftInfo: leftInfo!,
        rightInfo: rightInfo!,
        criteria,
        rulesOverride: ctx.options.rules,
        signal: ctx.signal,
      });
    }
    const verdict = combineVerdict(quick, contentOutcome, criteria);

    return {
      name,
      relative_path: rel,
      is_directory: false,
      status: verdict.status,
      left_size: leftStat!.size,
      right_size: rightStat!.size,
      left_modified: leftStat!.mtimeMs ?? null,
      right_modified: rightStat!.mtimeMs ?? null,
      left: {
        ...leftInfo!,
        ...(contentOutcome?.leftCrc32 !== undefined ? { crc32: contentOutcome.leftCrc32 } : {}),
      },
      right: {
        ...rightInfo!,
        ...(contentOutcome?.rightCrc32 !== undefined ? { crc32: contentOutcome.rightCrc32 } : {}),
      },
      detail: verdict.detail,
      children: [],
    };
  };

  const updated = await buildEntryForRel(relPath);
  return patchFolderTree(result, relPath, updated, { caseSensitive });
}

/**
 * Extract all comparison-relative paths touched by a list of provider `FsPath`s
 * under `leftRoot` or `rightRoot`, deduplicated and sorted shallowest-first.
 */
export function collectAffectedRelativePaths(
  paths: readonly FsPath[],
  leftRoot: FsPath,
  rightRoot: FsPath,
  caseSensitive: boolean
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    const rel =
      extractRelPathUnderRoot(p, leftRoot, caseSensitive) ??
      extractRelPathUnderRoot(p, rightRoot, caseSensitive);
    if (!rel || rel === ".twincraft-trash" || rel.startsWith(".twincraft-trash/")) continue;
    const key = caseSensitive ? rel : rel.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(rel);
  }
  out.sort((a, b) => a.split("/").length - b.split("/").length);
  return out;
}
