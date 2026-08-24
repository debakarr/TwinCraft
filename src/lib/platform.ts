/** True when running inside the Electron shell on macOS. */
export function isMac(): boolean {
  if (typeof window === "undefined") return false;
  // @ts-expect-error bcDesktop injected by Electron preload
  if (window.bcDesktop?.platform === "darwin") return true;
  return typeof navigator !== "undefined" && navigator.platform.toLowerCase().includes("mac");
}
