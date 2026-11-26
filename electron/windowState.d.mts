export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DisplayInfo {
  id: number;
  workArea: Rect;
  isPrimary?: boolean;
}

export interface WindowBoundsState {
  version: 1;
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized: boolean;
  isFullScreen: boolean;
  displayId?: number;
}

export interface ResolvedWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  isMaximized: boolean;
  isFullScreen: boolean;
  displayId: number | undefined;
  recentered: boolean;
}

export declare const WINDOW_STATE_VERSION: 1;
export declare const DEFAULT_WINDOW_STATE: Readonly<WindowBoundsState>;
export declare function parseWindowState(raw: unknown): WindowBoundsState | null;
export declare function clampWindowBounds(
  saved: WindowBoundsState | null | undefined,
  displays: readonly DisplayInfo[],
  limits?: { minWidth?: number; minHeight?: number }
): ResolvedWindowBounds;
export declare function readWindowState(filePath: string): WindowBoundsState | null;
export declare function writeWindowState(filePath: string, state: WindowBoundsState): void;
