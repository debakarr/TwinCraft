/**
 * Pure, worker-safe folder column model, provider capability filtering,
 * persistence sanitization, and auto-fit sizing (issue #19).
 *
 * Invariants:
 * - Never fabricate CRC, version, attributes, mode, owner, or group values; render "—" when unavailable.
 * - `name` column is always visible and sticky.
 * - Unsupported columns are hidden automatically, not shown blank.
 * - Zero DOM, React, Zustand, or Electron dependencies.
 */
import type { FsCapability } from "@/lib/fs/types";
import { formatBytes, formatTimestamp } from "@/lib/format";
import type { FolderEntry } from "@/types";
import { formatUnixMode } from "./attributes";
import { formatCrc32 } from "./crc32";
import type { EntrySideInfo, VersionInfo } from "./criteria";
import { getStatusDefinition } from "./status";

export type ColumnId =
  | "name"
  | "extension"
  | "status"
  | "size"
  | "crc32"
  | "modified"
  | "attributes"
  | "mode"
  | "owner"
  | "group"
  | "version"
  | "path";

export type ColumnRequirement = "mode" | "uid" | "gid" | "attrs" | "crc32" | "version";

export interface ColumnDefinition {
  id: ColumnId;
  label: string;
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
  align: "left" | "right" | "center";
  sortable: boolean;
  /** Render with monospace + tabular-nums for numeric/fixed-width alignment. */
  numeric?: boolean;
  /** Whether the column is visible in the default layout. */
  defaultVisible: boolean;
  /** Hidden automatically when the provider/scan cannot supply these fields. */
  requires?: readonly ColumnRequirement[];
  accessor(entry: FolderEntry, side: "left" | "right"): string | number | null;
  format(value: string | number | null, entry: FolderEntry, side: "left" | "right"): string;
}

export interface ColumnState {
  id: ColumnId;
  visible: boolean;
  width: number;
  order: number;
}

export interface ResolvedColumn {
  def: ColumnDefinition;
  state: ColumnState;
}

export const MISSING_VALUE_PLACEHOLDER = "—";

/** Extract file extension without leading dot; returns null for directories or dotfiles without ext. */
export function extractExtension(name: string, isDirectory: boolean): string | null {
  if (isDirectory) return null;
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return null;
  return name.slice(dot + 1);
}

/** Format Windows FILE_ATTRIBUTE_* bitmask (R=0x1, H=0x2, S=0x4, A=0x20). */
export function formatWindowsAttrs(attrs: number | undefined): string {
  if (attrs === undefined) return MISSING_VALUE_PLACEHOLDER;
  const flags: string[] = [];
  if (attrs & 0x01) flags.push("R");
  if (attrs & 0x02) flags.push("H");
  if (attrs & 0x04) flags.push("S");
  if (attrs & 0x20) flags.push("A");
  return flags.length > 0 ? flags.join("") : "—";
}

/** Summarize extracted version metadata without fabricating values. */
export function formatVersionSummary(version: VersionInfo | null | undefined): string | null {
  if (!version) return null;
  if (version.fileVersion) return version.fileVersion;
  if (version.productVersion) return version.productVersion;
  for (const val of Object.values(version)) {
    if (typeof val === "string" && val.length > 0) return val;
  }
  return null;
}

function getSideInfo(entry: FolderEntry, side: "left" | "right"): EntrySideInfo | undefined {
  return side === "left" ? entry.left : entry.right;
}

export function isEntryPresentOnSide(entry: FolderEntry, side: "left" | "right"): boolean {
  if (side === "left") {
    return entry.status !== "right_only" && entry.status !== "folder_right_only";
  }
  return entry.status !== "left_only" && entry.status !== "folder_left_only";
}

export const COLUMN_DEFINITIONS: readonly ColumnDefinition[] = [
  {
    id: "name",
    label: "Name",
    defaultWidth: 220,
    minWidth: 120,
    maxWidth: 640,
    align: "left",
    sortable: true,
    defaultVisible: true,
    accessor: (entry, side) => {
      const sidePath = side === "left" ? entry.left_path : entry.right_path;
      if (sidePath) {
        const slash = sidePath.lastIndexOf("/");
        return slash >= 0 ? sidePath.slice(slash + 1) : sidePath;
      }
      return entry.name;
    },
    format: (v) => (v === null ? "" : String(v)),
  },
  {
    id: "extension",
    label: "Ext",
    defaultWidth: 68,
    minWidth: 48,
    maxWidth: 160,
    align: "left",
    sortable: true,
    defaultVisible: false,
    accessor: (entry) => extractExtension(entry.name, entry.is_directory),
    format: (v) => (v === null ? MISSING_VALUE_PLACEHOLDER : String(v)),
  },
  {
    id: "status",
    label: "Status",
    defaultWidth: 112,
    minWidth: 72,
    maxWidth: 220,
    align: "center",
    sortable: true,
    defaultVisible: false,
    accessor: (entry) => getStatusDefinition(entry.status).sortOrder,
    format: (_v, entry) => getStatusDefinition(entry.status).label,
  },
  {
    id: "size",
    label: "Size",
    defaultWidth: 84,
    minWidth: 64,
    maxWidth: 180,
    align: "right",
    sortable: true,
    numeric: true,
    defaultVisible: true,
    accessor: (entry, side) => {
      if (!isEntryPresentOnSide(entry, side)) return null;
      if (entry.is_directory) return null;
      const sideInfo = getSideInfo(entry, side);
      const raw = sideInfo?.size ?? (side === "left" ? entry.left_size : entry.right_size);
      return raw ?? null;
    },
    format: (v, entry, side) => {
      if (!isEntryPresentOnSide(entry, side)) return "";
      if (entry.is_directory) {
        return entry.children.length === 0 ? "empty" : "";
      }
      return typeof v === "number" ? formatBytes(v) : "";
    },
  },
  {
    id: "crc32",
    label: "CRC-32",
    defaultWidth: 92,
    minWidth: 76,
    maxWidth: 140,
    align: "right",
    sortable: true,
    numeric: true,
    defaultVisible: false,
    requires: ["crc32"],
    accessor: (entry, side) => {
      if (!isEntryPresentOnSide(entry, side) || entry.is_directory) return null;
      const crc = getSideInfo(entry, side)?.crc32;
      return crc !== undefined ? crc : null;
    },
    format: (v) => (typeof v === "number" ? formatCrc32(v) : MISSING_VALUE_PLACEHOLDER),
  },
  {
    id: "modified",
    label: "Modified",
    defaultWidth: 132,
    minWidth: 96,
    maxWidth: 220,
    align: "right",
    sortable: true,
    numeric: true,
    defaultVisible: true,
    accessor: (entry, side) => {
      if (!isEntryPresentOnSide(entry, side)) return null;
      const sideInfo = getSideInfo(entry, side);
      const raw =
        sideInfo?.mtimeMs ?? (side === "left" ? entry.left_modified : entry.right_modified);
      return raw ?? null;
    },
    format: (v, entry, side) => {
      if (!isEntryPresentOnSide(entry, side)) return "";
      return typeof v === "number" ? formatTimestamp(v) : "";
    },
  },
  {
    id: "attributes",
    label: "Attributes",
    defaultWidth: 84,
    minWidth: 64,
    maxWidth: 140,
    align: "left",
    sortable: true,
    numeric: true,
    defaultVisible: false,
    requires: ["attrs"],
    accessor: (entry, side) => {
      if (!isEntryPresentOnSide(entry, side)) return null;
      const attrs = getSideInfo(entry, side)?.attrs;
      return attrs !== undefined ? attrs : null;
    },
    format: (v) => (typeof v === "number" ? formatWindowsAttrs(v) : MISSING_VALUE_PLACEHOLDER),
  },
  {
    id: "mode",
    label: "Mode",
    defaultWidth: 72,
    minWidth: 58,
    maxWidth: 120,
    align: "right",
    sortable: true,
    numeric: true,
    defaultVisible: false,
    requires: ["mode"],
    accessor: (entry, side) => {
      if (!isEntryPresentOnSide(entry, side)) return null;
      const mode = getSideInfo(entry, side)?.mode;
      return mode !== undefined ? mode & 0o7777 : null;
    },
    format: (v) => (typeof v === "number" ? formatUnixMode(v) : MISSING_VALUE_PLACEHOLDER),
  },
  {
    id: "owner",
    label: "Owner",
    defaultWidth: 72,
    minWidth: 56,
    maxWidth: 160,
    align: "right",
    sortable: true,
    numeric: true,
    defaultVisible: false,
    requires: ["uid"],
    accessor: (entry, side) => {
      if (!isEntryPresentOnSide(entry, side)) return null;
      const uid = getSideInfo(entry, side)?.uid;
      return uid !== undefined ? uid : null;
    },
    format: (v) => (typeof v === "number" ? String(v) : MISSING_VALUE_PLACEHOLDER),
  },
  {
    id: "group",
    label: "Group",
    defaultWidth: 72,
    minWidth: 56,
    maxWidth: 160,
    align: "right",
    sortable: true,
    numeric: true,
    defaultVisible: false,
    requires: ["gid"],
    accessor: (entry, side) => {
      if (!isEntryPresentOnSide(entry, side)) return null;
      const gid = getSideInfo(entry, side)?.gid;
      return gid !== undefined ? gid : null;
    },
    format: (v) => (typeof v === "number" ? String(v) : MISSING_VALUE_PLACEHOLDER),
  },
  {
    id: "version",
    label: "Version",
    defaultWidth: 112,
    minWidth: 80,
    maxWidth: 220,
    align: "left",
    sortable: true,
    numeric: true,
    defaultVisible: false,
    requires: ["version"],
    accessor: (entry, side) => {
      if (!isEntryPresentOnSide(entry, side) || entry.is_directory) return null;
      return formatVersionSummary(getSideInfo(entry, side)?.version);
    },
    format: (v) => (typeof v === "string" && v.length > 0 ? v : MISSING_VALUE_PLACEHOLDER),
  },
  {
    id: "path",
    label: "Path",
    defaultWidth: 200,
    minWidth: 100,
    maxWidth: 480,
    align: "left",
    sortable: true,
    defaultVisible: false,
    accessor: (entry, side) => {
      const sidePath =
        (side === "left" ? entry.left_path : entry.right_path) ?? entry.relative_path;
      const linkTarget = getSideInfo(entry, side)?.linkTarget;
      if (linkTarget) return `${sidePath} -> ${linkTarget}`;
      return sidePath;
    },
    format: (v) => (v === null ? "" : String(v)),
  },
];

export const COLUMN_DEFINITION_MAP: Readonly<Record<ColumnId, ColumnDefinition>> =
  Object.fromEntries(COLUMN_DEFINITIONS.map((c) => [c.id, c])) as Record<
    ColumnId,
    ColumnDefinition
  >;

export const ALL_COLUMN_IDS: readonly ColumnId[] = COLUMN_DEFINITIONS.map((c) => c.id);

export function createDefaultColumnStates(): ColumnState[] {
  return COLUMN_DEFINITIONS.map((def, idx) => ({
    id: def.id,
    visible: def.defaultVisible,
    width: def.defaultWidth,
    order: idx,
  }));
}

export const DEFAULT_COLUMN_STATES: readonly ColumnState[] = Object.freeze(
  createDefaultColumnStates()
);

export function isValidColumnId(id: unknown): id is ColumnId {
  return typeof id === "string" && id in COLUMN_DEFINITION_MAP;
}

function clampWidth(def: ColumnDefinition, width: number): number {
  if (!Number.isFinite(width)) return def.defaultWidth;
  return Math.max(def.minWidth, Math.min(def.maxWidth, Math.round(width)));
}

/**
 * Validate and normalize persisted column states.
 * Guarantees all 12 columns are present, contiguous `order`, valid widths, and `name` always visible.
 */
export function sanitizeColumnStates(raw: unknown): ColumnState[] {
  if (!Array.isArray(raw)) return createDefaultColumnStates();
  const byId = new Map<ColumnId, ColumnState>();

  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (!isValidColumnId(rec.id)) continue;
    const def = COLUMN_DEFINITION_MAP[rec.id];
    const visible = rec.id === "name" ? true : typeof rec.visible === "boolean" ? rec.visible : def.defaultVisible;
    const width = typeof rec.width === "number" ? clampWidth(def, rec.width) : def.defaultWidth;
    const order = typeof rec.order === "number" && Number.isFinite(rec.order) ? rec.order : byId.size;
    byId.set(rec.id, { id: rec.id, visible, width, order });
  }

  // Append any missing columns at the end with defaults
  let nextOrder =
    byId.size > 0 ? Math.max(...Array.from(byId.values(), (c) => c.order)) + 1 : 0;
  for (const def of COLUMN_DEFINITIONS) {
    if (!byId.has(def.id)) {
      byId.set(def.id, {
        id: def.id,
        visible: def.id === "name" ? true : def.defaultVisible,
        width: def.defaultWidth,
        order: nextOrder++,
      });
    }
  }

  return Array.from(byId.values())
    .sort((a, b) => a.order - b.order)
    .map((c, idx) => ({ ...c, order: idx, visible: c.id === "name" ? true : c.visible }));
}

export interface ColumnCapabilityContext {
  leftCapabilities?: ReadonlySet<FsCapability>;
  rightCapabilities?: ReadonlySet<FsCapability>;
}

/**
 * Detect which optional column data requirements are actually supported/populated
 * for the current scan. Prevents showing blank Owner/Group/Mode/CRC/Version columns.
 */
export function detectSupportedColumnRequirements(
  entries: readonly FolderEntry[],
  _ctx?: ColumnCapabilityContext
): Set<ColumnRequirement> {
  const supported = new Set<ColumnRequirement>();
  const stack: FolderEntry[] = [...entries];

  while (stack.length > 0 && supported.size < 6) {
    const e = stack.pop()!;
    const sides = [e.left, e.right];
    for (const s of sides) {
      if (!s) continue;
      if (s.mode !== undefined) supported.add("mode");
      if (s.uid !== undefined) supported.add("uid");
      if (s.gid !== undefined) supported.add("gid");
      if (s.attrs !== undefined) supported.add("attrs");
      if (s.crc32 !== undefined) supported.add("crc32");
      if (s.version !== undefined && s.version !== null) supported.add("version");
    }
    for (let i = e.children.length - 1; i >= 0; i--) {
      stack.push(e.children[i]);
    }
  }

  return supported;
}

/** Check if a column definition is supported given the detected capability set. */
export function isColumnSupported(
  def: ColumnDefinition,
  supported: ReadonlySet<ColumnRequirement>
): boolean {
  if (!def.requires || def.requires.length === 0) return true;
  return def.requires.every((req) => supported.has(req));
}

/**
 * Resolve the ordered list of visible columns for rendering.
 * - `name` is always first (or pinned sticky) and always visible.
 * - Columns whose `requires` are not in `supported` are automatically hidden.
 */
export function resolveVisibleColumns(
  states: readonly ColumnState[],
  supported: ReadonlySet<ColumnRequirement>
): ResolvedColumn[] {
  const ordered = [...states].sort((a, b) => a.order - b.order);
  const out: ResolvedColumn[] = [];
  for (const state of ordered) {
    const def = COLUMN_DEFINITION_MAP[state.id];
    if (!def) continue;
    if (state.id !== "name") {
      if (!state.visible) continue;
      if (!isColumnSupported(def, supported)) continue;
    }
    out.push({ def, state: { ...state, visible: true } });
  }
  // Guarantee `name` is present and sticky at index 0.
  const nameIdx = out.findIndex((c) => c.def.id === "name");
  if (nameIdx > 0) {
    const [nameCol] = out.splice(nameIdx, 1);
    out.unshift(nameCol);
  } else if (nameIdx < 0) {
    const def = COLUMN_DEFINITION_MAP.name;
    out.unshift({
      def,
      state: { id: "name", visible: true, width: def.defaultWidth, order: 0 },
    });
  }
  return out;
}

export function toggleColumnVisibility(
  states: readonly ColumnState[],
  id: ColumnId
): ColumnState[] {
  if (id === "name") return states.map((c) => ({ ...c }));
  return states.map((c) => (c.id === id ? { ...c, visible: !c.visible } : { ...c }));
}

export function resizeColumn(
  states: readonly ColumnState[],
  id: ColumnId,
  nextWidth: number
): ColumnState[] {
  const def = COLUMN_DEFINITION_MAP[id];
  if (!def) return states.map((c) => ({ ...c }));
  const clamped = clampWidth(def, nextWidth);
  return states.map((c) => (c.id === id ? { ...c, width: clamped } : { ...c }));
}

export function reorderColumns(
  states: readonly ColumnState[],
  fromId: ColumnId,
  toId: ColumnId
): ColumnState[] {
  if (fromId === toId || fromId === "name" || toId === "name") {
    return states.map((c) => ({ ...c }));
  }
  const ordered = [...states].sort((a, b) => a.order - b.order);
  const fromIdx = ordered.findIndex((c) => c.id === fromId);
  const toIdx = ordered.findIndex((c) => c.id === toId);
  if (fromIdx < 0 || toIdx < 0) return ordered;
  const [moved] = ordered.splice(fromIdx, 1);
  ordered.splice(toIdx, 0, moved);
  return ordered.map((c, idx) => ({ ...c, order: idx }));
}

export function moveColumnByOffset(
  states: readonly ColumnState[],
  id: ColumnId,
  delta: -1 | 1
): ColumnState[] {
  if (id === "name") return states.map((c) => ({ ...c }));
  const ordered = [...states].sort((a, b) => a.order - b.order);
  const idx = ordered.findIndex((c) => c.id === id);
  const target = idx + delta;
  if (idx < 0 || target <= 0 || target >= ordered.length) return ordered;
  const [moved] = ordered.splice(idx, 1);
  ordered.splice(target, 0, moved);
  return ordered.map((c, i) => ({ ...c, order: i }));
}

const MAX_AUTOFIT_SAMPLE_ROWS = 120;

/**
 * Compute bounded auto-fit column width from visible rows without DOM layout thrashing.
 */
export function computeAutoFitColumnWidth(
  id: ColumnId,
  rows: ReadonlyArray<{ entry: FolderEntry; depth: number }>,
  side: "left" | "right"
): number {
  const def = COLUMN_DEFINITION_MAP[id];
  if (!def) return 120;
  const charPx = def.numeric ? 7.6 : 7.4;
  const paddingPx = id === "name" ? 54 : 24;
  let maxPx = def.label.length * 7.8 + 36;

  const limit = Math.min(rows.length, MAX_AUTOFIT_SAMPLE_ROWS);
  for (let i = 0; i < limit; i++) {
    const { entry, depth } = rows[i];
    const val = def.accessor(entry, side);
    const text = def.format(val, entry, side);
    const indentPx = id === "name" ? depth * 18 : 0;
    const est = indentPx + text.length * charPx + paddingPx;
    if (est > maxPx) maxPx = est;
  }

  return clampWidth(def, Math.ceil(maxPx));
}
