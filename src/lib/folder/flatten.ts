/**
 * Pure, worker-safe folder display modes: `files-and-folders`, `files-only`, and `flatten` (issue #21).
 *
 * - `files-and-folders`: standard hierarchical tree.
 * - `files-only`: flat list of files (hides directory rows and empty folders) with the Path column shown.
 * - `flatten`: ignores directory structure and keys files across both sides by basename:
 *   - Unique basename on both sides -> paired (retaining real `left_path` and `right_path`).
 *   - Unique basename on one side -> one-sided orphan with real path.
 *   - Multiple files sharing a basename -> grouped and marked `ambiguous: true` (never guessed!).
 *     Users can resolve collisions via manual alignment or the explicit "Pair by path suffix" action.
 *
 * Operations ALWAYS target the real `left_path` / `right_path`, never a synthesized flat path.
 */
import type { FolderEntry } from "@/types";
import {
  DEFAULT_FOLDER_CRITERIA,
  type EntrySideInfo,
  type FolderCriteria,
} from "./criteria";
import { combineVerdict, evaluateQuickTest } from "./engine";
import { createAlignmentOverrideId, type AlignmentOverride } from "./alignment";

export type FolderDisplayMode = "files-and-folders" | "files-only" | "flatten";

export function isValidFolderDisplayMode(v: unknown): v is FolderDisplayMode {
  return v === "files-and-folders" || v === "files-only" || v === "flatten";
}

export function sanitizeFolderDisplayMode(v: unknown): FolderDisplayMode {
  return isValidFolderDisplayMode(v) ? v : "files-and-folders";
}

/** Collect all leaf file entries in tree order without mutating the source tree. */
export function buildFilesOnlyEntries(entries: readonly FolderEntry[]): FolderEntry[] {
  const out: FolderEntry[] = [];
  const walk = (nodes: readonly FolderEntry[]) => {
    for (let i = 0; i < nodes.length; i++) {
      const e = nodes[i];
      if (e.is_directory) {
        walk(e.children);
      } else {
        out.push(e);
      }
    }
  };
  walk(entries);
  return out;
}

interface SideFileRecord {
  basename: string;
  realPath: string;
  side: "left" | "right";
  size: number | null;
  modified: number | null;
  info?: EntrySideInfo;
  sourceEntry: FolderEntry;
}

function basenameOf(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx >= 0 ? relPath.slice(idx + 1) : relPath;
}

function buildSideInfoFallback(rec: SideFileRecord): EntrySideInfo {
  if (rec.info) return rec.info;
  return {
    size: rec.size ?? 0,
    mtimeMs: rec.modified ?? 0,
    kind: "file",
  };
}

function compareFlattenedPair(
  left: SideFileRecord,
  right: SideFileRecord,
  criteria: FolderCriteria
): FolderEntry {
  // If both sides came from the exact same already-compared entry, preserve its full verdict/detail!
  if (left.sourceEntry === right.sourceEntry) {
    return {
      ...left.sourceEntry,
      left_path: left.realPath,
      right_path: right.realPath,
      children: [],
    };
  }

  const leftInfo = buildSideInfoFallback(left);
  const rightInfo = buildSideInfoFallback(right);
  const quick = evaluateQuickTest(leftInfo, rightInfo, criteria);

  // If both sides carry CRC-32 digests, use them as a truthful content signal.
  const content =
    leftInfo.crc32 !== undefined && rightInfo.crc32 !== undefined
      ? {
          result: (leftInfo.crc32 === rightInfo.crc32 ? "equal" : "different") as "equal" | "different",
          method: "crc32" as const,
          reason:
            leftInfo.crc32 === rightInfo.crc32
              ? "CRC-32 matches across flattened paths"
              : "CRC-32 differs across flattened paths",
        }
      : undefined;

  const verdict = combineVerdict(quick, content, criteria);
  const syntheticKey =
    left.realPath === right.realPath
      ? left.realPath
      : `flat::${left.realPath}\u0000${right.realPath}`;

  return {
    name: left.basename,
    relative_path: syntheticKey,
    left_path: left.realPath,
    right_path: right.realPath,
    is_directory: false,
    status: verdict.status,
    left_size: left.size,
    right_size: right.size,
    left_modified: left.modified,
    right_modified: right.modified,
    ...(left.info ? { left: left.info } : {}),
    ...(right.info ? { right: right.info } : {}),
    detail: {
      ...verdict.detail,
      verdictSummary:
        verdict.detail.verdictSummary ??
        `Flattened pair (${left.realPath} ↔ ${right.realPath})`,
    },
    children: [],
    is_ignored: Boolean(left.sourceEntry.is_ignored && right.sourceEntry.is_ignored),
  };
}

function makeUnpairedFlattenedEntry(
  rec: SideFileRecord,
  ambiguous: boolean,
  collisionGroup?: string
): FolderEntry {
  const isLeft = rec.side === "left";
  return {
    name: rec.basename,
    relative_path: ambiguous
      ? `flat-ambig::${rec.side}::${rec.realPath}`
      : rec.realPath,
    ...(isLeft ? { left_path: rec.realPath } : { right_path: rec.realPath }),
    is_directory: false,
    status: isLeft ? "left_only" : "right_only",
    left_size: isLeft ? rec.size : null,
    right_size: isLeft ? null : rec.size,
    left_modified: isLeft ? rec.modified : null,
    right_modified: isLeft ? null : rec.modified,
    ...(isLeft && rec.info ? { left: rec.info } : {}),
    ...(!isLeft && rec.info ? { right: rec.info } : {}),
    detail: {
      method: "none",
      quick: {
        result: "different",
        reasons: [
          ambiguous
            ? `ambiguous basename "${rec.basename}" — multiple candidates; align manually or pair by path suffix`
            : `present on ${rec.side} side only`,
        ],
      },
    },
    children: [],
    is_ignored: rec.sourceEntry.is_ignored,
    ...(ambiguous ? { ambiguous: true, collision_group: collisionGroup } : {}),
  };
}

export interface FlattenResult {
  entries: FolderEntry[];
  /** Number of distinct basename collision groups requiring manual/suffix alignment. */
  collisionGroupCount: number;
  /** Total candidate rows inside collision groups. */
  ambiguousRowCount: number;
}

/**
 * Build flattened file entries keyed by basename without mutating the source tree.
 *
 * - Explicit manual alignment pairs (`entry.alignment?.explicit`) stay paired even in flatten mode!
 * - Remaining files are grouped by basename (case-sensitive according to `caseSensitive`).
 * - Unique basename on both sides -> paired.
 * - Multiple candidates sharing a basename -> ALL candidates marked `ambiguous: true` (never guessed).
 */
export function buildFlattenedEntries(
  entries: readonly FolderEntry[],
  opts: { caseSensitive?: boolean; criteria?: FolderCriteria } = {}
): FlattenResult {
  const caseSensitive = opts.caseSensitive ?? false;
  const criteria = opts.criteria ?? DEFAULT_FOLDER_CRITERIA;
  const norm = (s: string) => (caseSensitive ? s : s.toLowerCase());

  const leftByBase = new Map<string, SideFileRecord[]>();
  const rightByBase = new Map<string, SideFileRecord[]>();
  const displayBase = new Map<string, string>();
  const out: FolderEntry[] = [];

  const pushSide = (map: Map<string, SideFileRecord[]>, rec: SideFileRecord) => {
    const k = norm(rec.basename);
    if (!displayBase.has(k)) displayBase.set(k, rec.basename);
    const list = map.get(k);
    if (list) list.push(rec);
    else map.set(k, [rec]);
  };

  const allFiles = buildFilesOnlyEntries(entries);
  for (let i = 0; i < allFiles.length; i++) {
    const e = allFiles[i];

    // Preserve explicit manual alignment overrides as already-resolved pairs.
    if (e.alignment) {
      out.push({
        ...e,
        left_path: e.left_path ?? e.relative_path,
        right_path: e.right_path ?? e.relative_path,
        children: [],
      });
      continue;
    }

    const hasLeft = e.status !== "right_only" && e.status !== "folder_right_only";
    const hasRight = e.status !== "left_only" && e.status !== "folder_left_only";

    if (hasLeft) {
      const lp = e.left_path ?? e.relative_path;
      pushSide(leftByBase, {
        basename: basenameOf(lp),
        realPath: lp,
        side: "left",
        size: e.left?.size ?? e.left_size,
        modified: e.left?.mtimeMs ?? e.left_modified,
        info: e.left,
        sourceEntry: e,
      });
    }
    if (hasRight) {
      const rp = e.right_path ?? e.relative_path;
      pushSide(rightByBase, {
        basename: basenameOf(rp),
        realPath: rp,
        side: "right",
        size: e.right?.size ?? e.right_size,
        modified: e.right?.mtimeMs ?? e.right_modified,
        info: e.right,
        sourceEntry: e,
      });
    }
  }

  let collisionGroupCount = 0;
  let ambiguousRowCount = 0;

  const allKeys = new Set<string>([...leftByBase.keys(), ...rightByBase.keys()]);
  for (const key of allKeys) {
    const lefts = leftByBase.get(key) ?? [];
    const rights = rightByBase.get(key) ?? [];

    if (lefts.length === 1 && rights.length === 1) {
      // Unique on both sides -> pair!
      out.push(compareFlattenedPair(lefts[0], rights[0], criteria));
    } else if (lefts.length === 1 && rights.length === 0) {
      out.push(makeUnpairedFlattenedEntry(lefts[0], false));
    } else if (lefts.length === 0 && rights.length === 1) {
      out.push(makeUnpairedFlattenedEntry(rights[0], false));
    } else {
      // Collision: multiple files share this basename -> group and mark ambiguous; NEVER guess!
      const groupName = displayBase.get(key) ?? key;
      collisionGroupCount++;
      for (const l of lefts) {
        out.push(makeUnpairedFlattenedEntry(l, true, groupName));
        ambiguousRowCount++;
      }
      for (const r of rights) {
        out.push(makeUnpairedFlattenedEntry(r, true, groupName));
        ambiguousRowCount++;
      }
    }
  }

  return { entries: out, collisionGroupCount, ambiguousRowCount };
}

/**
 * Count how many trailing path segments two relative paths share (including basename).
 */
function commonPathSuffixLength(a: string, b: string, caseSensitive: boolean): number {
  const segA = (caseSensitive ? a : a.toLowerCase()).split("/");
  const segB = (caseSensitive ? b : b.toLowerCase()).split("/");
  let common = 0;
  let ia = segA.length - 1;
  let ib = segB.length - 1;
  while (ia >= 0 && ib >= 0 && segA[ia] === segB[ib]) {
    common++;
    ia--;
    ib--;
  }
  return common;
}

/**
 * Explicit "Pair by path suffix" action for ambiguous collision groups in flatten mode.
 *
 * Within each ambiguous collision group, matches a left candidate to a right candidate ONLY
 * when they share a strictly unique longest common path suffix (> 1 segment, i.e., at least
 * parent directory + basename match) with no tie on either side. Ties remain ambiguous.
 *
 * Returns explicit `AlignmentOverride` entries so users can review or unalign them.
 */
export function pairByPathSuffix(
  flattenedEntries: readonly FolderEntry[],
  opts: { caseSensitive?: boolean } = {}
): AlignmentOverride[] {
  const caseSensitive = opts.caseSensitive ?? false;
  const groups = new Map<string, { lefts: string[]; rights: string[] }>();

  for (const e of flattenedEntries) {
    if (!e.ambiguous || !e.collision_group) continue;
    let g = groups.get(e.collision_group);
    if (!g) {
      g = { lefts: [], rights: [] };
      groups.set(e.collision_group, g);
    }
    if (e.left_path) g.lefts.push(e.left_path);
    if (e.right_path) g.rights.push(e.right_path);
  }

  const overrides: AlignmentOverride[] = [];

  for (const [, { lefts, rights }] of groups) {
    if (lefts.length === 0 || rights.length === 0) continue;

    // Score every (left, right) pair by common trailing path segments.
    const bestRightForLeft = new Map<string, { right: string; score: number } | "tie">();
    const bestLeftForRight = new Map<string, { left: string; score: number } | "tie">();

    for (const lp of lefts) {
      let bestScore = 1; // Require > 1 segment (parent folder + basename) to disambiguate
      let bestRight: string | null = null;
      let tied = false;
      for (const rp of rights) {
        const sc = commonPathSuffixLength(lp, rp, caseSensitive);
        if (sc > bestScore) {
          bestScore = sc;
          bestRight = rp;
          tied = false;
        } else if (sc === bestScore && sc > 1) {
          tied = true;
        }
      }
      if (tied) bestRightForLeft.set(lp, "tie");
      else if (bestRight) bestRightForLeft.set(lp, { right: bestRight, score: bestScore });
    }

    for (const rp of rights) {
      let bestScore = 1;
      let bestLeft: string | null = null;
      let tied = false;
      for (const lp of lefts) {
        const sc = commonPathSuffixLength(lp, rp, caseSensitive);
        if (sc > bestScore) {
          bestScore = sc;
          bestLeft = lp;
          tied = false;
        } else if (sc === bestScore && sc > 1) {
          tied = true;
        }
      }
      if (tied) bestLeftForRight.set(rp, "tie");
      else if (bestLeft) bestLeftForRight.set(rp, { left: bestLeft, score: bestScore });
    }

    // Emit pair ONLY when left's unique best is right AND right's unique best is left (mutual strict optimum).
    for (const [lp, match] of bestRightForLeft) {
      if (match === "tie") continue;
      const rev = bestLeftForRight.get(match.right);
      if (rev && rev !== "tie" && rev.left === lp) {
        overrides.push({
          id: createAlignmentOverrideId(),
          leftMask: "",
          rightMask: "",
          leftPath: lp,
          rightPath: match.right,
          enabled: true,
        });
      }
    }
  }

  return overrides;
}
