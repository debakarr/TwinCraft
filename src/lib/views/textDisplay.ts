/**
 * Pure text display settings, row projection (folding/visibility), and merge filter logic.
 *
 * Pure and worker/Node-safe: no DOM, React, Zustand, or Electron dependencies.
 */
import type { DiffLine, MergeSegment } from "@/types";

export type TextLayout = "side-by-side" | "over-under";
export type DiffVisibility = "all" | "differences" | "context" | "same" | "none";
export type MergeVisibility =
  | "all"
  | "changes"
  | "conflicts"
  | "left"
  | "right"
  | "mergeable"
  | "unchanged";

export interface TextDisplaySettings {
  layout: TextLayout;
  visibility: DiffVisibility;
  /** Lines of context around each difference when visibility === "differences" | "context". */
  contextLines: number;
  showLineNumbers: boolean;
  showWhitespace: boolean;
  showUnimportant: boolean;
  showMoved: boolean;
  wordWrap: boolean;
  columnLine: number | null;
  extraLineSpacing: number;
  dimInactivePane: boolean;
  crosshatchBeyondEof: boolean;
  syntaxHighlighting: boolean;
  highlightTokensOnChanges: boolean;
  fontFamily: string;
  fontSize: number;
  zoom: number;
  /** Minimum row count to show the overview map (default 200; 0 = always show). */
  minimapThreshold: number;
  /** Allow independent horizontal scrolling of left/right halves in over-under mode. */
  independentHScroll: boolean;
  /** True when user explicitly selected a layout (disables narrow-width auto override). */
  layoutPinned?: boolean;
}

export interface FontFamilyOption {
  id: string;
  label: string;
  value: string;
}

export const FONT_FAMILY_OPTIONS: readonly FontFamilyOption[] = [
  {
    id: "default",
    label: "Default Monospace",
    value: "var(--font-mono)",
  },
  {
    id: "system",
    label: "System UI Mono",
    value: 'ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace',
  },
  {
    id: "jetbrains",
    label: "JetBrains / Cascadia",
    value: '"JetBrains Mono", "Cascadia Code", Consolas, monospace',
  },
  {
    id: "fira",
    label: "Fira Code",
    value: '"Fira Code", Menlo, Consolas, monospace',
  },
  {
    id: "courier",
    label: "Courier / Classic",
    value: '"Courier New", Courier, monospace',
  },
];

export const NARROW_LAYOUT_BREAKPOINT = 640;
export const DEFAULT_EXPAND_STEP = 20;

export const DEFAULT_TEXT_DISPLAY_SETTINGS: Readonly<TextDisplaySettings> = Object.freeze({
  layout: "side-by-side",
  visibility: "all",
  contextLines: 3,
  showLineNumbers: true,
  showWhitespace: false,
  showUnimportant: true,
  showMoved: true,
  wordWrap: false,
  columnLine: null,
  extraLineSpacing: 0,
  dimInactivePane: false,
  crosshatchBeyondEof: true,
  syntaxHighlighting: true,
  highlightTokensOnChanges: true,
  fontFamily: "var(--font-mono)",
  fontSize: 14,
  zoom: 100,
  minimapThreshold: 200,
  independentHScroll: false,
});

const VALID_LAYOUTS = new Set<TextLayout>(["side-by-side", "over-under"]);
const VALID_VISIBILITIES = new Set<DiffVisibility>(["all", "differences", "context", "same", "none"]);
const VALID_MERGE_VISIBILITIES = new Set<MergeVisibility>([
  "all",
  "changes",
  "conflicts",
  "left",
  "right",
  "mergeable",
  "unchanged",
]);

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.round(val)));
}

export function normalizeDisplaySettings(
  raw?: Partial<TextDisplaySettings> | null,
  base: TextDisplaySettings = DEFAULT_TEXT_DISPLAY_SETTINGS
): TextDisplaySettings {
  if (!raw || typeof raw !== "object") return { ...base };
  const columnLine =
    raw.columnLine === null
      ? null
      : typeof raw.columnLine === "number" && Number.isFinite(raw.columnLine)
        ? Math.max(20, Math.min(300, Math.round(raw.columnLine)))
        : base.columnLine;

  return {
    layout: VALID_LAYOUTS.has(raw.layout as TextLayout) ? (raw.layout as TextLayout) : base.layout,
    visibility: VALID_VISIBILITIES.has(raw.visibility as DiffVisibility)
      ? (raw.visibility as DiffVisibility)
      : base.visibility,
    contextLines: clampInt(raw.contextLines, 0, 50, base.contextLines),
    showLineNumbers:
      typeof raw.showLineNumbers === "boolean" ? raw.showLineNumbers : base.showLineNumbers,
    showWhitespace:
      typeof raw.showWhitespace === "boolean" ? raw.showWhitespace : base.showWhitespace,
    showUnimportant:
      typeof raw.showUnimportant === "boolean" ? raw.showUnimportant : base.showUnimportant,
    showMoved: typeof raw.showMoved === "boolean" ? raw.showMoved : base.showMoved,
    wordWrap: typeof raw.wordWrap === "boolean" ? raw.wordWrap : base.wordWrap,
    columnLine,
    extraLineSpacing: clampInt(raw.extraLineSpacing, 0, 8, base.extraLineSpacing),
    dimInactivePane:
      typeof raw.dimInactivePane === "boolean" ? raw.dimInactivePane : base.dimInactivePane,
    crosshatchBeyondEof:
      typeof raw.crosshatchBeyondEof === "boolean"
        ? raw.crosshatchBeyondEof
        : base.crosshatchBeyondEof,
    syntaxHighlighting:
      typeof raw.syntaxHighlighting === "boolean"
        ? raw.syntaxHighlighting
        : base.syntaxHighlighting,
    highlightTokensOnChanges:
      typeof raw.highlightTokensOnChanges === "boolean"
        ? raw.highlightTokensOnChanges
        : base.highlightTokensOnChanges,
    fontFamily:
      typeof raw.fontFamily === "string" && raw.fontFamily.trim().length > 0
        ? raw.fontFamily
        : base.fontFamily,
    fontSize: clampInt(raw.fontSize, 8, 32, base.fontSize),
    zoom: clampInt(raw.zoom, 50, 200, base.zoom),
    minimapThreshold: clampInt(raw.minimapThreshold, 0, 100_000, base.minimapThreshold),
    independentHScroll:
      typeof raw.independentHScroll === "boolean"
        ? raw.independentHScroll
        : base.independentHScroll,
    ...(typeof raw.layoutPinned === "boolean"
      ? { layoutPinned: raw.layoutPinned }
      : base.layoutPinned !== undefined
        ? { layoutPinned: base.layoutPinned }
        : {}),
  };
}

/**
 * Read display settings from `session.options`, merging app-level defaults,
 * per-format column line, and legacy top-level option flags for backward compatibility.
 */
export function readPersistedDisplaySettings(
  sessionOptions?: Record<string, unknown>,
  appDefaults?: Partial<TextDisplaySettings>,
  formatColumnLine?: number | null
): TextDisplaySettings {
  const base = normalizeDisplaySettings(
    {
      ...appDefaults,
      ...(formatColumnLine !== undefined ? { columnLine: formatColumnLine } : {}),
    },
    DEFAULT_TEXT_DISPLAY_SETTINGS
  );

  if (!sessionOptions || typeof sessionOptions !== "object") {
    return base;
  }

  const nested =
    typeof sessionOptions.display === "object" &&
    sessionOptions.display !== null &&
    !Array.isArray(sessionOptions.display)
      ? (sessionOptions.display as Partial<TextDisplaySettings>)
      : {};

  // Honor legacy top-level session options if not overridden in `display`.
  const legacyPatch: Partial<TextDisplaySettings> = {};
  if (typeof sessionOptions.wordWrap === "boolean" && nested.wordWrap === undefined) {
    legacyPatch.wordWrap = sessionOptions.wordWrap;
  }
  if (
    typeof sessionOptions.syntaxHighlighting === "boolean" &&
    nested.syntaxHighlighting === undefined
  ) {
    legacyPatch.syntaxHighlighting = sessionOptions.syntaxHighlighting;
  }
  if (
    typeof sessionOptions.highlightChangedLines === "boolean" &&
    nested.highlightTokensOnChanges === undefined
  ) {
    legacyPatch.highlightTokensOnChanges = sessionOptions.highlightChangedLines;
  }
  if (
    typeof sessionOptions.ignoreUnimportant === "boolean" &&
    nested.showUnimportant === undefined
  ) {
    legacyPatch.showUnimportant = !sessionOptions.ignoreUnimportant;
  }

  return normalizeDisplaySettings({ ...legacyPatch, ...nested }, base);
}

/**
 * Serialize display settings into `session.options` patch, keeping legacy top-level
 * flags mirrored so existing consumers stay in sync.
 */
export function serializeDisplaySettings(
  settings: TextDisplaySettings
): Record<string, unknown> {
  return {
    display: { ...settings },
    wordWrap: settings.wordWrap,
    syntaxHighlighting: settings.syntaxHighlighting,
    highlightChangedLines: settings.highlightTokensOnChanges,
    ignoreUnimportant: !settings.showUnimportant,
  };
}

/** Compute effective font size (px) with zoom applied. */
export function effectiveFontSize(settings: Pick<TextDisplaySettings, "fontSize" | "zoom">): number {
  const raw = (settings.fontSize * settings.zoom) / 100;
  return Math.max(8, Math.min(48, Math.round(raw * 10) / 10));
}

/** Compute effective single-row line height (px) including extra line spacing. */
export function effectiveLineHeight(
  settings: Pick<TextDisplaySettings, "fontSize" | "zoom" | "extraLineSpacing">
): number {
  const fs = effectiveFontSize(settings);
  return Math.max(16, Math.round(fs * 1.5) + settings.extraLineSpacing);
}

/**
 * Row projection types — separates diff data from visible display rows.
 */
export type DisplayRow =
  | { kind: "line"; left: DiffLine | null; right: DiffLine | null; index: number }
  | {
      kind: "collapsed";
      count: number;
      from: number;
      to: number;
      direction: "before" | "after" | "between";
    }
  | { kind: "spacer"; height: number };

export function collapsedKey(from: number, to: number): string {
  return `collapsed:${from}:${to}`;
}

/**
 * Return an updated `expanded` set after expanding a collapsed marker `[from, to]`.
 *
 * - `"all"`: reveals the entire collapsed range `[from, to]`.
 * - `"down"`: reveals `step` lines starting at `from` (top edge expands downward).
 * - `"up"`: reveals `step` lines ending at `to` (bottom edge expands upward).
 */
export function expandCollapsedRange(
  expanded: ReadonlySet<string>,
  from: number,
  to: number,
  mode: "up" | "down" | "all",
  step: number = DEFAULT_EXPAND_STEP
): Set<string> {
  const next = new Set(expanded);
  if (from > to) return next;
  const count = to - from + 1;
  if (mode === "all" || step >= count) {
    next.add(collapsedKey(from, to));
    return next;
  }
  const clampedStep = Math.max(1, Math.floor(step));
  if (mode === "down") {
    const end = Math.min(to, from + clampedStep - 1);
    next.add(`range:${from}:${end}`);
  } else {
    const start = Math.max(from, to - clampedStep + 1);
    next.add(`range:${start}:${to}`);
  }
  return next;
}

function parseExpandedIntervals(
  expanded: ReadonlySet<string>,
  n: number
): Array<[number, number]> {
  if (expanded.size === 0 || n === 0) return [];
  const intervals: Array<[number, number]> = [];
  for (const key of expanded) {
    const firstColon = key.indexOf(":");
    if (firstColon < 0) continue;
    const prefix = key.slice(0, firstColon);
    if (prefix !== "collapsed" && prefix !== "range") continue;
    const secondColon = key.indexOf(":", firstColon + 1);
    if (secondColon < 0) continue;
    const a = Number(key.slice(firstColon + 1, secondColon));
    const b = Number(key.slice(secondColon + 1));
    if (!Number.isInteger(a) || !Number.isInteger(b) || a > b) continue;
    const start = Math.max(0, a);
    const end = Math.min(n - 1, b);
    if (start <= end) intervals.push([start, end]);
  }
  return intervals;
}

function isEffectiveChange(line: DiffLine, showUnimportant: boolean): boolean {
  if (line.change_type === "equal") return false;
  if (!showUnimportant && line.unimportant) return false;
  return true;
}

function findActiveDiffBounds(
  lines: readonly DiffLine[],
  showUnimportant: boolean,
  activeDiffIndex?: number
): { start: number; end: number } | null {
  const n = lines.length;
  if (n === 0) return null;

  let seed = -1;
  if (
    activeDiffIndex !== undefined &&
    activeDiffIndex >= 0 &&
    activeDiffIndex < n &&
    isEffectiveChange(lines[activeDiffIndex], showUnimportant)
  ) {
    seed = activeDiffIndex;
  } else {
    for (let i = 0; i < n; i++) {
      if (isEffectiveChange(lines[i], showUnimportant)) {
        seed = i;
        break;
      }
    }
  }
  if (seed < 0) return null;

  let start = seed;
  while (start > 0 && isEffectiveChange(lines[start - 1], showUnimportant)) {
    start--;
  }
  let end = seed;
  while (end + 1 < n && isEffectiveChange(lines[end + 1], showUnimportant)) {
    end++;
  }
  return { start, end };
}

/**
 * Pure projection from `DiffLine[]` to `DisplayRow[]`.
 *
 * O(N) time and O(N) compact bitmap memory so 100k rows project in < 16 ms.
 */
export function projectRows(
  lines: readonly DiffLine[],
  settings: TextDisplaySettings,
  expanded: ReadonlySet<string>,
  activeDiffIndex?: number
): DisplayRow[] {
  const n = lines.length;
  if (n === 0) return [];

  const visibility = settings.visibility;
  // Fast path: "all" shows every line with zero bitmap allocation.
  if (visibility === "all") {
    const out = new Array<DisplayRow>(n);
    for (let i = 0; i < n; i++) {
      const line = lines[i];
      out[i] = { kind: "line", left: line, right: line, index: i };
    }
    return out;
  }

  const visible = new Uint8Array(n);
  const showUnimportant = settings.showUnimportant;
  const ctx = Math.max(0, Math.floor(settings.contextLines));

  if (visibility === "differences") {
    // Forward pass: mark changed lines + `ctx` equal lines after each change.
    let remainAfter = 0;
    for (let i = 0; i < n; i++) {
      if (isEffectiveChange(lines[i], showUnimportant)) {
        visible[i] = 1;
        remainAfter = ctx;
      } else if (remainAfter > 0) {
        visible[i] = 1;
        remainAfter--;
      }
    }
    // Backward pass: mark `ctx` equal lines before each change.
    if (ctx > 0) {
      let remainBefore = 0;
      for (let i = n - 1; i >= 0; i--) {
        if (isEffectiveChange(lines[i], showUnimportant)) {
          remainBefore = ctx;
        } else if (remainBefore > 0) {
          visible[i] = 1;
          remainBefore--;
        }
      }
    }
  } else if (visibility === "context") {
    const bounds = findActiveDiffBounds(lines, showUnimportant, activeDiffIndex);
    if (bounds) {
      const lo = Math.max(0, bounds.start - ctx);
      const hi = Math.min(n - 1, bounds.end + ctx);
      for (let i = lo; i <= hi; i++) {
        visible[i] = 1;
      }
    }
  } else if (visibility === "same") {
    for (let i = 0; i < n; i++) {
      if (!isEffectiveChange(lines[i], showUnimportant)) {
        visible[i] = 1;
      }
    }
  }
  // visibility === "none": leave visible all-zero until expanded intervals apply.

  // Apply manually expanded intervals (`collapsed:a:b` or `range:a:b`).
  if (expanded.size > 0) {
    const intervals = parseExpandedIntervals(expanded, n);
    for (let k = 0; k < intervals.length; k++) {
      const [a, b] = intervals[k];
      for (let i = a; i <= b; i++) {
        visible[i] = 1;
      }
    }
  }

  // Emit projected line rows and collapsed markers.
  const out: DisplayRow[] = [];
  let i = 0;
  while (i < n) {
    if (visible[i] === 1) {
      const line = lines[i];
      out.push({ kind: "line", left: line, right: line, index: i });
      i++;
    } else {
      const from = i;
      while (i < n && visible[i] === 0) i++;
      const to = i - 1;
      const direction: "before" | "after" | "between" =
        from === 0 && to < n - 1
          ? "before"
          : from > 0 && to === n - 1
            ? "after"
            : "between";
      out.push({
        kind: "collapsed",
        count: to - from + 1,
        from,
        to,
        direction,
      });
    }
  }

  return out;
}

/**
 * Binary search in a projected row array for the row that contains original line `origIndex`
 * (either an exact visible line row or the collapsed marker enclosing `origIndex`).
 */
export function findProjectedIndexForOriginalLine(
  rows: readonly DisplayRow[],
  origIndex: number
): number {
  if (rows.length === 0) return -1;
  if (origIndex <= 0) return 0;

  let lo = 0;
  let hi = rows.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const r = rows[mid];
    if (r.kind === "line") {
      if (r.index === origIndex) return mid;
      if (r.index < origIndex) lo = mid + 1;
      else hi = mid - 1;
    } else if (r.kind === "collapsed") {
      if (origIndex >= r.from && origIndex <= r.to) return mid;
      if (r.to < origIndex) lo = mid + 1;
      else hi = mid - 1;
    } else {
      // Spacer has no original line index; step linearly from neighbors.
      lo = mid + 1;
    }
  }
  return Math.max(0, Math.min(rows.length - 1, lo));
}

export function originalLineOfDisplayRow(row: DisplayRow | undefined): number {
  if (!row) return 0;
  if (row.kind === "line") return row.index;
  if (row.kind === "collapsed") return row.from;
  return 0;
}

/* ---------------- Merge display filters ---------------- */

export function readPersistedMergeVisibility(
  sessionOptions?: Record<string, unknown>
): MergeVisibility {
  if (!sessionOptions || typeof sessionOptions !== "object") return "all";
  const v = sessionOptions.mergeVisibility;
  return VALID_MERGE_VISIBILITIES.has(v as MergeVisibility) ? (v as MergeVisibility) : "all";
}

export function matchesMergeVisibility(
  segment: MergeSegment,
  visibility: MergeVisibility
): boolean {
  switch (visibility) {
    case "all":
      return true;
    case "changes":
      return segment.change_type !== "stable";
    case "conflicts":
      return segment.change_type === "conflict" || !segment.resolved;
    case "left":
      return (
        segment.change_type === "left_changed" ||
        segment.change_type === "both_same" ||
        segment.change_type === "conflict"
      );
    case "right":
      return (
        segment.change_type === "right_changed" ||
        segment.change_type === "both_same" ||
        segment.change_type === "conflict"
      );
    case "mergeable":
      return (
        segment.change_type !== "stable" &&
        (segment.change_type !== "conflict" || segment.resolved)
      );
    case "unchanged":
      return segment.change_type === "stable";
  }
}

export interface MergeSegmentFilterResult {
  visibleIndices: number[];
  hiddenSegmentCount: number;
  /** Number of unresolved conflicts hidden by the active filter. Never hide silently. */
  hiddenUnresolvedConflicts: number;
}

export function filterMergeSegments(
  segments: readonly MergeSegment[],
  visibility: MergeVisibility
): MergeSegmentFilterResult {
  const visibleIndices: number[] = [];
  let hiddenSegmentCount = 0;
  let hiddenUnresolvedConflicts = 0;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (matchesMergeVisibility(seg, visibility)) {
      visibleIndices.push(i);
    } else {
      hiddenSegmentCount++;
      if (!seg.resolved) hiddenUnresolvedConflicts++;
    }
  }

  return {
    visibleIndices,
    hiddenSegmentCount,
    hiddenUnresolvedConflicts,
  };
}
