// Sandboxed preload scripts must be CommonJS. Expose only minimal, typed IPC
// bridges (DesktopFsProvider, menu actions, clipboard history) — never expose
// Node `fs`, `path`, `child_process`, or raw `ipcRenderer`.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("bcDesktop", {
  platform: process.platform,
  isDesktop: true,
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
    pickFile: (title) => ipcRenderer.invoke("bc:fs:pickFile", { title }),
    pickFolder: (title) => ipcRenderer.invoke("bc:fs:pickFolder", { title }),
    pickSave: (opts) => ipcRenderer.invoke("bc:fs:pickSave", opts),
    request: (req) => ipcRenderer.invoke("bc:fs:request", req),
  },
  report: {
    openSaved: (payload) => ipcRenderer.invoke("bc:report:openSaved", payload),
    printHtml: (html, title) => ipcRenderer.invoke("bc:report:printHtml", { html, title }),
  },
});
