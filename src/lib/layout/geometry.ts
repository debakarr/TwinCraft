import {
  BOTTOM_PANEL_MAX_FRACTION,
  BOTTOM_PANEL_MIN,
  BREAKPOINT_COMPACT,
  BREAKPOINT_NARROW,
  DEFAULT_MERGE_COLUMNS_FOUR_PANE,
  DEFAULT_MERGE_OUTPUT_RATIO,
  FOCUS_LEFT_RATIO,
  FOCUS_RIGHT_RATIO,
  MAIN_MIN_WIDTH,
  SIDE_PANEL_MAX,
  SIDE_PANEL_MIN,
  SIDE_PANEL_RAIL_WIDTH,
  SPLIT_RATIO_MAX,
  SPLIT_RATIO_MIN,
  SPLIT_SNAP_POINTS,
  SPLIT_SNAP_THRESHOLD,
} from "./defaults";
import type { LayoutPreset, LayoutState, MergeColumnRatios, ViewportBounds } from "./types";

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Smooth rubber-band resistance beyond `[min, max]` during pointer drag.
 * Values inside `[min, max]` pass through untouched. Values past either bound
 * are asymptotically damped so the user feels resistance instead of a hard wall.
 */
export function applyRubberBand(
  rawValue: number,
  min: number,
  max: number,
  maxOvershoot?: number
): number {
  if (!Number.isFinite(rawValue)) return clamp(rawValue, min, max);
  if (rawValue >= min && rawValue <= max) return rawValue;
  const span = Math.max(1e-6, max - min);
  const limit = maxOvershoot ?? span * 0.08;
  if (limit <= 0) return clamp(rawValue, min, max);
  if (rawValue < min) {
    const excess = min - rawValue;
    const damped = (limit * excess) / (excess + limit * 2);
    return min - damped;
  }
  const excess = rawValue - max;
  const damped = (limit * excess) / (excess + limit * 2);
  return max + damped;
}

export interface SnapResult {
  value: number;
  snappedTo: number | null;
}

/**
 * Snap a split ratio to standard detents (25/50/75%) when within threshold.
 * Disabled when `disabled` is true (e.g. while holding Alt) or for pixel splitters.
 */
export function snapSplitRatio(
  ratio: number,
  snapPoints: readonly number[] = SPLIT_SNAP_POINTS,
  threshold = SPLIT_SNAP_THRESHOLD,
  disabled = false
): SnapResult {
  if (disabled || !Number.isFinite(ratio) || snapPoints.length === 0) {
    return { value: ratio, snappedTo: null };
  }
  let closest: number | null = null;
  let closestDist = Infinity;
  for (const pt of snapPoints) {
    const dist = Math.abs(ratio - pt);
    if (dist <= threshold && dist < closestDist) {
      closest = pt;
      closestDist = dist;
    }
  }
  if (closest !== null) {
    return { value: closest, snappedTo: closest };
  }
  return { value: ratio, snappedTo: null };
}

/**
 * Convert a split ratio (0..1) into pixel width/height of the leading pane,
 * excluding fixed-width chrome such as a center gutter.
 */
export function ratioToPx(ratio: number, containerSize: number, fixedChromePx = 0): number {
  const usable = Math.max(0, containerSize - fixedChromePx);
  return clamp(ratio, 0, 1) * usable;
}

/**
 * Convert a leading-pane pixel width/height back to a 0..1 ratio.
 */
export function pxToRatio(px: number, containerSize: number, fixedChromePx = 0): number {
  const usable = containerSize - fixedChromePx;
  if (usable <= 0) return 0.5;
  return clamp(px / usable, 0, 1);
}

/**
 * Compute delta in splitter units (`ratio` or `px`) from a pointer pixel delta.
 * When `inverted` is true (e.g. RTL or right-anchored panel), the sign is flipped.
 */
export function computeSplitterDelta(
  clientDeltaPx: number,
  unit: "ratio" | "px",
  containerSize: number,
  inverted = false,
  fixedChromePx = 0
): number {
  const signedPx = inverted ? -clientDeltaPx : clientDeltaPx;
  if (unit === "px") {
    return signedPx;
  }
  const usable = Math.max(1, containerSize - fixedChromePx);
  return signedPx / usable;
}

export interface KeyboardStepOptions {
  unit: "ratio" | "px";
  min: number;
  max: number;
  shiftKey: boolean;
  inverted?: boolean;
}

/**
 * Adjust a splitter value by one keyboard increment:
 * - px: 8 px (32 px with Shift)
 * - ratio: 1% / 0.01 (5% / 0.05 with Shift)
 */
export function stepSplitterValue(
  current: number,
  direction: -1 | 1,
  opts: KeyboardStepOptions
): number {
  const signedDir = opts.inverted ? -direction : direction;
  const step =
    opts.unit === "px"
      ? opts.shiftKey
        ? 32
        : 8
      : opts.shiftKey
        ? 0.05
        : 0.01;
  const next = current + signedDir * step;
  const rounded = opts.unit === "ratio" ? Math.round(next * 1000) / 1000 : Math.round(next);
  return clamp(rounded, opts.min, opts.max);
}

export type ResponsiveMode = "normal" | "narrow" | "compact";

export function getResponsiveMode(containerWidth: number): ResponsiveMode {
  if (containerWidth > 0 && containerWidth < BREAKPOINT_COMPACT) return "compact";
  if (containerWidth > 0 && containerWidth < BREAKPOINT_NARROW) return "narrow";
  return "normal";
}

export interface EffectivePresetInfo {
  preset: LayoutPreset;
  autoSwitched: boolean;
  reason: string | null;
}

/**
 * Resolve the active layout preset given the current container width.
 * Below 900 px, text and folder views switch to `over-under` automatically
 * unless the user explicitly chose a preset.
 */
export function getEffectivePreset(
  layout: LayoutState,
  containerWidth: number
): EffectivePresetInfo {
  const supportsAutoOverUnder = layout.view === "text" || layout.view === "folder";
  if (
    supportsAutoOverUnder &&
    containerWidth > 0 &&
    containerWidth < BREAKPOINT_NARROW &&
    !layout.presetPinned &&
    layout.preset === "side-by-side"
  ) {
    return {
      preset: "over-under",
      autoSwitched: true,
      reason: `Switched to over-under because width is ${Math.round(containerWidth)} px`,
    };
  }
  return {
    preset: layout.preset,
    autoSwitched: false,
    reason: null,
  };
}

/**
 * Compute the visual pane split ratio for the active preset without mutating
 * the user's stored manual `splitRatio`.
 */
export function getEffectiveSplitRatio(layout: LayoutState): number {
  if (layout.preset === "focus-left") return FOCUS_LEFT_RATIO;
  if (layout.preset === "focus-right") return FOCUS_RIGHT_RATIO;
  return clamp(layout.splitRatio, SPLIT_RATIO_MIN, SPLIT_RATIO_MAX);
}

/**
 * Normalize merge column ratios so every visible column stays >= minColumn and
 * all visible columns sum to 1.0.
 */
export function normalizeMergeColumns(
  columns: Partial<MergeColumnRatios> | undefined,
  includeBase: boolean,
  minColumn = 0.12
): MergeColumnRatios {
  const fallback = DEFAULT_MERGE_COLUMNS_FOUR_PANE;
  const rawLeft = Number.isFinite(columns?.left) ? Math.max(0, columns!.left!) : fallback.left;
  const rawBase = includeBase
    ? Number.isFinite(columns?.base) && columns!.base! > 0
      ? columns!.base!
      : fallback.base
    : 0;
  const rawRight = Number.isFinite(columns?.right) ? Math.max(0, columns!.right!) : fallback.right;
  const rawOutput = Number.isFinite(columns?.output)
    ? Math.max(0, columns!.output!)
    : fallback.output;

  const keys: Array<keyof MergeColumnRatios> = includeBase
    ? ["left", "base", "right", "output"]
    : ["left", "right", "output"];
  const rawVals: Record<keyof MergeColumnRatios, number> = {
    left: rawLeft,
    base: rawBase,
    right: rawRight,
    output: rawOutput,
  };
  const totalRaw = keys.reduce((acc, k) => acc + rawVals[k], 0);
  if (totalRaw <= 0) {
    return includeBase
      ? { ...DEFAULT_MERGE_COLUMNS_FOUR_PANE }
      : { left: 0.33, base: 0, right: 0.33, output: 0.34 };
  }

  // Normalize proportionally first, then iteratively enforce `minColumn` floor while preserving sum = 1.
  const vals: Record<keyof MergeColumnRatios, number> = {
    left: rawLeft / totalRaw,
    base: includeBase ? rawBase / totalRaw : 0,
    right: rawRight / totalRaw,
    output: rawOutput / totalRaw,
  };
  const effectiveMin = Math.min(minColumn, 1 / keys.length);
  const pinned = new Set<keyof MergeColumnRatios>();

  for (let iter = 0; iter < keys.length; iter++) {
    let added = false;
    for (const k of keys) {
      if (!pinned.has(k) && vals[k] < effectiveMin) {
        vals[k] = effectiveMin;
        pinned.add(k);
        added = true;
      }
    }
    if (!added) break;
    const pinnedSum = pinned.size * effectiveMin;
    const remainingBudget = Math.max(0, 1 - pinnedSum);
    const freeKeys = keys.filter((k) => !pinned.has(k));
    const freeSum = freeKeys.reduce((acc, k) => acc + vals[k], 0);
    if (freeKeys.length === 0) break;
    for (const k of freeKeys) {
      vals[k] = freeSum > 0 ? (vals[k] / freeSum) * remainingBudget : remainingBudget / freeKeys.length;
    }
  }

  const left = Math.round(vals.left * 10000) / 10000;
  const base = includeBase ? Math.round(vals.base * 10000) / 10000 : 0;
  const right = Math.round(vals.right * 10000) / 10000;
  const output = Math.round((1 - left - base - right) * 10000) / 10000;
  return { left, base, right, output };
}

/**
 * Clamp all region sizes and split ratios to the current window/container viewport
 * and to each region's min/max so a layout saved on a 4K display never produces
 * a 0 px main pane on a smaller screen.
 */
export function clampLayoutToViewport(
  layout: LayoutState,
  viewport?: ViewportBounds
): LayoutState {
  const width = viewport?.width ?? 0;
  const height = viewport?.height ?? 0;

  const splitRatio = clamp(layout.splitRatio, SPLIT_RATIO_MIN, SPLIT_RATIO_MAX);
  const mergeOutputRatio =
    layout.mergeOutputRatio !== undefined
      ? clamp(layout.mergeOutputRatio, SPLIT_RATIO_MIN, SPLIT_RATIO_MAX)
      : layout.view === "merge"
        ? DEFAULT_MERGE_OUTPUT_RATIO
        : undefined;

  const leftRegion = { ...layout.regions.leftPanel };
  const rightRegion = { ...layout.regions.rightPanel };
  const bottomRegion = { ...layout.regions.bottomPanel };

  const leftMin = Math.max(SIDE_PANEL_MIN, leftRegion.min || SIDE_PANEL_MIN);
  const leftMax = Math.min(SIDE_PANEL_MAX, leftRegion.max || SIDE_PANEL_MAX);
  const rightMin = Math.max(SIDE_PANEL_MIN, rightRegion.min || SIDE_PANEL_MIN);
  const rightMax = Math.min(SIDE_PANEL_MAX, rightRegion.max || SIDE_PANEL_MAX);

  // When viewport width is known and >= BREAKPOINT_NARROW, dock side panels must leave MAIN_MIN_WIDTH.
  if (width >= BREAKPOINT_NARROW) {
    const leftDocked = leftRegion.visible && !leftRegion.collapsed;
    const rightDocked = rightRegion.visible && !rightRegion.collapsed;
    const reservedRail =
      (leftRegion.visible && leftRegion.collapsed ? SIDE_PANEL_RAIL_WIDTH : 0) +
      (rightRegion.visible && rightRegion.collapsed ? SIDE_PANEL_RAIL_WIDTH : 0);
    const availableForPanels = Math.max(0, width - MAIN_MIN_WIDTH - reservedRail);

    let nextLeft = clamp(leftRegion.size, leftMin, leftMax);
    let nextRight = clamp(rightRegion.size, rightMin, rightMax);

    if (leftDocked && rightDocked) {
      if (nextLeft + nextRight > availableForPanels) {
        const halfBudget = Math.floor(availableForPanels / 2);
        nextLeft = Math.min(nextLeft, Math.max(leftMin, halfBudget));
        nextRight = Math.min(nextRight, Math.max(rightMin, availableForPanels - nextLeft));
        if (nextLeft + nextRight > availableForPanels) {
          // Even at minimum sizes both side panels exceed budget: shrink proportionally to prevent 0px main.
          const scale = availableForPanels / Math.max(1, nextLeft + nextRight);
          nextLeft = Math.max(160, Math.floor(nextLeft * scale));
          nextRight = Math.max(160, Math.floor(nextRight * scale));
        }
      }
    } else if (leftDocked) {
      nextLeft = clamp(nextLeft, Math.min(leftMin, availableForPanels), Math.min(leftMax, availableForPanels));
    } else if (rightDocked) {
      nextRight = clamp(nextRight, Math.min(rightMin, availableForPanels), Math.min(rightMax, availableForPanels));
    }

    leftRegion.size = nextLeft;
    rightRegion.size = nextRight;
  } else {
    // Narrow/compact or unknown viewport: clamp to region bounds (panels overlay below 900px).
    leftRegion.size = clamp(leftRegion.size, leftMin, leftMax);
    rightRegion.size = clamp(rightRegion.size, rightMin, rightMax);
  }

  const maxBottomHeight =
    height > 0
      ? Math.max(BOTTOM_PANEL_MIN, Math.floor(height * BOTTOM_PANEL_MAX_FRACTION))
      : Math.max(BOTTOM_PANEL_MIN, bottomRegion.max || 480);
  bottomRegion.min = BOTTOM_PANEL_MIN;
  bottomRegion.max = maxBottomHeight;
  bottomRegion.size = clamp(bottomRegion.size, BOTTOM_PANEL_MIN, maxBottomHeight);

  return {
    ...layout,
    splitRatio,
    ...(mergeOutputRatio !== undefined ? { mergeOutputRatio } : {}),
    ...(layout.mergeColumns
      ? {
          mergeColumns: normalizeMergeColumns(
            layout.mergeColumns,
            layout.preset !== "merge-three-pane"
          ),
        }
      : {}),
    regions: {
      ...layout.regions,
      main: {
        ...layout.regions.main,
        size: splitRatio,
        min: SPLIT_RATIO_MIN,
        max: SPLIT_RATIO_MAX,
      },
      leftPanel: leftRegion,
      rightPanel: rightRegion,
      bottomPanel: bottomRegion,
    },
  };
}
