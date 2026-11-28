/// <reference types="vite/client" />

/** Injected from package.json by vite.config.ts. */
declare const __APP_VERSION__: string;
/** Build date (YYYY-MM-DD), injected by vite.config.ts. */
declare const __BUILD_DATE__: string;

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
  versions?: { electron: string; chrome: string; node: string };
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
  launch?: {
    drain: () => Promise<import("./lib/launch").LaunchPayload[]>;
    onRequest: (cb: (payload: import("./lib/launch").LaunchPayload) => void) => () => void;
    resolveDrop: (files: FileList | File[]) => Promise<import("./lib/launch").LaunchPayload | null>;
  };
  integration?: {
    getProtocolHandler: () => Promise<boolean>;
    setProtocolHandler: (enabled: boolean) => Promise<boolean>;
  };
  report?: {
    openSaved?: (payload: { rootId: string; fileName: string }) => Promise<{ ok: boolean; error?: string }>;
    printHtml?: (html: string, title?: string) => Promise<{ ok: boolean; error?: string }>;
  };
}

interface Window {
  twincraftDesktop?: DesktopBridge;
}
