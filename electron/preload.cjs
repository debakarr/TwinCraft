// Sandboxed preload scripts must be CommonJS. Expose a minimal, safe API —
// the renderer keeps using the File System Access API directly (Electron is
// Chromium), so no privileged surface is needed here yet.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("bcDesktop", {
  platform: process.platform,
  isDesktop: true,
  /** @param {(action: "find" | "goto" | "compare-clipboard") => void} cb */
  onMenuAction(cb) {
    /** @param {unknown} _event @param {"find" | "goto" | "compare-clipboard"} action */
    const listener = (_event, action) => cb(action);
    ipcRenderer.on("menu:action", listener);
    return () => {
      ipcRenderer.removeListener("menu:action", listener);
    };
  },
  getClipboardHistory() {
    return ipcRenderer.invoke("clipboard:history");
  },
});
