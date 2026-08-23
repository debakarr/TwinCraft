// Sandboxed preload scripts must be CommonJS. Expose a minimal, safe API —
// the renderer keeps using the File System Access API directly (Electron is
// Chromium), so no privileged surface is needed here yet.
const { contextBridge } = require("electron");

contextBridge.exposeInMainWorld("bcDesktop", {
  platform: process.platform,
  isDesktop: true,
});
