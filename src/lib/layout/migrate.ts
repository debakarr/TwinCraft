import {
  ALL_BOTTOM_TABS,
  ALL_LAYOUT_PRESETS,
  ALL_LAYOUT_REGIONS,
  createDefaultLayout,
  LAYOUT_BACKUP_KEY,
  LAYOUT_STORE_VERSION,
  SPLIT_RATIO_MAX,
  SPLIT_RATIO_MIN,
} from "./defaults";
import { clamp, normalizeMergeColumns } from "./geometry";
import type {
  BottomPanelTab,
  LayoutPreset,
  LayoutRegion,
  LayoutState,
  LayoutViewId,
  LayoutWarning,
  PersistedLayoutPayloadV1,
  PersistedLayoutState,
  RegionState,
  SessionLayoutOverride,
} from "./types";

const PRESET_SET = new Set<string>(ALL_LAYOUT_PRESETS);
const BOTTOM_TAB_SET = new Set<string>(ALL_BOTTOM_TABS);

const MAX_PERSISTED_SESSIONS = 100;

export function createEmptyPersistedLayout(): PersistedLayoutPayloadV1 {
  return {
    version: LAYOUT_STORE_VERSION,
    lastView: "home",
    byView: {},
    bySession: {},
  };
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function sanitizeRegion(raw: unknown, fallback: RegionState): { region: RegionState; changed: boolean } {
  if (!isRecord(raw)) {
    return { region: { ...fallback }, changed: raw !== undefined };
  }
  let changed = false;
  const visible = typeof raw.visible === "boolean" ? raw.visible : (changed = true, fallback.visible);
  const collapsed =
    typeof raw.collapsed === "boolean" ? raw.collapsed : (changed = true, fallback.collapsed);
  const min =
    typeof raw.min === "number" && Number.isFinite(raw.min) && raw.min >= 0
      ? raw.min
      : fallback.min;
  const max =
    typeof raw.max === "number" && Number.isFinite(raw.max) && raw.max >= min
      ? raw.max
      : fallback.max;
  const rawSize =
    typeof raw.size === "number" && Number.isFinite(raw.size)
      ? raw.size
      : (changed = true, fallback.size);
  const size = clamp(rawSize, min, max);
  if (size !== rawSize) changed = true;

  return {
    region: { visible, size, min, max, collapsed },
    changed,
  };
}

export function sanitizePersistedLayoutState(
  raw: unknown,
  view: LayoutViewId
): { state: PersistedLayoutState; hadInvalidFields: boolean } {
  const def = createDefaultLayout(view);
  const base: PersistedLayoutState = {
    view: def.view,
    preset: def.preset,
    presetPinned: def.presetPinned,
    regions: def.regions,
    splitRatio: def.splitRatio,
    ...(def.mergeOutputRatio !== undefined ? { mergeOutputRatio: def.mergeOutputRatio } : {}),
    ...(def.mergeColumns ? { mergeColumns: def.mergeColumns } : {}),
    bottomTab: def.bottomTab,
  };

  if (!isRecord(raw)) {
    return { state: base, hadInvalidFields: true };
  }

  let hadInvalidFields = false;

  const preset: LayoutPreset =
    typeof raw.preset === "string" && PRESET_SET.has(raw.preset)
      ? (raw.preset as LayoutPreset)
      : (raw.preset !== undefined && (hadInvalidFields = true), base.preset);

  const presetPinned =
    typeof raw.presetPinned === "boolean" ? raw.presetPinned : base.presetPinned;

  const rawRatio =
    typeof raw.splitRatio === "number" && Number.isFinite(raw.splitRatio)
      ? raw.splitRatio
      : (raw.splitRatio !== undefined && (hadInvalidFields = true), base.splitRatio);
  const splitRatio = clamp(rawRatio, SPLIT_RATIO_MIN, SPLIT_RATIO_MAX);
  if (splitRatio !== rawRatio) hadInvalidFields = true;

  const bottomTab: BottomPanelTab =
    typeof raw.bottomTab === "string" && BOTTOM_TAB_SET.has(raw.bottomTab)
      ? (raw.bottomTab as BottomPanelTab)
      : (raw.bottomTab !== undefined && (hadInvalidFields = true), base.bottomTab);

  const regions = { ...base.regions };
  if (isRecord(raw.regions)) {
    for (const regionKey of ALL_LAYOUT_REGIONS) {
      const { region, changed } = sanitizeRegion(raw.regions[regionKey], base.regions[regionKey]);
      regions[regionKey] = region;
      if (changed) hadInvalidFields = true;
    }
  } else if (raw.regions !== undefined) {
    hadInvalidFields = true;
  }

  let mergeOutputRatio = base.mergeOutputRatio;
  if (raw.mergeOutputRatio !== undefined) {
    if (typeof raw.mergeOutputRatio === "number" && Number.isFinite(raw.mergeOutputRatio)) {
      mergeOutputRatio = clamp(raw.mergeOutputRatio, SPLIT_RATIO_MIN, SPLIT_RATIO_MAX);
    } else {
      hadInvalidFields = true;
    }
  }

  let mergeColumns = base.mergeColumns;
  if (isRecord(raw.mergeColumns)) {
    mergeColumns = normalizeMergeColumns(
      {
        left: typeof raw.mergeColumns.left === "number" ? raw.mergeColumns.left : undefined,
        base: typeof raw.mergeColumns.base === "number" ? raw.mergeColumns.base : undefined,
        right: typeof raw.mergeColumns.right === "number" ? raw.mergeColumns.right : undefined,
        output: typeof raw.mergeColumns.output === "number" ? raw.mergeColumns.output : undefined,
      },
      preset !== "merge-three-pane"
    );
  } else if (raw.mergeColumns !== undefined) {
    hadInvalidFields = true;
  }

  const leftPanelTab = typeof raw.leftPanelTab === "string" ? raw.leftPanelTab : undefined;
  const rightPanelTab = typeof raw.rightPanelTab === "string" ? raw.rightPanelTab : undefined;

  return {
    state: {
      view,
      preset,
      presetPinned,
      regions,
      splitRatio,
      ...(mergeOutputRatio !== undefined ? { mergeOutputRatio } : {}),
      ...(mergeColumns ? { mergeColumns } : {}),
      bottomTab,
      ...(leftPanelTab ? { leftPanelTab } : {}),
      ...(rightPanelTab ? { rightPanelTab } : {}),
    },
    hadInvalidFields,
  };
}

function sanitizeSessionOverride(raw: unknown): SessionLayoutOverride | null {
  if (!isRecord(raw)) return null;
  const out: SessionLayoutOverride = {};
  if (typeof raw.preset === "string" && PRESET_SET.has(raw.preset)) {
    out.preset = raw.preset as LayoutPreset;
  }
  if (typeof raw.presetPinned === "boolean") {
    out.presetPinned = raw.presetPinned;
  }
  if (typeof raw.splitRatio === "number" && Number.isFinite(raw.splitRatio)) {
    out.splitRatio = clamp(raw.splitRatio, SPLIT_RATIO_MIN, SPLIT_RATIO_MAX);
  }
  if (typeof raw.mergeOutputRatio === "number" && Number.isFinite(raw.mergeOutputRatio)) {
    out.mergeOutputRatio = clamp(raw.mergeOutputRatio, SPLIT_RATIO_MIN, SPLIT_RATIO_MAX);
  }
  if (isRecord(raw.mergeColumns)) {
    out.mergeColumns = normalizeMergeColumns(
      {
        left: typeof raw.mergeColumns.left === "number" ? raw.mergeColumns.left : undefined,
        base: typeof raw.mergeColumns.base === "number" ? raw.mergeColumns.base : undefined,
        right: typeof raw.mergeColumns.right === "number" ? raw.mergeColumns.right : undefined,
        output: typeof raw.mergeColumns.output === "number" ? raw.mergeColumns.output : undefined,
      },
      out.preset !== "merge-three-pane"
    );
  }
  if (typeof raw.bottomTab === "string" && BOTTOM_TAB_SET.has(raw.bottomTab)) {
    out.bottomTab = raw.bottomTab as BottomPanelTab;
  }
  if (typeof raw.leftPanelTab === "string") out.leftPanelTab = raw.leftPanelTab;
  if (typeof raw.rightPanelTab === "string") out.rightPanelTab = raw.rightPanelTab;
  if (isRecord(raw.regions)) {
    const def = createDefaultLayout("text");
    const nextRegions: Partial<Record<LayoutRegion, RegionState>> = {};
    let hasRegion = false;
    for (const k of ALL_LAYOUT_REGIONS) {
      if (raw.regions[k] !== undefined) {
        nextRegions[k] = sanitizeRegion(raw.regions[k], def.regions[k]).region;
        hasRegion = true;
      }
    }
    if (hasRegion) {
      out.regions = nextRegions as Record<LayoutRegion, RegionState>;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export interface LayoutMigrationResult {
  data: PersistedLayoutPayloadV1;
  warnings: LayoutWarning[];
  failed: boolean;
}

/**
 * Migrate a persisted layout payload from legacy v0 (flat view map or partial object)
 * or v1 into a sanitized `PersistedLayoutPayloadV1`.
 * Never throws; returns defaults + warning on corrupt or unsupported payloads.
 */
export function migrateLayoutPayload(raw: unknown): LayoutMigrationResult {
  if (!isRecord(raw)) {
    return {
      data: createEmptyPersistedLayout(),
      warnings: [
        {
          code: "corrupt_payload",
          message: "Saved workspace layout was invalid and has been reset to defaults.",
        },
      ],
      failed: true,
    };
  }

  const version = typeof raw.version === "number" ? raw.version : 0;
  if (version > LAYOUT_STORE_VERSION) {
    return {
      data: createEmptyPersistedLayout(),
      warnings: [
        {
          code: "unsupported_version",
          message: `Saved workspace layout version ${version} is newer than supported v${LAYOUT_STORE_VERSION}; using defaults.`,
        },
      ],
      failed: true,
    };
  }

  const warnings: LayoutWarning[] = [];
  const data = createEmptyPersistedLayout();

  if (typeof raw.lastView === "string" && raw.lastView.length > 0 && raw.lastView.length <= 40) {
    data.lastView = raw.lastView as LayoutViewId;
  }

  // Legacy v0 format: `{ views: { text: { splitRatio: ... } } }` or `{ text: { ... } }`
  const rawByView = isRecord(raw.byView)
    ? raw.byView
    : isRecord(raw.views)
      ? raw.views
      : version === 0
        ? raw
        : null;

  let anySanitized = false;
  if (rawByView) {
    for (const [viewKey, val] of Object.entries(rawByView)) {
      if (
        viewKey === "version" ||
        viewKey === "lastView" ||
        viewKey === "byView" ||
        viewKey === "bySession" ||
        viewKey === "workspaceTemplates"
      ) {
        continue;
      }
      if (!isRecord(val)) continue;
      const { state, hadInvalidFields } = sanitizePersistedLayoutState(val, viewKey as LayoutViewId);
      data.byView[viewKey as LayoutViewId] = state;
      if (hadInvalidFields) anySanitized = true;
    }
  }

  if (isRecord(raw.bySession)) {
    const entries = Object.entries(raw.bySession).slice(-MAX_PERSISTED_SESSIONS);
    for (const [sessionId, val] of entries) {
      const sanitized = sanitizeSessionOverride(val);
      if (sanitized) {
        data.bySession[sessionId] = sanitized;
      } else if (val !== undefined) {
        anySanitized = true;
      }
    }
  }

  if (isRecord(raw.workspaceTemplates)) {
    const templates: Record<string, Partial<Record<LayoutViewId, PersistedLayoutState>>> = {};
    for (const [wsId, wsViews] of Object.entries(raw.workspaceTemplates)) {
      if (!isRecord(wsViews)) continue;
      const cleaned: Partial<Record<LayoutViewId, PersistedLayoutState>> = {};
      for (const [viewKey, vState] of Object.entries(wsViews)) {
        if (!isRecord(vState)) continue;
        cleaned[viewKey as LayoutViewId] = sanitizePersistedLayoutState(
          vState,
          viewKey as LayoutViewId
        ).state;
      }
      if (Object.keys(cleaned).length > 0) {
        templates[wsId] = cleaned;
      }
    }
    if (Object.keys(templates).length > 0) {
      data.workspaceTemplates = templates;
    }
  }

  if (anySanitized) {
    warnings.push({
      code: "sanitized_fields",
      message: "Some saved layout values were out of range and have been clamped to defaults.",
    });
  }

  return { data, warnings, failed: false };
}

/**
 * Parse and migrate raw JSON layout storage safely, backing up corrupt payloads
 * so boot is never blocked.
 */
export function safeLoadLayoutPayload(
  rawJson: string | null,
  writeBackup?: (key: string, value: string) => void
): LayoutMigrationResult {
  if (rawJson === null || rawJson.trim() === "") {
    return { data: createEmptyPersistedLayout(), warnings: [], failed: false };
  }
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    const result = migrateLayoutPayload(parsed);
    if (result.failed && writeBackup) {
      writeBackup(LAYOUT_BACKUP_KEY, rawJson);
    }
    return result;
  } catch {
    if (writeBackup) {
      writeBackup(LAYOUT_BACKUP_KEY, rawJson);
    }
    return {
      data: createEmptyPersistedLayout(),
      warnings: [
        {
          code: "corrupt_json",
          message:
            "Saved workspace layout was corrupted and backed up. Restored default layout.",
        },
      ],
      failed: true,
    };
  }
}

/**
 * Strip transient `focusMode` before persisting so users are never trapped in
 * a chrome-less window on relaunch.
 */
export function toPersistedLayoutState(state: LayoutState): PersistedLayoutState {
  const { focusMode: _focusMode, ...persisted } = state;
  void _focusMode;
  return persisted;
}
