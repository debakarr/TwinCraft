/** True when running inside the Electron shell on macOS. */
export function isMac(): boolean {
  if (typeof window === "undefined") return false;
  if (window.twincraftDesktop?.platform === "darwin") return true;
  return typeof navigator !== "undefined" && navigator.platform.toLowerCase().includes("mac");
}
