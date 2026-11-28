import type {
  BottomPanelTab,
  LayoutPreset,
  LayoutRegion,
  LayoutState,
  LayoutViewId,
  MergeColumnRatios,
  RegionState,
} from "./types";

export const LAYOUT_STORE_VERSION = 1 as const;
export const LAYOUT_STORAGE_KEY = "twincraft.layout";
export const LAYOUT_BACKUP_KEY = "twincraft.layout.backup";

export const BREAKPOINT_NARROW = 900;
export const BREAKPOINT_COMPACT = 600;

export const SPLIT_RATIO_MIN = 0.2;
export const SPLIT_RATIO_MAX = 0.8;
export const SPLIT_RATIO_DEFAULT = 0.5;
export const SPLIT_SNAP_POINTS: readonly number[] = [0.25, 0.5, 0.75];
export const SPLIT_SNAP_THRESHOLD = 0.018;

export const FOCUS_LEFT_RATIO = 0.85;
export const FOCUS_RIGHT_RATIO = 0.15;

export const SIDE_PANEL_MIN = 220;
export const SIDE_PANEL_MAX = 480;
export const SIDE_PANEL_DEFAULT = 280;
export const SIDE_PANEL_RAIL_WIDTH = 32;

export const BOTTOM_PANEL_MIN = 120;
export const BOTTOM_PANEL_MAX_FRACTION = 0.5;
export const BOTTOM_PANEL_DEFAULT = 224;

export const TAB_STRIP_HEIGHT_DEFAULT = 32;
export const MAIN_MIN_WIDTH = 240;

export const DEFAULT_MERGE_OUTPUT_RATIO = 0.6;
export const DEFAULT_MERGE_COLUMNS_FOUR_PANE: MergeColumnRatios = {
  left: 0.25,
  base: 0.2,
  right: 0.25,
  output: 0.3,
};
export const DEFAULT_MERGE_COLUMNS_THREE_PANE: MergeColumnRatios = {
  left: 0.33,
  base: 0,
  right: 0.33,
  output: 0.34,
};

export const ALL_LAYOUT_REGIONS: readonly LayoutRegion[] = [
  "commandBar",
  "tabStrip",
  "main",
  "leftPanel",
  "rightPanel",
  "bottomPanel",
  "statusBar",
];

export const ALL_LAYOUT_PRESETS: readonly LayoutPreset[] = [
  "side-by-side",
  "over-under",
  "focus-left",
  "focus-right",
  "merge-three-pane",
  "merge-four-pane",
  "review",
];

export const ALL_BOTTOM_TABS: readonly BottomPanelTab[] = [
  "details",
  "log",
  "activity",
  "problems",
];

function createDefaultRegions(view: LayoutViewId): Record<LayoutRegion, RegionState> {
  return {
    commandBar: {
      visible: true,
      size: 44,
      min: 36,
      max: 96,
      collapsed: false,
    },
    tabStrip: {
      visible: true,
      size: TAB_STRIP_HEIGHT_DEFAULT,
      min: 28,
      max: 48,
      collapsed: false,
    },
    main: {
      visible: true,
      size: SPLIT_RATIO_DEFAULT,
      min: SPLIT_RATIO_MIN,
      max: SPLIT_RATIO_MAX,
      collapsed: false,
    },
    leftPanel: {
      visible: false,
      size: SIDE_PANEL_DEFAULT,
      min: SIDE_PANEL_MIN,
      max: SIDE_PANEL_MAX,
      collapsed: false,
    },
    rightPanel: {
      visible: view === "home",
      size: SIDE_PANEL_DEFAULT,
      min: SIDE_PANEL_MIN,
      max: SIDE_PANEL_MAX,
      collapsed: false,
    },
    bottomPanel: {
      visible: false,
      size: BOTTOM_PANEL_DEFAULT,
      min: BOTTOM_PANEL_MIN,
      max: 600,
      collapsed: false,
    },
    statusBar: {
      visible: true,
      size: 26,
      min: 22,
      max: 48,
      collapsed: false,
    },
  };
}

export function getPresetsForView(view: LayoutViewId): readonly LayoutPreset[] {
  if (view === "merge") {
    return ["merge-four-pane", "merge-three-pane", "review"];
  }
  if (view === "text" || view === "folder") {
    return ["side-by-side", "over-under", "focus-left", "focus-right"];
  }
  if (view === "home" || view === "settings") {
    return ["side-by-side"];
  }
  return ["side-by-side", "focus-left", "focus-right"];
}

export function createDefaultLayout(view: LayoutViewId): LayoutState {
  const preset: LayoutPreset = view === "merge" ? "merge-four-pane" : "side-by-side";
  return {
    view,
    preset,
    presetPinned: false,
    regions: createDefaultRegions(view),
    splitRatio: SPLIT_RATIO_DEFAULT,
    ...(view === "merge"
      ? {
          mergeOutputRatio: DEFAULT_MERGE_OUTPUT_RATIO,
          mergeColumns: { ...DEFAULT_MERGE_COLUMNS_FOUR_PANE },
        }
      : {}),
    bottomTab: "details",
    focusMode: false,
  };
}

/**
 * Apply a named layout preset without destroying the user's stored manual sizes.
 */
export function applyLayoutPreset(state: LayoutState, preset: LayoutPreset): LayoutState {
  return {
    ...state,
    preset,
    presetPinned: true,
  };
}

export function cloneLayoutState(state: LayoutState): LayoutState {
  return {
    ...state,
    regions: {
      commandBar: { ...state.regions.commandBar },
      tabStrip: { ...state.regions.tabStrip },
      main: { ...state.regions.main },
      leftPanel: { ...state.regions.leftPanel },
      rightPanel: { ...state.regions.rightPanel },
      bottomPanel: { ...state.regions.bottomPanel },
      statusBar: { ...state.regions.statusBar },
    },
    ...(state.mergeColumns ? { mergeColumns: { ...state.mergeColumns } } : {}),
  };
}

export function getPresetLabel(preset: LayoutPreset): string {
  switch (preset) {
    case "side-by-side":
      return "Side-by-side";
    case "over-under":
      return "Over-under";
    case "focus-left":
      return "Focus left";
    case "focus-right":
      return "Focus right";
    case "merge-three-pane":
      return "Merge three-pane";
    case "merge-four-pane":
      return "Merge four-pane";
    case "review":
      return "Review";
  }
}
