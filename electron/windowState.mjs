// @ts-check
import fs from "node:fs";
import path from "node:path";

/**
 * @typedef {Object} Rect
 * @property {number} x
 * @property {number} y
 * @property {number} width
 * @property {number} height
 */

/**
 * @typedef {Object} DisplayInfo
 * @property {number} id
 * @property {Rect} workArea
 * @property {boolean} [isPrimary]
 */

/**
 * @typedef {Object} WindowBoundsState
 * @property {1} version
 * @property {number} [x]
 * @property {number} [y]
 * @property {number} width
 * @property {number} height
 * @property {boolean} isMaximized
 * @property {boolean} isFullScreen
 * @property {number} [displayId]
 */

/**
 * @typedef {Object} ResolvedWindowBounds
 * @property {number} x
 * @property {number} y
 * @property {number} width
 * @property {number} height
 * @property {boolean} isMaximized
 * @property {boolean} isFullScreen
 * @property {number | undefined} displayId
 * @property {boolean} recentered
 */

export const WINDOW_STATE_VERSION = 1;

/** @type {Readonly<WindowBoundsState>} */
export const DEFAULT_WINDOW_STATE = Object.freeze({
  version: 1,
  width: 1280,
  height: 800,
  isMaximized: false,
  isFullScreen: false,
});

/**
 * @param {number} value
 * @param {number} min
 * @param {number} max
 */
function clampNum(value, min, max) {
  if (!Number.isFinite(value)) return min;
  if (max < min) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * @param {Rect} a
 * @param {Rect} b
 */
function intersectionArea(a, b) {
  const xOverlap = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const yOverlap = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return xOverlap * yOverlap;
}

/**
 * Sanitize raw persisted window state JSON into a valid WindowBoundsState or null.
 * @param {unknown} raw
 * @returns {WindowBoundsState | null}
 */
export function parseWindowState(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = /** @type {Record<string, unknown>} */ (raw);
  const width = typeof obj.width === "number" && Number.isFinite(obj.width) && obj.width > 0
    ? Math.round(obj.width)
    : DEFAULT_WINDOW_STATE.width;
  const height = typeof obj.height === "number" && Number.isFinite(obj.height) && obj.height > 0
    ? Math.round(obj.height)
    : DEFAULT_WINDOW_STATE.height;
  const x = typeof obj.x === "number" && Number.isFinite(obj.x) ? Math.round(obj.x) : undefined;
  const y = typeof obj.y === "number" && Number.isFinite(obj.y) ? Math.round(obj.y) : undefined;
  const displayId =
    typeof obj.displayId === "number" && Number.isFinite(obj.displayId)
      ? obj.displayId
      : undefined;
  const isMaximized = Boolean(obj.isMaximized);
  const isFullScreen = Boolean(obj.isFullScreen);
  return {
    version: 1,
    ...(x !== undefined ? { x } : {}),
    ...(y !== undefined ? { y } : {}),
    width,
    height,
    isMaximized,
    isFullScreen,
    ...(displayId !== undefined ? { displayId } : {}),
  };
}

/**
 * Clamp saved window bounds to an active display work area.
 * - Prefers the saved `displayId` if still connected.
 * - If `displayId` is missing or disconnected, checks if saved rect overlaps an active display
 *   only when `displayId` was not explicitly bound to a missing monitor; if the saved monitor
 *   is gone, centers on the primary display so the window is never stranded off-screen.
 * @param {WindowBoundsState | null | undefined} saved
 * @param {readonly DisplayInfo[]} displays
 * @param {{ minWidth?: number; minHeight?: number }} [limits]
 * @returns {ResolvedWindowBounds}
 */
export function clampWindowBounds(saved, displays, limits = {}) {
  const minWidth = limits.minWidth ?? 940;
  const minHeight = limits.minHeight ?? 600;

  const primary =
    displays.find((d) => d.isPrimary) ??
    displays[0] ?? {
      id: 0,
      workArea: { x: 0, y: 0, width: 1280, height: 800 },
      isPrimary: true,
    };

  const state = saved ?? DEFAULT_WINDOW_STATE;

  /** @type {DisplayInfo | undefined} */
  let targetDisplay;
  let recentered = false;

  if (state.displayId !== undefined) {
    targetDisplay = displays.find((d) => d.id === state.displayId);
    if (!targetDisplay) {
      // Saved display was disconnected: center on primary display.
      targetDisplay = primary;
      recentered = true;
    }
  } else if (state.x !== undefined && state.y !== undefined) {
    const savedRect = { x: state.x, y: state.y, width: state.width, height: state.height };
    let bestArea = 0;
    for (const d of displays) {
      const area = intersectionArea(savedRect, d.workArea);
      if (area > bestArea) {
        bestArea = area;
        targetDisplay = d;
      }
    }
    if (!targetDisplay) {
      targetDisplay = primary;
      recentered = true;
    }
  } else {
    targetDisplay = primary;
    recentered = true;
  }

  const area = targetDisplay.workArea;
  const effectiveMinW = Math.min(minWidth, area.width);
  const effectiveMinH = Math.min(minHeight, area.height);
  const width = clampNum(state.width, effectiveMinW, area.width);
  const height = clampNum(state.height, effectiveMinH, area.height);

  let x;
  let y;
  if (recentered || state.x === undefined || state.y === undefined) {
    x = area.x + Math.round((area.width - width) / 2);
    y = area.y + Math.round((area.height - height) / 2);
  } else {
    x = clampNum(state.x, area.x, area.x + area.width - width);
    y = clampNum(state.y, area.y, area.y + area.height - height);
  }

  return {
    x,
    y,
    width,
    height,
    isMaximized: state.isMaximized,
    isFullScreen: state.isFullScreen,
    displayId: targetDisplay.id,
    recentered,
  };
}

/**
 * Safely read persisted window bounds from disk. Returns null on missing or corrupt JSON.
 * @param {string} filePath
 * @returns {WindowBoundsState | null}
 */
export function readWindowState(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    return parseWindowState(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Persist window bounds to disk best-effort without throwing.
 * @param {string} filePath
 * @param {WindowBoundsState} state
 */
export function writeWindowState(filePath, state) {
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Best-effort persistence: never crash window close.
  }
}
