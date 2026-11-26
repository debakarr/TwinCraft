import type { LayoutPreset, LayoutViewId } from "./types";

/**
 * Extension point for the Application Command System (#31).
 *
 * Declares typed workspace layout commands without implementing #31 itself so
 * menus, keybindings, toolbars, and the command palette can register them
 * directly once #31 lands.
 */
export type LayoutCommandId =
  | "layout.reset"
  | "layout.resetAll"
  | "layout.toggleFocusMode"
  | "layout.preset.sideBySide"
  | "layout.preset.overUnder"
  | "layout.preset.focusLeft"
  | "layout.preset.focusRight"
  | "layout.preset.mergeThreePane"
  | "layout.preset.mergeFourPane"
  | "layout.preset.review"
  | "layout.toggleLeftPanel"
  | "layout.toggleRightPanel"
  | "layout.toggleBottomPanel"
  | "layout.toggleStatusBar";

export interface LayoutCommandDescriptor {
  id: LayoutCommandId;
  label: string;
  category: "view";
  preset?: LayoutPreset;
  defaultShortcut?: string;
  /** Applicable view IDs; omit if available across all views. */
  views?: readonly LayoutViewId[];
}

export const LAYOUT_COMMAND_DESCRIPTORS: readonly LayoutCommandDescriptor[] = [
  {
    id: "layout.reset",
    label: "Reset Layout",
    category: "view",
  },
  {
    id: "layout.resetAll",
    label: "Reset All Layouts",
    category: "view",
  },
  {
    id: "layout.toggleFocusMode",
    label: "Toggle Focus Mode",
    category: "view",
    defaultShortcut: "Mod+Shift+Z",
  },
  {
    id: "layout.preset.sideBySide",
    label: "Layout: Side-by-side",
    category: "view",
    preset: "side-by-side",
    views: ["text", "folder"],
  },
  {
    id: "layout.preset.overUnder",
    label: "Layout: Over-under",
    category: "view",
    preset: "over-under",
    views: ["text", "folder"],
  },
  {
    id: "layout.preset.focusLeft",
    label: "Layout: Focus Left Pane",
    category: "view",
    preset: "focus-left",
    views: ["text", "folder"],
  },
  {
    id: "layout.preset.focusRight",
    label: "Layout: Focus Right Pane",
    category: "view",
    preset: "focus-right",
    views: ["text", "folder"],
  },
  {
    id: "layout.preset.mergeFourPane",
    label: "Layout: Merge Four-Pane",
    category: "view",
    preset: "merge-four-pane",
    views: ["merge"],
  },
  {
    id: "layout.preset.mergeThreePane",
    label: "Layout: Merge Three-Pane",
    category: "view",
    preset: "merge-three-pane",
    views: ["merge"],
  },
  {
    id: "layout.preset.review",
    label: "Layout: Merge Review",
    category: "view",
    preset: "review",
    views: ["merge"],
  },
  {
    id: "layout.toggleLeftPanel",
    label: "Toggle Left Panel",
    category: "view",
  },
  {
    id: "layout.toggleRightPanel",
    label: "Toggle Right Panel",
    category: "view",
  },
  {
    id: "layout.toggleBottomPanel",
    label: "Toggle Bottom Panel",
    category: "view",
  },
  {
    id: "layout.toggleStatusBar",
    label: "Toggle Status Bar",
    category: "view",
  },
] as const;

export interface LayoutCommandHandlers {
  resetLayout: (view: LayoutViewId, sessionId?: string) => void;
  resetAllLayouts: () => void;
  toggleFocusMode: (view: LayoutViewId) => void;
  setPreset: (view: LayoutViewId, preset: LayoutPreset, sessionId?: string) => void;
  toggleRegion: (
    view: LayoutViewId,
    region: "leftPanel" | "rightPanel" | "bottomPanel" | "statusBar",
    sessionId?: string
  ) => void;
}

export interface LayoutCommandContext {
  view: LayoutViewId;
  sessionId?: string;
}

export function executeLayoutCommand(
  id: LayoutCommandId,
  handlers: LayoutCommandHandlers,
  ctx: LayoutCommandContext
): void {
  switch (id) {
    case "layout.reset":
      handlers.resetLayout(ctx.view, ctx.sessionId);
      return;
    case "layout.resetAll":
      handlers.resetAllLayouts();
      return;
    case "layout.toggleFocusMode":
      handlers.toggleFocusMode(ctx.view);
      return;
    case "layout.preset.sideBySide":
      handlers.setPreset(ctx.view, "side-by-side", ctx.sessionId);
      return;
    case "layout.preset.overUnder":
      handlers.setPreset(ctx.view, "over-under", ctx.sessionId);
      return;
    case "layout.preset.focusLeft":
      handlers.setPreset(ctx.view, "focus-left", ctx.sessionId);
      return;
    case "layout.preset.focusRight":
      handlers.setPreset(ctx.view, "focus-right", ctx.sessionId);
      return;
    case "layout.preset.mergeThreePane":
      handlers.setPreset(ctx.view, "merge-three-pane", ctx.sessionId);
      return;
    case "layout.preset.mergeFourPane":
      handlers.setPreset(ctx.view, "merge-four-pane", ctx.sessionId);
      return;
    case "layout.preset.review":
      handlers.setPreset(ctx.view, "review", ctx.sessionId);
      return;
    case "layout.toggleLeftPanel":
      handlers.toggleRegion(ctx.view, "leftPanel", ctx.sessionId);
      return;
    case "layout.toggleRightPanel":
      handlers.toggleRegion(ctx.view, "rightPanel", ctx.sessionId);
      return;
    case "layout.toggleBottomPanel":
      handlers.toggleRegion(ctx.view, "bottomPanel", ctx.sessionId);
      return;
    case "layout.toggleStatusBar":
      handlers.toggleRegion(ctx.view, "statusBar", ctx.sessionId);
      return;
  }
}
