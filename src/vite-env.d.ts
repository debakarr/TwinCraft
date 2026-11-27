/// <reference types="vite/client" />

/** Injected from package.json by vite.config.ts. */
declare const __APP_VERSION__: string;

type DesktopMenuAction =
  | "find"
  | "goto"
  | "compare-clipboard"
  | "open-settings"
  | "toggle-focus-mode"
  | "reset-layout"
  | "new-comparison"
  | "compare-with"
  | "file-info";

interface DesktopBridge {
  platform: string;
  isDesktop: boolean;
  onMenuAction?: (cb: (action: DesktopMenuAction) => void) => () => void;
  onMenuCommand?: (
    cb: (payload: { commandId: string; args?: Record<string, unknown> }) => void
  ) => () => void;
  syncMenu?: (model: import("./lib/commands/types").MenuBarModel) => void;
  getLocale?: () => Promise<string>;
  syncLocale?: (payload: {
    locale: string;
    direction: "ltr" | "rtl";
    appName?: string;
    aboutDescription?: string;
  }) => void;
  getClipboardHistory?: () => Promise<string[]>;
  fs?: import("./lib/fs/types").DesktopFsBridge;
}

interface Window {
  bcDesktop?: DesktopBridge;
}
