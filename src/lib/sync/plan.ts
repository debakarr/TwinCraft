/**
 * Pure, deterministic folder synchronization planner (issue #22).
 *
 * Computes per-item default actions from the 5 sync presets, applies explicit
 * per-path user overrides, validates allowed actions per item kind/status,
 * and computes a stable `inputHash` over the comparison tree.
 *
 * Worker-safe: zero React, DOM, or side-effecting imports.
 */
import { toStatusKind, type EntryStatusKind } from "@/lib/folder/status";
import type { EntryStatus, FolderCompareResult, FolderEntry } from "@/types";
import type {
  BuildSyncPlanOptions,
  SyncAction,
  SyncItem,
  SyncPlan,
  SyncPreset,
  SyncPresetMeta,
} from "./types";

export const ALL_SYNC_PRESETS: readonly SyncPresetMeta[] = [
  {
    id: "update-right",
    label: "Update Right",
    shortLabel: "Update →",
    description: "Copy newer and left-only files from Left to Right; never delete; conflicts flagged.",
    canDelete: false,
  },
  {
    id: "update-left",
    label: "Update Left",
    shortLabel: "← Update",
    description: "Copy newer and right-only files from Right to Left; never delete; conflicts flagged.",
    canDelete: false,
  },
  {
    id: "update-both",
    label: "Update Both",
    shortLabel: "↔ Update",
    description: "Copy orphans to missing side and let newer files win; same-time diffs flagged as conflicts.",
    canDelete: false,
  },
  {
    id: "mirror-right",
    label: "Mirror Right",
    shortLabel: "Mirror →",
    description: "Make Right identical to Left: copy/overwrite all diffs L→R and delete Right-only orphans.",
    canDelete: true,
  },
  {
    id: "mirror-left",
    label: "Mirror Left",
    shortLabel: "← Mirror",
    description: "Make Left identical to Right: copy/overwrite all diffs R→L and delete Left-only orphans.",
    canDelete: true,
  },
];

export const ALL_SYNC_ACTIONS: readonly SyncAction[] = [
  "leave",
  "copy-lr",
  "copy-rl",
  "delete-left",
  "delete-right",
  "mkdir-left",
  "mkdir-right",
];

export function emptyActionCounts(): Record<SyncAction, number> {
  return {
    leave: 0,
    "copy-lr": 0,
    "copy-rl": 0,
    "delete-left": 0,
    "delete-right": 0,
    "mkdir-left": 0,
    "mkdir-right": 0,
  };
}

export function isCopyAction(action: SyncAction): boolean {
  return action === "copy-lr" || action === "copy-rl";
}

export function isDeleteAction(action: SyncAction): boolean {
  return action === "delete-left" || action === "delete-right";
}

export function isMkdirAction(action: SyncAction): boolean {
  return action === "mkdir-left" || action === "mkdir-right";
}

function fnv1aUpdate(hash: number, str: string): number {
  let h = hash >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/**
 * Deterministic 64-bit hex digest over the comparison tree structure, statuses,
 * sizes, timestamps, alignment paths, and CRCs so execution can reject stale plans.
 */
export function computeSyncInputHash(result: FolderCompareResult): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;

  const visit = (entries: readonly FolderEntry[]) => {
    const sorted = [...entries].sort((a, b) =>
      a.relative_path < b.relative_path ? -1 : a.relative_path > b.relative_path ? 1 : 0
    );
    for (const e of sorted) {
      const line = [
        e.relative_path,
        e.is_directory ? "D" : "F",
        e.status,
        e.left_size ?? "",
        e.right_size ?? "",
        e.left_modified ?? "",
        e.right_modified ?? "",
        e.left?.kind ?? "",
        e.right?.kind ?? "",
        e.left?.crc32 ?? "",
        e.right?.crc32 ?? "",
        e.left_path ?? "",
        e.right_path ?? "",
        e.children.length,
      ].join("|");
      h1 = fnv1aUpdate(h1, line + "\n");
      h2 = fnv1aUpdate(h2, line.split("").reverse().join("") + ";");
      if (e.children.length > 0) {
        visit(e.children);
      }
    }
  };

  visit(result.entries);
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export function resolveItemKind(entry: FolderEntry): "file" | "dir" | "symlink" {
  if (entry.is_directory) return "dir";
  if (
    entry.status === "link" ||
    entry.status === "folder_link" ||
    entry.left?.kind === "symlink" ||
    entry.right?.kind === "symlink"
  ) {
    return "symlink";
  }
  return "file";
}

function presentOnLeft(status: EntryStatusKind): boolean {
  return status !== "right-only" && status !== "folder-right-only";
}

function presentOnRight(status: EntryStatusKind): boolean {
  return status !== "left-only" && status !== "folder-left-only";
}

/**
 * Return all actions valid for a given item kind and status.
 * Ensures overrides can never propose copying from a missing side or mkdir on a file.
 */
export function getValidSyncActions(item: {
  kind: "file" | "dir" | "symlink";
  status: EntryStatusKind;
}): SyncAction[] {
  const actions: SyncAction[] = ["leave"];
  const onLeft = presentOnLeft(item.status);
  const onRight = presentOnRight(item.status);

  if (item.kind === "dir") {
    if (item.status === "folder-left-only") {
      actions.push("mkdir-right", "delete-left");
    } else if (item.status === "folder-right-only") {
      actions.push("mkdir-left", "delete-right");
    } else {
      if (onLeft) actions.push("delete-left");
      if (onRight) actions.push("delete-right");
    }
    return actions;
  }

  if (onLeft) actions.push("copy-lr");
  if (onRight) actions.push("copy-rl");
  if (onLeft) actions.push("delete-left");
  if (onRight) actions.push("delete-right");
  return actions;
}

function sameAsBase(
  side: { size: number | null; modified: number | null; crc32?: number },
  base: { size: number; mtimeMs: number; crc32?: number }
): boolean {
  if (side.size !== null && side.size !== base.size) return false;
  if (side.crc32 !== undefined && base.crc32 !== undefined) {
    return side.crc32 === base.crc32;
  }
  if (side.modified !== null) {
    return Math.abs(side.modified - base.mtimeMs) <= 2000;
  }
  return false;
}

function hasClockSkewBothNewerReason(entry: FolderEntry): boolean {
  const reasons = entry.detail?.quick?.reasons;
  if (!reasons || reasons.length === 0) return false;
  return reasons.some((r) => /both.*newer|clock\s*skew/i.test(r));
}

function decideDefaultForFile(
  entry: FolderEntry,
  statusKind: EntryStatusKind,
  preset: SyncPreset,
  opts?: BuildSyncPlanOptions
): { defaultAction: SyncAction; conflict: boolean; reason: string } {
  if (statusKind === "equal") {
    return { defaultAction: "leave", conflict: false, reason: "Files are equal" };
  }

  if (statusKind === "error") {
    return {
      defaultAction: "leave",
      conflict: true,
      reason: entry.detail?.error?.message ?? "Comparison error",
    };
  }

  if (statusKind === "unknown") {
    return {
      defaultAction: "leave",
      conflict: true,
      reason: entry.detail?.verdictSummary ?? "Comparison status unknown",
    };
  }

  if (statusKind === "link") {
    return {
      defaultAction: "leave",
      conflict: true,
      reason: "Symbolic link (default leave; review before syncing)",
    };
  }

  if (statusKind === "left-only") {
    switch (preset) {
      case "update-left":
        return { defaultAction: "leave", conflict: false, reason: "Left-only file preserved by Update Left" };
      case "update-right":
      case "update-both":
      case "mirror-right":
        return { defaultAction: "copy-lr", conflict: false, reason: "Left-only file copied to Right" };
      case "mirror-left":
        return { defaultAction: "delete-left", conflict: false, reason: "Left-only orphan deleted to mirror Right" };
    }
  }

  if (statusKind === "right-only") {
    switch (preset) {
      case "update-right":
        return { defaultAction: "leave", conflict: false, reason: "Right-only file preserved by Update Right" };
      case "update-left":
      case "update-both":
      case "mirror-left":
        return { defaultAction: "copy-rl", conflict: false, reason: "Right-only file copied to Left" };
      case "mirror-right":
        return { defaultAction: "delete-right", conflict: false, reason: "Right-only orphan deleted to mirror Left" };
    }
  }

  // Three-way base snapshot disambiguation when available (clock-skew safe)
  const baseEntry = opts?.baseEntries?.get(entry.relative_path);
  if (baseEntry && preset === "update-both") {
    const leftUnchanged = sameAsBase(
      { size: entry.left_size, modified: entry.left_modified, crc32: entry.left?.crc32 },
      baseEntry
    );
    const rightUnchanged = sameAsBase(
      { size: entry.right_size, modified: entry.right_modified, crc32: entry.right?.crc32 },
      baseEntry
    );
    if (!leftUnchanged && !rightUnchanged) {
      return {
        defaultAction: "leave",
        conflict: true,
        reason: "Both sides changed relative to base snapshot",
      };
    }
    if (!leftUnchanged && rightUnchanged) {
      return {
        defaultAction: "copy-lr",
        conflict: false,
        reason: "Left changed since base snapshot",
      };
    }
    if (leftUnchanged && !rightUnchanged) {
      return {
        defaultAction: "copy-rl",
        conflict: false,
        reason: "Right changed since base snapshot",
      };
    }
  }

  if (statusKind === "left-newer") {
    switch (preset) {
      case "update-left":
        return {
          defaultAction: "leave",
          conflict: true,
          reason: "Left file is newer than Right (conflict under Update Left)",
        };
      case "update-right":
        return { defaultAction: "copy-lr", conflict: false, reason: "Left file is newer" };
      case "update-both":
        if (hasClockSkewBothNewerReason(entry)) {
          return { defaultAction: "leave", conflict: true, reason: "Clock skew: both sides appear newer" };
        }
        return { defaultAction: "copy-lr", conflict: false, reason: "Left file is newer" };
      case "mirror-left":
        return { defaultAction: "copy-rl", conflict: false, reason: "Mirror replaces Left with Right" };
      case "mirror-right":
        return { defaultAction: "copy-lr", conflict: false, reason: "Mirror replaces Right with Left" };
    }
  }

  if (statusKind === "right-newer") {
    switch (preset) {
      case "update-left":
        return { defaultAction: "copy-rl", conflict: false, reason: "Right file is newer" };
      case "update-right":
        return {
          defaultAction: "leave",
          conflict: true,
          reason: "Right file is newer than Left (conflict under Update Right)",
        };
      case "update-both":
        if (hasClockSkewBothNewerReason(entry)) {
          return { defaultAction: "leave", conflict: true, reason: "Clock skew: both sides appear newer" };
        }
        return { defaultAction: "copy-rl", conflict: false, reason: "Right file is newer" };
      case "mirror-left":
        return { defaultAction: "copy-rl", conflict: false, reason: "Mirror replaces Left with Right" };
      case "mirror-right":
        return { defaultAction: "copy-lr", conflict: false, reason: "Mirror replaces Right with Left" };
    }
  }

  // statusKind === "different" (same mtime or no timestamp winner)
  switch (preset) {
    case "update-left":
    case "update-right":
    case "update-both":
      return {
        defaultAction: "leave",
        conflict: true,
        reason: "Files differ without a newer timestamp winner",
      };
    case "mirror-left":
      return { defaultAction: "copy-rl", conflict: false, reason: "Mirror replaces Left with Right" };
    case "mirror-right":
      return { defaultAction: "copy-lr", conflict: false, reason: "Mirror replaces Right with Left" };
  }
}

function decideDefaultForDir(
  entry: FolderEntry,
  statusKind: EntryStatusKind,
  preset: SyncPreset,
  syncEmptyDirs: boolean
): { defaultAction: SyncAction; conflict: boolean; reason: string } {
  const isEmpty = entry.children.length === 0;

  if (statusKind === "folder-equal") {
    return { defaultAction: "leave", conflict: false, reason: "Folders match" };
  }
  if (statusKind === "folder-different") {
    return { defaultAction: "leave", conflict: false, reason: "Folder exists on both sides" };
  }
  if (statusKind === "folder-error") {
    return {
      defaultAction: "leave",
      conflict: true,
      reason: entry.detail?.error?.message ?? "Folder error",
    };
  }
  if (statusKind === "folder-link") {
    return {
      defaultAction: "leave",
      conflict: true,
      reason: "Folder symlink (default leave; review before syncing)",
    };
  }

  if (statusKind === "folder-left-only") {
    if (preset === "mirror-left") {
      return syncEmptyDirs
        ? {
            defaultAction: "delete-left",
            conflict: false,
            reason: isEmpty ? "Empty Left-only folder deleted to mirror Right" : "Left-only folder deleted to mirror Right",
          }
        : {
            defaultAction: "leave",
            conflict: false,
            reason: "Directory delete skipped (empty dirs setting off)",
          };
    }
    if (preset === "update-left") {
      return { defaultAction: "leave", conflict: false, reason: "Left-only folder preserved by Update Left" };
    }
    // update-right, update-both, mirror-right
    if (isEmpty) {
      return syncEmptyDirs
        ? { defaultAction: "mkdir-right", conflict: false, reason: "Create empty folder on Right" }
        : { defaultAction: "leave", conflict: false, reason: "Empty directory skipped (setting off)" };
    }
    return {
      defaultAction: "leave",
      conflict: false,
      reason: "Created implicitly when copying child files",
    };
  }

  // folder-right-only
  if (preset === "mirror-right") {
    return syncEmptyDirs
      ? {
          defaultAction: "delete-right",
          conflict: false,
          reason: isEmpty ? "Empty Right-only folder deleted to mirror Left" : "Right-only folder deleted to mirror Left",
        }
      : {
          defaultAction: "leave",
          conflict: false,
          reason: "Directory delete skipped (empty dirs setting off)",
        };
  }
  if (preset === "update-right") {
    return { defaultAction: "leave", conflict: false, reason: "Right-only folder preserved by Update Right" };
  }
  // update-left, update-both, mirror-left
  if (isEmpty) {
    return syncEmptyDirs
      ? { defaultAction: "mkdir-left", conflict: false, reason: "Create empty folder on Left" }
      : { defaultAction: "leave", conflict: false, reason: "Empty directory skipped (setting off)" };
  }
  return {
    defaultAction: "leave",
    conflict: false,
    reason: "Created implicitly when copying child files",
  };
}

function bytesForAction(entry: FolderEntry, action: SyncAction, kind: SyncItem["kind"]): number | undefined {
  if (kind === "dir") return undefined;
  if (action === "copy-lr") return entry.left_size ?? 0;
  if (action === "copy-rl") return entry.right_size ?? 0;
  return undefined;
}

function hasPrefix(path: string, parentDir: string): boolean {
  return path.startsWith(parentDir + "/");
}

/**
 * Pure, deterministic sync plan builder.
 * Same `(result, preset, overrides, opts)` always produces an identical `SyncPlan`.
 */
export function buildSyncPlan(
  result: FolderCompareResult,
  preset: SyncPreset,
  overrides: ReadonlyMap<string, SyncAction> = new Map(),
  opts?: BuildSyncPlanOptions
): SyncPlan {
  const syncEmptyDirs = opts?.syncEmptyDirs ?? true;
  const items: SyncItem[] = [];

  const walk = (entries: readonly FolderEntry[], depth: number) => {
    for (const entry of entries) {
      const kind = resolveItemKind(entry);
      const status = toStatusKind(entry.status);
      const rawStatus: EntryStatus = entry.status;
      const validActions = getValidSyncActions({ kind, status });

      const baseDecision =
        kind === "dir"
          ? decideDefaultForDir(entry, status, preset, syncEmptyDirs)
          : decideDefaultForFile(entry, status, preset, opts);

      const override = overrides.get(entry.relative_path);
      const validOverride = override && validActions.includes(override) ? override : undefined;
      const effectiveAction = validOverride ?? baseDecision.defaultAction;
      const overridden = validOverride !== undefined && validOverride !== baseDecision.defaultAction;
      const conflict = baseDecision.conflict && effectiveAction === "leave";

      items.push({
        path: entry.relative_path,
        ...(entry.left_path && entry.left_path !== entry.relative_path ? { leftPath: entry.left_path } : {}),
        ...(entry.right_path && entry.right_path !== entry.relative_path ? { rightPath: entry.right_path } : {}),
        kind,
        status,
        rawStatus,
        defaultAction: baseDecision.defaultAction,
        action: effectiveAction,
        overridden,
        reason: overridden ? `Overridden to ${effectiveAction} (preset: ${baseDecision.defaultAction})` : baseDecision.reason,
        conflict,
        bytes: bytesForAction(entry, effectiveAction, kind),
        leftSize: entry.left_size,
        rightSize: entry.right_size,
        leftModified: entry.left_modified,
        rightModified: entry.right_modified,
        ...(kind === "dir" ? { isEmptyDir: entry.children.length === 0 } : {}),
        depth,
      });

      if (entry.children.length > 0) {
        walk(entry.children, depth + 1);
      }
    }
  };

  walk(result.entries, 0);

  // Safety guard: never delete a parent directory if any descendant on that side
  // was overridden to be kept (e.g. `leave` or `copy-rl` on left / `copy-lr` on right).
  for (let i = 0; i < items.length; i++) {
    const dir = items[i];
    if (dir.kind !== "dir" || dir.isEmptyDir || dir.overridden) continue;
    if (dir.action === "delete-left") {
      const hasKeptLeftDescendant = items.some(
        (child) =>
          child !== dir &&
          hasPrefix(child.path, dir.path) &&
          child.action !== "delete-left" &&
          presentOnLeft(child.status)
      );
      if (hasKeptLeftDescendant) {
        dir.defaultAction = "leave";
        dir.action = "leave";
        dir.reason = "Kept because descendant items are preserved";
      }
    } else if (dir.action === "delete-right") {
      const hasKeptRightDescendant = items.some(
        (child) =>
          child !== dir &&
          hasPrefix(child.path, dir.path) &&
          child.action !== "delete-right" &&
          presentOnRight(child.status)
      );
      if (hasKeptRightDescendant) {
        dir.defaultAction = "leave";
        dir.action = "leave";
        dir.reason = "Kept because descendant items are preserved";
      }
    }
  }

  const counts = emptyActionCounts();
  let conflicts = 0;
  let bytesToCopy = 0;

  for (const item of items) {
    counts[item.action] += 1;
    if (item.conflict) conflicts += 1;
    if (isCopyAction(item.action)) {
      bytesToCopy += item.bytes ?? 0;
    }
  }

  return {
    preset,
    items,
    counts,
    conflicts,
    bytesToCopy,
    inputHash: computeSyncInputHash(result),
    syncEmptyDirs,
  };
}

/**
 * UI helper: write overrides for every item matching `targetStatus` where `action` is valid.
 * Never mutates the existing map; returns a new `Map<string, SyncAction>`.
 */
export function applyOverrideForStatus(
  plan: SyncPlan,
  targetStatus: EntryStatusKind,
  action: SyncAction,
  existingOverrides: ReadonlyMap<string, SyncAction>
): Map<string, SyncAction> {
  const next = new Map(existingOverrides);
  for (const item of plan.items) {
    if (item.status !== targetStatus) continue;
    if (!getValidSyncActions(item).includes(action)) continue;
    if (action === item.defaultAction) {
      next.delete(item.path);
    } else {
      next.set(item.path, action);
    }
  }
  return next;
}
