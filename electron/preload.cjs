// Sandboxed preload scripts must be CommonJS. Expose only minimal, typed IPC
// bridges (DesktopFsProvider, menu actions, clipboard history) — never expose
// Node `fs`, `path`, `child_process`, or raw `ipcRenderer`.
const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("twincraftDesktop", {
  platform: process.platform,
  isDesktop: true,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  },
  /** @param {(action: "find" | "goto" | "compare-clipboard" | "open-settings" | "toggle-focus-mode" | "reset-layout" | "new-comparison" | "compare-with" | "file-info") => void} cb */
  onMenuAction(cb) {
    /** @param {unknown} _event @param {"find" | "goto" | "compare-clipboard" | "open-settings" | "toggle-focus-mode" | "reset-layout" | "new-comparison" | "compare-with" | "file-info"} action */
    const listener = (_event, action) => cb(action);
    ipcRenderer.on("menu:action", listener);
    return () => {
      ipcRenderer.removeListener("menu:action", listener);
    };
  },
  /** @param {(payload: { commandId: string; args?: Record<string, unknown> }) => void} cb */
  onMenuCommand(cb) {
    /** @param {unknown} _event @param {{ commandId: string; args?: Record<string, unknown> }} payload */
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on("menu:command", listener);
    return () => {
      ipcRenderer.removeListener("menu:command", listener);
    };
  },
  /** @param {unknown} model */
  syncMenu(model) {
    ipcRenderer.send("menu:sync", model);
  },
  getLocale() {
    return ipcRenderer.invoke("i18n:getLocale");
  },
  /** @param {{ locale: string; direction: "ltr" | "rtl"; appName?: string; aboutDescription?: string }} payload */
  syncLocale(payload) {
    ipcRenderer.send("i18n:syncLocale", payload);
  },
  getClipboardHistory() {
    return ipcRenderer.invoke("clipboard:history");
  },
  fs: {
    pickFile: (title) => ipcRenderer.invoke("tc:fs:pickFile", { title }),
    pickFolder: (title) => ipcRenderer.invoke("tc:fs:pickFolder", { title }),
    pickSave: (opts) => ipcRenderer.invoke("tc:fs:pickSave", opts),
    request: (req) => ipcRenderer.invoke("tc:fs:request", req),
  },
  /**
   * OS launch requests (argv, Finder open, `twincraft://`, second instance). The
   * main process validates and registers paths; the renderer only gets opaque
   * root ids.
   */
  launch: {
    /** Pending requests that arrived before the UI mounted; also marks the UI ready. */
    drain: () => ipcRenderer.invoke("launch:drain"),
    /** @param {(payload: unknown) => void} cb */
    onRequest(cb) {
      const listener = (_event, payload) => cb(payload);
      ipcRenderer.on("launch:request", listener);
      return () => {
        ipcRenderer.removeListener("launch:request", listener);
      };
    },
    /** Resolve dropped `File` objects to registered roots. Non-OS-backed files are ignored. */
    async resolveDrop(files) {
      const paths = [];
      for (const file of Array.from(files ?? []).slice(0, 8)) {
        try {
          const p = webUtils.getPathForFile(file);
          if (typeof p === "string" && p) paths.push(p);
        } catch {
          // Not a real file.
        }
      }
      if (paths.length === 0) return null;
      return ipcRenderer.invoke("launch:drop", paths);
    },
  },
  integration: {
    getProtocolHandler: () => ipcRenderer.invoke("os:getProtocolHandler"),
    setProtocolHandler: (enabled) => ipcRenderer.invoke("os:setProtocolHandler", enabled === true),
  },
  report: {
    openSaved: (payload) => ipcRenderer.invoke("tc:report:openSaved", payload),
    printHtml: (html, title) => ipcRenderer.invoke("tc:report:printHtml", { html, title }),
  },
});
