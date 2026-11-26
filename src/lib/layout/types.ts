import type { ViewKind } from "@/lib/views/types";

export type LayoutRegion =
  | "commandBar"
  | "tabStrip"
  | "main"
  | "leftPanel"
  | "rightPanel"
  | "bottomPanel"
  | "statusBar";

export type LayoutPreset =
  | "side-by-side"
  | "over-under"
  | "focus-left"
  | "focus-right"
  | "merge-three-pane"
  | "merge-four-pane"
  | "review";

export type LayoutViewId = "home" | "text" | "merge" | "folder" | "settings" | ViewKind;

export type BottomPanelTab = "details" | "log" | "activity" | "problems";

export interface RegionState {
  visible: boolean;
  /** Pixels for side/bottom panels and tab strip, ratio for main splits. */
  size: number;
  min: number;
  max: number;
  collapsed: boolean;
}

export interface MergeColumnRatios {
  left: number;
  base: number;
  right: number;
  output: number;
}

export interface LayoutState {
  view: LayoutViewId;
  preset: LayoutPreset;
  /** True once the user explicitly chooses a preset (prevents auto narrow override). */
  presetPinned?: boolean;
  regions: Record<LayoutRegion, RegionState>;
  /** Main split ratio, 0.2–0.8. */
  splitRatio: number;
  /** Vertical split ratio between diff/review pane and merged output editor in merge view (0.2–0.8). */
  mergeOutputRatio?: number;
  /** Relative column ratios for merge panes. */
  mergeColumns?: MergeColumnRatios;
  /** Bottom panel active tab. */
  bottomTab: BottomPanelTab;
  /** Active tab IDs for optional side panels. */
  leftPanelTab?: string;
  rightPanelTab?: string;
  /** Focus mode hides chrome without changing the stored layout. */
  focusMode: boolean;
}

export type PersistedLayoutState = Omit<LayoutState, "focusMode">;

export type SessionLayoutOverride = Partial<Omit<PersistedLayoutState, "view">>;

export interface PersistedLayoutPayloadV1 {
  version: 1;
  lastView: LayoutViewId;
  byView: Partial<Record<LayoutViewId, PersistedLayoutState>>;
  bySession: Record<string, SessionLayoutOverride>;
  workspaceTemplates?: Record<string, Partial<Record<LayoutViewId, PersistedLayoutState>>>;
}

export interface ViewportBounds {
  width: number;
  height: number;
}

export type LayoutWarningCode =
  | "corrupt_json"
  | "corrupt_payload"
  | "unsupported_version"
  | "sanitized_fields";

export interface LayoutWarning {
  code: LayoutWarningCode;
  message: string;
}

export interface PanelTabItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  badge?: string | number;
  disabled?: boolean;
  content: React.ReactNode;
}

export interface PanelSlotConfig {
  title: string;
  ariaLabel?: string;
  tabs: readonly PanelTabItem[];
  activeTabId?: string;
  onTabChange?: (tabId: string) => void;
  /** Optional external control of visibility; when omitted, driven by layoutStore. */
  open?: boolean;
  onClose?: () => void;
  allowMaximize?: boolean;
}
