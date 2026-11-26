import { useEffect } from "react";
import { parseCompareDeepLink, pathToInputRef } from "@/lib/compare";
import { activeSessionOf, useAppStore } from "@/stores/appStore";
import { useLauncherStore } from "@/stores/launcherStore";
import { useSettingsStore } from "@/stores/settingsStore";

function parseLocationCompareQuery(search: string): ReturnType<typeof parseCompareDeepLink> {
  if (!search) return null;
  const params = new URLSearchParams(search);
  const hasCompare = params.get("compare") === "1" || params.get("compare") === "true";
  const left = params.get("left");
  const right = params.get("right");
  const base = params.get("base");
  if (!hasCompare && !left && !right) return null;
  const qs = new URLSearchParams();
  if (left) qs.set("left", left);
  if (right) qs.set("right", right);
  if (base) qs.set("base", base);
  const mode = params.get("mode");
  if (mode) qs.set("mode", mode);
  const format = params.get("format");
  if (format) qs.set("format", format);
  const openIn = params.get("openIn");
  if (openIn) qs.set("openIn", openIn);
  return parseCompareDeepLink(`diverge://compare?${qs.toString()}`);
}

function openActiveSessionFileInfo(): void {
  const active = activeSessionOf(useAppStore.getState().navigation);
  if (!active) return;
  const left = active.inputs.left?.path ?? null;
  const right = active.inputs.right?.path ?? null;
  if (!left && !right) return;
  useLauncherStore.getState().openFileInfo(left, right);
}

/**
 * Wires global Compare Dialog and File Info entry points:
 * - `Mod+N`: Open Compare Dialog
 * - `Mod+I`: Open File Info Inspector for active comparison inputs
 * - Desktop menu actions (`new-comparison`, `compare-with`, `file-info`)
 * - Deep links (`diverge://compare?...` via `diverge:deep-link` event or `?compare=1&...`)
 */
export function useLauncherEntryPoints(): void {
  useEffect(() => {
    const handleDeepLinkUrl = (rawUrl: string) => {
      const req = parseCompareDeepLink(rawUrl);
      if (!req) return;
      useLauncherStore.getState().openCompareDialog(req);
    };

    const initialReq = parseLocationCompareQuery(window.location.search);
    if (initialReq) {
      useLauncherStore.getState().openCompareDialog(initialReq);
    }

    const onCustomDeepLink = (ev: Event) => {
      const detail = (ev as CustomEvent<{ url?: string }>).detail;
      if (typeof detail?.url === "string") {
        handleDeepLinkUrl(detail.url);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const isMod = e.metaKey || e.ctrlKey;
      if (!isMod || e.altKey || e.shiftKey) return;

      const key = e.key.toLowerCase();
      if (key === "n") {
        if (useSettingsStore.getState().dialogOpen) return;
        e.preventDefault();
        useLauncherStore.getState().openCompareDialog();
        return;
      }

      if (key === "i") {
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.isContentEditable)
        ) {
          return;
        }
        if (useSettingsStore.getState().dialogOpen || useLauncherStore.getState().compareOpen) {
          return;
        }
        const active = activeSessionOf(useAppStore.getState().navigation);
        if (!active) return;
        e.preventDefault();
        openActiveSessionFileInfo();
      }
    };

    const offMenu = window.bcDesktop?.onMenuAction?.((action) => {
      if (action === "new-comparison") {
        useLauncherStore.getState().openCompareDialog();
      } else if (action === "compare-with") {
        const active = activeSessionOf(useAppStore.getState().navigation);
        const leftPath = active?.inputs.left?.path;
        useLauncherStore.getState().openCompareDialog(
          leftPath ? { left: pathToInputRef(leftPath) } : undefined
        );
      } else if (action === "file-info") {
        openActiveSessionFileInfo();
      }
    });

    window.addEventListener("diverge:deep-link", onCustomDeepLink);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      offMenu?.();
      window.removeEventListener("diverge:deep-link", onCustomDeepLink);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);
}
