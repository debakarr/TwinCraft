/// <reference types="vite/client" />

/** Injected from package.json by vite.config.ts. */
declare const __APP_VERSION__: string;

type DesktopMenuAction = "find" | "goto" | "compare-clipboard" | "open-settings";

interface DesktopBridge {
  platform: string;
  isDesktop: boolean;
  onMenuAction?: (cb: (action: DesktopMenuAction) => void) => () => void;
  getClipboardHistory?: () => Promise<string[]>;
  fs?: import("./lib/fs/types").DesktopFsBridge;
  convert?: {
    run: (
      req: import("./lib/convert/types").ExternalConverterRunRequest
    ) => Promise<import("./lib/convert/types").ExternalConverterRunResult>;
  };
}

interface Window {
  bcDesktop?: DesktopBridge;
}
