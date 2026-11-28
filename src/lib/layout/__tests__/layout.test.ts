import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  applyLayoutPreset,
  applyRubberBand,
  clamp,
  clampLayoutToViewport,
  computeSplitterDelta,
  createDefaultLayout,
  executeLayoutCommand,
  FOCUS_LEFT_RATIO,
  FOCUS_RIGHT_RATIO,
  getEffectivePreset,
  getEffectiveSplitRatio,
  getResponsiveMode,
  LAYOUT_BACKUP_KEY,
  LAYOUT_COMMAND_DESCRIPTORS,
  LAYOUT_STORAGE_KEY,
  LAYOUT_STORE_VERSION,
  migrateLayoutPayload,
  normalizeMergeColumns,
  pxToRatio,
  ratioToPx,
  safeLoadLayoutPayload,
  SIDE_PANEL_DEFAULT,
  SIDE_PANEL_MAX,
  SIDE_PANEL_MIN,
  snapSplitRatio,
  SPLIT_RATIO_DEFAULT,
  SPLIT_RATIO_MAX,
  SPLIT_RATIO_MIN,
  stepSplitterValue,
  toPersistedLayoutState,
} from "@/lib/layout";
import {
  flushLayoutPersistence,
  getLayoutCommandHandlers,
  resetAllLayouts,
  resetLayout,
  resolveViewLayout,
  useLayoutStore,
} from "@/stores/layoutStore";
import {
  clampWindowBounds,
  parseWindowState,
  readWindowState,
  writeWindowState,
} from "../../../../electron/windowState.mjs";

describe("layout geometry & clamping", () => {
  it("clamps numeric values and handles non-finite inputs", () => {
    expect(clamp(0.5, 0.2, 0.8)).toBe(0.5);
    expect(clamp(0.05, 0.2, 0.8)).toBe(0.2);
    expect(clamp(0.95, 0.2, 0.8)).toBe(0.8);
    expect(clamp(Number.NaN, 0.2, 0.8)).toBe(0.2);
  });

  it("converts ratio <-> px accounting for fixed center gutter", () => {
    expect(ratioToPx(0.5, 1044, 44)).toBe(500);
    expect(pxToRatio(500, 1044, 44)).toBe(0.5);
    expect(pxToRatio(250, 1044, 44)).toBe(0.25);
    expect(pxToRatio(100, 44, 44)).toBe(0.5);
  });

  it("computes pointer delta with RTL/right-edge inversion", () => {
    expect(computeSplitterDelta(100, "px", 1000, false)).toBe(100);
    expect(computeSplitterDelta(100, "px", 1000, true)).toBe(-100);
    expect(computeSplitterDelta(100, "ratio", 1044, false, 44)).toBeCloseTo(0.1, 6);
    expect(computeSplitterDelta(100, "ratio", 1044, true, 44)).toBeCloseTo(-0.1, 6);
  });

  it("applies rubber-band damping beyond bounds while passing through in-range values", () => {
    expect(applyRubberBand(0.5, 0.2, 0.8)).toBe(0.5);
    const below = applyRubberBand(0.0, 0.2, 0.8);
    expect(below).toBeLessThan(0.2);
    expect(below).toBeGreaterThan(0.15);
    const above = applyRubberBand(1.2, 0.2, 0.8);
    expect(above).toBeGreaterThan(0.8);
    expect(above).toBeLessThan(0.86);
  });

  it("snaps ratios at 25/50/75% and disables snapping when Alt is held", () => {
    expect(snapSplitRatio(0.495)).toEqual({ value: 0.5, snappedTo: 0.5 });
    expect(snapSplitRatio(0.258)).toEqual({ value: 0.25, snappedTo: 0.25 });
    expect(snapSplitRatio(0.742)).toEqual({ value: 0.75, snappedTo: 0.75 });
    expect(snapSplitRatio(0.61)).toEqual({ value: 0.61, snappedTo: null });
    expect(snapSplitRatio(0.495, undefined, undefined, true)).toEqual({
      value: 0.495,
      snappedTo: null,
    });
  });

  it("steps keyboard increments with Shift acceleration and RTL inversion", () => {
    expect(stepSplitterValue(280, 1, { unit: "px", min: 220, max: 480, shiftKey: false })).toBe(288);
    expect(stepSplitterValue(280, 1, { unit: "px", min: 220, max: 480, shiftKey: true })).toBe(312);
    expect(
      stepSplitterValue(280, 1, { unit: "px", min: 220, max: 480, shiftKey: false, inverted: true })
    ).toBe(272);
    expect(
      stepSplitterValue(0.5, 1, { unit: "ratio", min: 0.2, max: 0.8, shiftKey: false })
    ).toBe(0.51);
    expect(
      stepSplitterValue(0.5, 1, { unit: "ratio", min: 0.2, max: 0.8, shiftKey: true })
    ).toBe(0.55);
    expect(
      stepSplitterValue(0.5, 1, { unit: "ratio", min: 0.2, max: 0.8, shiftKey: false, inverted: true })
    ).toBe(0.49);
  });

  it("clamps a 4K-saved layout so laptop screens never get a 0 px main pane", () => {
    const fourK = createDefaultLayout("text");
    fourK.splitRatio = 0.99;
    fourK.regions.leftPanel.visible = true;
    fourK.regions.leftPanel.size = 480;
    fourK.regions.rightPanel.visible = true;
    fourK.regions.rightPanel.size = 480;
    fourK.regions.bottomPanel.visible = true;
    fourK.regions.bottomPanel.size = 900;

    const clamped = clampLayoutToViewport(fourK, { width: 960, height: 600 });
    expect(clamped.splitRatio).toBe(SPLIT_RATIO_MAX);
    expect(clamped.regions.leftPanel.size + clamped.regions.rightPanel.size).toBeLessThanOrEqual(
      960 - 240
    );
    expect(clamped.regions.bottomPanel.size).toBeLessThanOrEqual(300);
  });

  it("normalizes merge column ratios to sum to 1.0 in 4-pane and 3-pane modes", () => {
    const four = normalizeMergeColumns({ left: 0.5, base: 0.01, right: 0.5, output: 0.5 }, true);
    expect(four.base).toBeGreaterThanOrEqual(0.12);
    expect(four.left + four.base + four.right + four.output).toBeCloseTo(1, 3);

    const three = normalizeMergeColumns({ left: 0.4, base: 0.2, right: 0.4, output: 0.2 }, false);
    expect(three.base).toBe(0);
    expect(three.left + three.right + three.output).toBeCloseTo(1, 3);
  });
});

describe("presets and responsive resolution", () => {
  it("ships expected per-view defaults", () => {
    const text = createDefaultLayout("text");
    expect(text.preset).toBe("side-by-side");
    expect(text.splitRatio).toBe(SPLIT_RATIO_DEFAULT);

    const folder = createDefaultLayout("folder");
    expect(folder.preset).toBe("side-by-side");
    expect(folder.splitRatio).toBe(SPLIT_RATIO_DEFAULT);

    const merge = createDefaultLayout("merge");
    expect(merge.preset).toBe("merge-four-pane");
    expect(merge.mergeColumns?.base).toBeGreaterThan(0);

    const home = createDefaultLayout("home");
    expect(home.regions.rightPanel.visible).toBe(true);
    expect(home.regions.rightPanel.size).toBe(SIDE_PANEL_DEFAULT);
  });

  it("applies presets without destroying manual splitRatio", () => {
    const base = { ...createDefaultLayout("text"), splitRatio: 0.68 };
    const focusLeft = applyLayoutPreset(base, "focus-left");
    expect(focusLeft.splitRatio).toBe(0.68);
    expect(getEffectiveSplitRatio(focusLeft)).toBe(FOCUS_LEFT_RATIO);

    const focusRight = applyLayoutPreset(focusLeft, "focus-right");
    expect(focusRight.splitRatio).toBe(0.68);
    expect(getEffectiveSplitRatio(focusRight)).toBe(FOCUS_RIGHT_RATIO);

    const restored = applyLayoutPreset(focusRight, "side-by-side");
    expect(getEffectiveSplitRatio(restored)).toBe(0.68);
  });

  it("auto-switches text and folder to over-under below 900px unless preset is pinned", () => {
    expect(getResponsiveMode(1280)).toBe("normal");
    expect(getResponsiveMode(760)).toBe("narrow");
    expect(getResponsiveMode(480)).toBe("compact");

    const text = createDefaultLayout("text");
    const narrow = getEffectivePreset(text, 720);
    expect(narrow.preset).toBe("over-under");
    expect(narrow.autoSwitched).toBe(true);
    expect(narrow.reason).toContain("720");

    const pinned = applyLayoutPreset(text, "side-by-side");
    const pinnedNarrow = getEffectivePreset(pinned, 720);
    expect(pinnedNarrow.preset).toBe("side-by-side");
    expect(pinnedNarrow.autoSwitched).toBe(false);
  });
});

describe("persistence migration & corruption recovery", () => {
  it("migrates legacy v0 flat payloads into v1 and clamps invalid numbers", () => {
    const res = migrateLayoutPayload({
      text: { splitRatio: 0.95, preset: "over-under", bottomTab: "log" },
    });
    expect(res.failed).toBe(false);
    expect(res.data.version).toBe(LAYOUT_STORE_VERSION);
    expect(res.data.byView.text?.splitRatio).toBe(SPLIT_RATIO_MAX);
    expect(res.data.byView.text?.preset).toBe("over-under");
    expect(res.data.byView.text?.bottomTab).toBe("log");
    expect(res.warnings.some((w) => w.code === "sanitized_fields")).toBe(true);
  });

  it("backs up corrupt JSON and falls back cleanly without throwing", () => {
    const backups = new Map<string, string>();
    const res = safeLoadLayoutPayload("{not valid json", (k, v) => backups.set(k, v));
    expect(res.failed).toBe(true);
    expect(res.warnings[0]?.code).toBe("corrupt_json");
    expect(backups.get(LAYOUT_BACKUP_KEY)).toBe("{not valid json");
    expect(res.data.byView).toEqual({});
  });

  it("rejects newer unsupported schema versions safely", () => {
    const res = migrateLayoutPayload({ version: 99, byView: {} });
    expect(res.failed).toBe(true);
    expect(res.warnings[0]?.code).toBe("unsupported_version");
  });

  it("strips transient focusMode when serializing layout state", () => {
    const state = { ...createDefaultLayout("text"), focusMode: true };
    const persisted = toPersistedLayoutState(state);
    expect("focusMode" in persisted).toBe(false);
  });
});

describe("layoutStore & #31 command hooks", () => {
  beforeEach(() => {
    useLayoutStore.getState().resetAllLayouts();
    flushLayoutPersistence();
  });

  it("persists per-view and per-session splits without persisting focusMode", () => {
    const store = useLayoutStore.getState();
    store.setSplitRatio("text", 0.64, "sess-1");
    store.setFocusMode("text", true);
    flushLayoutPersistence();

    const resolved = resolveViewLayout(
      "text",
      useLayoutStore.getState().byView.text,
      useLayoutStore.getState().bySession["sess-1"],
      Boolean(useLayoutStore.getState().focusModeByView.text)
    );
    expect(resolved.splitRatio).toBe(0.64);
    expect(resolved.focusMode).toBe(true);

    // Reload from storage: splitRatio survives, focusMode resets to false.
    useLayoutStore.getState().rehydrateFromStorage();
    expect(useLayoutStore.getState().bySession["sess-1"]?.splitRatio).toBe(0.64);
    expect(useLayoutStore.getState().focusModeByView.text).toBeUndefined();
  });

  it("exposes resetLayout, resetAllLayouts, and executeLayoutCommand handlers", () => {
    expect(LAYOUT_COMMAND_DESCRIPTORS.some((d) => d.id === "layout.reset")).toBe(true);
    expect(LAYOUT_COMMAND_DESCRIPTORS.some((d) => d.id === "layout.resetAll")).toBe(true);

    const handlers = getLayoutCommandHandlers();
    executeLayoutCommand("layout.preset.overUnder", handlers, { view: "text", sessionId: "s2" });
    expect(useLayoutStore.getState().bySession.s2?.preset).toBe("over-under");

    executeLayoutCommand("layout.toggleFocusMode", handlers, { view: "text" });
    expect(useLayoutStore.getState().focusModeByView.text).toBe(true);

    resetLayout("text", "s2");
    expect(useLayoutStore.getState().bySession.s2).toBeUndefined();
    expect(useLayoutStore.getState().byView.text).toBeUndefined();
    expect(useLayoutStore.getState().focusModeByView.text).toBeUndefined();

    useLayoutStore.getState().setRegionState("home", "rightPanel", { size: SIDE_PANEL_MAX });
    useLayoutStore.getState().setSplitRatio("folder", SPLIT_RATIO_MIN);
    resetAllLayouts();
    expect(useLayoutStore.getState().byView).toEqual({});
    expect(useLayoutStore.getState().bySession).toEqual({});
    expect(LAYOUT_STORAGE_KEY).toBe("twincraft.layout");
  });

  it("clamps region bounds on setRegionState", () => {
    useLayoutStore.getState().setRegionState("home", "rightPanel", { size: 9999 });
    expect(useLayoutStore.getState().byView.home?.regions.rightPanel.size).toBe(SIDE_PANEL_MAX);
    useLayoutStore.getState().setRegionState("home", "rightPanel", { size: 10 });
    expect(useLayoutStore.getState().byView.home?.regions.rightPanel.size).toBe(SIDE_PANEL_MIN);
  });
});

describe("Electron windowState bounds persistence", () => {
  const primary = { id: 1, workArea: { x: 0, y: 0, width: 1440, height: 900 }, isPrimary: true };
  const external = { id: 2, workArea: { x: 1440, y: 0, width: 2560, height: 1440 }, isPrimary: false };

  it("restores bounds on the saved display and clamps oversized geometry", () => {
    const resolved = clampWindowBounds(
      {
        version: 1,
        x: 1600,
        y: 100,
        width: 1600,
        height: 1000,
        isMaximized: false,
        isFullScreen: false,
        displayId: 2,
      },
      [primary, external]
    );
    expect(resolved.displayId).toBe(2);
    expect(resolved.recentered).toBe(false);
    expect(resolved.x).toBe(1600);
    expect(resolved.width).toBe(1600);
  });

  it("recenters and clamps on primary display when saved display is disconnected", () => {
    const resolved = clampWindowBounds(
      {
        version: 1,
        x: 2000,
        y: 200,
        width: 2400,
        height: 1200,
        isMaximized: true,
        isFullScreen: false,
        displayId: 2,
      },
      [primary]
    );
    expect(resolved.displayId).toBe(1);
    expect(resolved.recentered).toBe(true);
    expect(resolved.width).toBe(1440);
    expect(resolved.height).toBe(900);
    expect(resolved.x).toBe(0);
    expect(resolved.y).toBe(0);
    expect(resolved.isMaximized).toBe(true);
  });

  it("reads/writes JSON safely and returns null on corrupt file", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "twincraft-winstate-"));
    try {
      const file = path.join(tmpDir, "window-state.json");
      writeWindowState(file, {
        version: 1,
        x: 50,
        y: 60,
        width: 1200,
        height: 750,
        isMaximized: false,
        isFullScreen: false,
        displayId: 1,
      });
      const loaded = readWindowState(file);
      expect(loaded?.width).toBe(1200);
      expect(loaded?.displayId).toBe(1);

      fs.writeFileSync(file, "{corrupt", "utf8");
      expect(readWindowState(file)).toBeNull();
      expect(parseWindowState(null)).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
