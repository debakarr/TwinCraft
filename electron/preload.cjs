// Sandboxed preload scripts must be CommonJS. Expose only minimal, typed IPC
// bridges (DesktopFsProvider, menu actions, clipboard history) — never expose
// Node `fs`, `path`, `child_process`, or raw `ipcRenderer`.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("bcDesktop", {
  platform: process.platform,
  isDesktop: true,
  /** @param {(action: "find" | "goto" | "compare-clipboard" | "open-settings") => void} cb */
  onMenuAction(cb) {
    /** @param {unknown} _event @param {"find" | "goto" | "compare-clipboard" | "open-settings"} action */
    const listener = (_event, action) => cb(action);
    ipcRenderer.on("menu:action", listener);
    return () => {
      ipcRenderer.removeListener("menu:action", listener);
    };
  },
  getClipboardHistory() {
    return ipcRenderer.invoke("clipboard:history");
  },
  fs: {
    pickFile: (title) => ipcRenderer.invoke("bc:fs:pickFile", { title }),
    pickFolder: (title) => ipcRenderer.invoke("bc:fs:pickFolder", { title }),
    request: (req) => ipcRenderer.invoke("bc:fs:request", req),
  },
  convert: {
    run: (req) => ipcRenderer.invoke("bc:convert:run", req),
  },
});
