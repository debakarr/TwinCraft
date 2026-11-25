/// <reference types="vite/client" />

/** Injected from package.json by vite.config.ts. */
declare const __APP_VERSION__: string;

type DesktopMenuAction = "find" | "goto" | "compare-clipboard";

interface DesktopBridge {
  platform: string;
  isDesktop: boolean;
  onMenuAction?: (cb: (action: DesktopMenuAction) => void) => () => void;
  getClipboardHistory?: () => Promise<string[]>;
}

interface Window {
  bcDesktop?: DesktopBridge;
}
