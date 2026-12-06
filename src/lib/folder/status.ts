/**
 * Pure, worker-safe status taxonomy, registry, rollup helpers, and tooltip formatting (issue #19).
 * Single source of truth consumed by StatusIcon, Legend, FolderVirtualTree, and filters.
 * Zero DOM, React, Zustand, or Electron dependencies.
 */
import type { EntryStatus, FolderEntry, FolderRollupCounts } from "@/types";
import { formatCrc32 } from "./crc32";

export type EntryStatusKind =
  | "equal"
  | "different"
  | "left-newer"
  | "right-newer"
  | "left-only"
  | "right-only"
  | "unknown"
  | "error"
  | "link"
  | "folder-equal"
  | "folder-different"
  | "folder-left-only"
  | "folder-right-only"
  | "folder-error"
  | "folder-link";

export interface EntryStatusInfo {
  kind: EntryStatusKind;
  /** Compatibility snake_case status key stored on `FolderEntry.status`. */
  status: EntryStatus;
  /** Why: size, mtime, crc32, binary, rules, metadata, version. */
  reason?: string;
  /** Structured error code and message when `kind === "error"`. */
  error?: { code: string; message: string };
  /** True when a content test overrode a quick-test difference. */
  overridden?: boolean;
}

export type StatusIconId =
  | "equal"
  | "different"
  | "left_newer"
  | "right_newer"
  | "left_only"
  | "right_only"
  | "unknown"
  | "error"
  | "link"
  | "folder_equal"
  | "folder_different"
  | "folder_left_only"
  | "folder_right_only"
  | "folder_error"
  | "folder_link";

export type ContentMethodBadge = "CRC" | "BIN" | "RULES" | "STRUCT" | "VER";

export interface StatusRegistryEntry {
  status: EntryStatus;
  kind: EntryStatusKind;
  label: string;
  shortLabel: string;
  /** Non-color ASCII/Unicode shape marker for screen readers and text exports. */
  glyph: string;
  meaning: string;
  isFolder: boolean;
  iconId: StatusIconId;
  /** Theme-token text color class (never hard-coded hex). */
  colorClass: string;
  /** Subtle theme-token row background tint preserving selection & focus visibility. */
  rowTintClass: string;
  /** Order in the legend and status sort. */
  sortOrder: number;
}

export const STATUS_REGISTRY: readonly StatusRegistryEntry[] = [
  {
    status: "equal",
    kind: "equal",
    label: "Equal",
    shortLabel: "Equal",
    glyph: "=",
    meaning: "Files match according to the active comparison criteria.",
    isFolder: false,
    iconId: "equal",
    colorClass: "text-tc-equal",
    rowTintClass: "",
    sortOrder: 0,
  },
  {
    status: "different",
    kind: "different",
    label: "Different",
    shortLabel: "Diff",
    glyph: "≠",
    meaning: "Files differ in content, size, or compared metadata.",
    isFolder: false,
    iconId: "different",
    colorClass: "text-tc-diff",
    rowTintClass: "bg-tc-diff/[0.045]",
    sortOrder: 1,
  },
  {
    status: "left_newer",
    kind: "left-newer",
    label: "Left Newer",
    shortLabel: "L Newer",
    glyph: "←+",
    meaning: "Left file has a newer modification timestamp than right.",
    isFolder: false,
    iconId: "left_newer",
    colorClass: "text-tc-newer",
    rowTintClass: "bg-tc-newer/[0.05]",
    sortOrder: 2,
  },
  {
    status: "right_newer",
    kind: "right-newer",
    label: "Right Newer",
    shortLabel: "R Newer",
    glyph: "+→",
    meaning: "Right file has a newer modification timestamp than left.",
    isFolder: false,
    iconId: "right_newer",
    colorClass: "text-tc-newer",
    rowTintClass: "bg-tc-newer/[0.05]",
    sortOrder: 3,
  },
  {
    status: "left_only",
    kind: "left-only",
    label: "Left Only",
    shortLabel: "L Only",
    glyph: "←",
    meaning: "File exists only on the left side (not present on right).",
    isFolder: false,
    iconId: "left_only",
    colorClass: "text-tc-left",
    rowTintClass: "bg-tc-left/[0.045]",
    sortOrder: 4,
  },
  {
    status: "right_only",
    kind: "right-only",
    label: "Right Only",
    shortLabel: "R Only",
    glyph: "→",
    meaning: "File exists only on the right side (not present on left).",
    isFolder: false,
    iconId: "right_only",
    colorClass: "text-tc-right",
    rowTintClass: "bg-tc-right/[0.045]",
    sortOrder: 5,
  },
  {
    status: "unknown",
    kind: "unknown",
    label: "Unknown",
    shortLabel: "Unknown",
    glyph: "?",
    meaning: "Provider could not supply comparison data or content test was skipped; distinct from equal.",
    isFolder: false,
    iconId: "unknown",
    colorClass: "text-tc-unknown",
    rowTintClass: "bg-tc-unknown/[0.05]",
    sortOrder: 6,
  },
  {
    status: "error",
    kind: "error",
    label: "Error",
    shortLabel: "Error",
    glyph: "!",
    meaning: "Permission denied, I/O error, or broken link; never rolled up as equal.",
    isFolder: false,
    iconId: "error",
    colorClass: "text-tc-error",
    rowTintClass: "bg-tc-error/[0.07]",
    sortOrder: 7,
  },
  {
    status: "link",
    kind: "link",
    label: "Symbolic Link",
    shortLabel: "Link",
    glyph: "⛓",
    meaning: "Symbolic link compared as a link target rather than dereferenced.",
    isFolder: false,
    iconId: "link",
    colorClass: "text-tc-link",
    rowTintClass: "bg-tc-link/[0.045]",
    sortOrder: 8,
  },
  {
    status: "folder_equal",
    kind: "folder-equal",
    label: "Folder Equal",
    shortLabel: "F Equal",
    glyph: "[=]",
    meaning: "Folder exists on both sides and all descendants are equal.",
    isFolder: true,
    iconId: "folder_equal",
    colorClass: "text-tc-equal",
    rowTintClass: "",
    sortOrder: 9,
  },
  {
    status: "folder_different",
    kind: "folder-different",
    label: "Folder Different",
    shortLabel: "F Diff",
    glyph: "[≠]",
    meaning: "Folder contains different, newer, one-sided, or unknown descendants.",
    isFolder: true,
    iconId: "folder_different",
    colorClass: "text-tc-diff",
    rowTintClass: "bg-tc-diff/[0.035]",
    sortOrder: 10,
  },
  {
    status: "folder_left_only",
    kind: "folder-left-only",
    label: "Folder Left Only",
    shortLabel: "F L Only",
    glyph: "[←]",
    meaning: "Folder exists only on the left side (not present on right).",
    isFolder: true,
    iconId: "folder_left_only",
    colorClass: "text-tc-left",
    rowTintClass: "bg-tc-left/[0.035]",
    sortOrder: 11,
  },
  {
    status: "folder_right_only",
    kind: "folder-right-only",
    label: "Folder Right Only",
    shortLabel: "F R Only",
    glyph: "[→]",
    meaning: "Folder exists only on the right side (not present on left).",
    isFolder: true,
    iconId: "folder_right_only",
    colorClass: "text-tc-right",
    rowTintClass: "bg-tc-right/[0.035]",
    sortOrder: 12,
  },
  {
    status: "folder_error",
    kind: "folder-error",
    label: "Folder Error",
    shortLabel: "F Error",
    glyph: "[!]",
    meaning: "Folder or one of its descendants encountered an error; never rolled up as equal.",
    isFolder: true,
    iconId: "folder_error",
    colorClass: "text-tc-error",
    rowTintClass: "bg-tc-error/[0.06]",
    sortOrder: 13,
  },
  {
    status: "folder_link",
    kind: "folder-link",
    label: "Folder Link",
    shortLabel: "F Link",
    glyph: "[⛓]",
    meaning: "Symbolic link pointing to a folder.",
    isFolder: true,
    iconId: "folder_link",
    colorClass: "text-tc-link",
    rowTintClass: "bg-tc-link/[0.04]",
    sortOrder: 14,
  },
];

export const STATUS_REGISTRY_MAP: Readonly<Record<EntryStatus, StatusRegistryEntry>> =
  Object.fromEntries(STATUS_REGISTRY.map((entry) => [entry.status, entry])) as Record<
    EntryStatus,
    StatusRegistryEntry
  >;

const KIND_TO_STATUS_MAP: Readonly<Record<EntryStatusKind, EntryStatus>> = Object.fromEntries(
  STATUS_REGISTRY.map((entry) => [entry.kind, entry.status])
) as Record<EntryStatusKind, EntryStatus>;

export function getStatusDefinition(status: EntryStatus): StatusRegistryEntry {
  return STATUS_REGISTRY_MAP[status] ?? STATUS_REGISTRY_MAP.unknown;
}

export function toStatusKind(status: EntryStatus): EntryStatusKind {
  return getStatusDefinition(status).kind;
}

export function fromStatusKind(kind: EntryStatusKind): EntryStatus {
  return KIND_TO_STATUS_MAP[kind] ?? "unknown";
}

export function isValidEntryStatus(value: unknown): value is EntryStatus {
  return typeof value === "string" && value in STATUS_REGISTRY_MAP;
}

/** Build structured `EntryStatusInfo` from a `FolderEntry`. */
export function getEntryStatusInfo(entry: FolderEntry): EntryStatusInfo {
  const def = getStatusDefinition(entry.status);
  const detail = entry.detail;
  const reason =
    detail?.content?.reason ??
    detail?.verdictSummary ??
    (detail?.quick.reasons.length ? detail.quick.reasons.join("; ") : undefined) ??
    (detail?.method && detail.method !== "none" ? detail.method : undefined);

  return {
    kind: def.kind,
    status: entry.status,
    ...(reason ? { reason } : {}),
    ...(detail?.error ? { error: detail.error } : {}),
    ...(detail?.overridden ? { overridden: true } : {}),
  };
}

/**
 * Returns the compact content-method badge (`CRC`, `BIN`, `RULES`, `STRUCT`, `VER`) ONLY when
 * an actual content comparison test ran on this entry.
 */
export function getContentMethodBadge(entry: FolderEntry): ContentMethodBadge | null {
  const method = entry.detail?.content?.method;
  switch (method) {
    case "crc32":
      return "CRC";
    case "binary":
      return "BIN";
    case "rules":
      return "RULES";
    case "structure":
      return "STRUCT";
    case "version":
      return "VER";
    default:
      return null;
  }
}

/** Compute or return cached descendant rollup counts for a folder entry. */
export function computeFolderRollup(entry: FolderEntry): FolderRollupCounts {
  if (entry.rollup) return entry.rollup;
  const counts: FolderRollupCounts = {
    totalFiles: 0,
    equal: 0,
    different: 0,
    leftOnly: 0,
    rightOnly: 0,
    errors: 0,
    unknown: 0,
    links: 0,
  };
  const walk = (children: FolderEntry[]) => {
    for (const c of children) {
      if (c.is_directory) {
        if (c.rollup) {
          counts.totalFiles += c.rollup.totalFiles;
          counts.equal += c.rollup.equal;
          counts.different += c.rollup.different;
          counts.leftOnly += c.rollup.leftOnly;
          counts.rightOnly += c.rollup.rightOnly;
          counts.errors += c.rollup.errors;
          counts.unknown += c.rollup.unknown;
          counts.links += c.rollup.links;
        } else {
          walk(c.children);
        }
      } else {
        counts.totalFiles++;
        switch (c.status) {
          case "equal":
            counts.equal++;
            break;
          case "different":
          case "left_newer":
          case "right_newer":
            counts.different++;
            break;
          case "left_only":
            counts.leftOnly++;
            break;
          case "right_only":
            counts.rightOnly++;
            break;
          case "error":
            counts.errors++;
            break;
          case "unknown":
            counts.unknown++;
            break;
          case "link":
            counts.links++;
            break;
        }
      }
    }
  };
  walk(entry.children);
  return counts;
}

/** Format a rich, truthful human-readable tooltip explaining status, method, reason, or folder rollup. */
export function formatStatusTooltip(entry: FolderEntry): string {
  const def = getStatusDefinition(entry.status);
  const alignSuffix = entry.alignment
    ? ` • ${entry.alignment.explicit ? "Manually aligned" : "Aligned by rule"}: ${entry.alignment.ruleLabel}`
    : "";
  const ambigSuffix = entry.ambiguous
    ? ` • Ambiguous basename "${entry.collision_group ?? entry.name}" — align manually or pair by path suffix`
    : "";
  const suffix = `${alignSuffix}${ambigSuffix}`;

  // One-sided items (files or folders)
  if (entry.status === "left_only" || entry.status === "folder_left_only") {
    return `${def.label} — not present on right${suffix}`;
  }
  if (entry.status === "right_only" || entry.status === "folder_right_only") {
    return `${def.label} — not present on left${suffix}`;
  }

  // Symlink entries
  if (entry.status === "link" || entry.status === "folder_link") {
    const leftTarget = entry.left?.linkTarget;
    const rightTarget = entry.right?.linkTarget;
    if (leftTarget && rightTarget && leftTarget !== rightTarget) {
      return `${def.label} — target differs (L: ${leftTarget}, R: ${rightTarget})`;
    }
    const target = leftTarget ?? rightTarget;
    return target ? `${def.label} — target: ${target}` : def.label;
  }

  // Directory rollups
  if (entry.is_directory) {
    if (entry.children.length === 0) {
      return `${def.label} — empty folder`;
    }
    const r = computeFolderRollup(entry);
    const parts: string[] = [];
    if (r.errors > 0) parts.push(`${r.errors} error${r.errors === 1 ? "" : "s"}`);
    if (r.different > 0) parts.push(`${r.different} different`);
    if (r.unknown > 0) parts.push(`${r.unknown} unknown`);
    if (r.leftOnly > 0) parts.push(`${r.leftOnly} left-only`);
    if (r.rightOnly > 0) parts.push(`${r.rightOnly} right-only`);
    if (r.links > 0) parts.push(`${r.links} link${r.links === 1 ? "" : "s"}`);
    if (r.equal > 0) parts.push(`${r.equal} equal`);
    if (parts.length === 0) return def.label;
    return `${def.label} — ${parts.join(", ")}`;
  }

  // Error entries
  const detail = entry.detail;
  if (entry.status === "error" || detail?.error) {
    const err = detail?.error;
    if (err) return `${def.label} — ${err.code}: ${err.message}`;
    return `${def.label} — I/O or permission error`;
  }

  if (!detail) {
    return `${def.label}${suffix}`;
  }

  // Content test ran
  if (detail.content) {
    const content = detail.content;
    const methodLabel =
      content.method === "crc32"
        ? "CRC-32"
        : content.method === "binary"
          ? "binary"
          : content.method === "rules"
            ? "rules"
            : content.method === "structure"
              ? "structure"
            : content.method === "version"
              ? "version"
              : content.method;

    if (entry.status === "equal") {
      if (detail.overridden) {
        const quickNote = detail.verdictSummary ?? detail.quick.reasons.join("; ");
        return `${def.label} — ${methodLabel} content matches (overrode quick test: ${quickNote || "metadata differs"})${suffix}`;
      }
      if (content.method === "crc32" && entry.left?.crc32 !== undefined) {
        return `${def.label} — CRC-32 matches (${formatCrc32(entry.left.crc32)})${suffix}`;
      }
      return `${def.label} — ${methodLabel} content matches${suffix}`;
    }

    if (entry.status === "unknown") {
      return `${def.label} — ${content.reason ?? `${methodLabel} test indeterminate`}${suffix}`;
    }

    const sameSizeNote =
      entry.left_size !== null && entry.right_size !== null && entry.left_size === entry.right_size
        ? " (sizes equal)"
        : "";
    if (detail.verdictSummary) {
      return `${def.label} — ${detail.verdictSummary}${suffix}`;
    }
    if (content.reason) {
      return `${def.label} — ${content.reason}${sameSizeNote}${suffix}`;
    }
    return `${def.label} — ${methodLabel} content differs${sameSizeNote}${suffix}`;
  }

  // Quick test only (no content test ran)
  if (entry.status === "equal") {
    return `${def.label} — quick test only (content not compared)${suffix}`;
  }

  if (detail.quick.reasons.length > 0) {
    return `${def.label} — ${detail.quick.reasons.join("; ")}${suffix}`;
  }

  return `${def.label} — ${detail.method}${suffix}`;
}

/** Count entries by exact `EntryStatus` across the entire tree (files and folders). */
export function countEntryStatuses(entries: readonly FolderEntry[]): Record<EntryStatus, number> {
  const counts = Object.fromEntries(
    STATUS_REGISTRY.map((s) => [s.status, 0])
  ) as Record<EntryStatus, number>;

  const stack: FolderEntry[] = [...entries];
  while (stack.length > 0) {
    const e = stack.pop()!;
    if (e.status in counts) {
      counts[e.status]++;
    } else {
      counts.unknown++;
    }
    for (let i = e.children.length - 1; i >= 0; i--) {
      stack.push(e.children[i]);
    }
  }
  return counts;
}

export interface ChangeSummary {
  different: number;
  leftOnly: number;
  rightOnly: number;
  errors: number;
  unknown: number;
  links: number;
  equal: number;
  totalFiles: number;
}

/** Summarize leaf file changes for the compact change-summary header. */
export function summarizeFolderChanges(entries: readonly FolderEntry[]): ChangeSummary {
  const out: ChangeSummary = {
    different: 0,
    leftOnly: 0,
    rightOnly: 0,
    errors: 0,
    unknown: 0,
    links: 0,
    equal: 0,
    totalFiles: 0,
  };
  const stack: FolderEntry[] = [...entries];
  while (stack.length > 0) {
    const e = stack.pop()!;
    if (e.is_directory) {
      for (let i = e.children.length - 1; i >= 0; i--) stack.push(e.children[i]);
      continue;
    }
    out.totalFiles++;
    switch (e.status) {
      case "equal":
        out.equal++;
        break;
      case "different":
      case "left_newer":
      case "right_newer":
        out.different++;
        break;
      case "left_only":
        out.leftOnly++;
        break;
      case "right_only":
        out.rightOnly++;
        break;
      case "error":
        out.errors++;
        break;
      case "unknown":
        out.unknown++;
        break;
      case "link":
        out.links++;
        break;
    }
  }
  return out;
}
