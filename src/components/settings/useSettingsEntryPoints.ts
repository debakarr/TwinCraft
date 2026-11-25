import { useEffect } from "react";
import {
  parseLocationSettingsLink,
  parseSettingsDeepLink,
} from "@/lib/settings";
import { useSettingsStore } from "@/stores/settingsStore";
import { activeSessionOf, useAppStore } from "@/stores/appStore";

function matchesShortcutChord(e: KeyboardEvent, chord: string): boolean {
  if (!chord) return false;
  const parts = chord.split("+").filter(Boolean);
  if (parts.length === 0) return false;
  const targetKey = parts[parts.length - 1].toLowerCase();
  const mods = new Set(parts.slice(0, -1));

  const needMod = mods.has("Mod");
  const needCtrl = mods.has("Ctrl");
  const needCmd = mods.has("Cmd") || mods.has("Meta");
  const needAlt = mods.has("Alt");
  const needShift = mods.has("Shift");

  if (needMod && !(e.metaKey || e.ctrlKey)) return false;
  if (!needMod && !needCtrl && !needCmd && (e.metaKey || e.ctrlKey)) return false;
  if (needCtrl && !e.ctrlKey) return false;
  if (needCmd && !e.metaKey) return false;
  if (needAlt !== e.altKey) return false;
  if (needShift !== e.shiftKey) return false;

  const actualKey = e.key === " " ? "space" : e.key.toLowerCase();
  return actualKey === targetKey;
}

/**
 * Wires all Settings entry points:
 * - Keyboard shortcut (`Cmd/Ctrl+,` or customized `commands.shortcutOpenSettings`)
 * - Desktop menu action (`open-settings`)
 * - Deep links (`diverge://settings?section=...`, `?settings=...`, `#settings/...`,
 *   or custom event `diverge:deep-link`)
 */
export function useSettingsEntryPoints(): void {
  useEffect(() => {
    const openFromDeepLink = (rawUrl: string) => {
      const parsed = parseSettingsDeepLink(rawUrl);
      if (!parsed.valid) return;
      const activeSess = activeSessionOf(useAppStore.getState().navigation);
      useSettingsStore.getState().openSettings({
        section: parsed.section,
        highlightId: parsed.settingId ?? null,
        view: activeSess?.view ?? null,
      });
    };

    const checkLocation = () => {
      const res = parseLocationSettingsLink(window.location.search, window.location.hash);
      if (res && res.valid) {
        const activeSess = activeSessionOf(useAppStore.getState().navigation);
        useSettingsStore.getState().openSettings({
          section: res.section,
          highlightId: res.settingId ?? null,
          view: activeSess?.view ?? null,
        });
      }
    };

    checkLocation();

    const onHashChange = () => checkLocation();
    const onCustomDeepLink = (ev: Event) => {
      const detail = (ev as CustomEvent<{ url?: string }>).detail;
      if (typeof detail?.url === "string") {
        openFromDeepLink(detail.url);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const st = useSettingsStore.getState();
      if (st.dialogOpen) return;
      const chord = st.get<string>("commands.shortcutOpenSettings");
      if (matchesShortcutChord(e, chord)) {
        e.preventDefault();
        const activeSess = activeSessionOf(useAppStore.getState().navigation);
        st.openSettings({ view: activeSess?.view ?? null });
      }
    };

    const offMenu = window.bcDesktop?.onMenuAction?.((action) => {
      if (action === "open-settings") {
        const activeSess = activeSessionOf(useAppStore.getState().navigation);
        useSettingsStore.getState().openSettings({ view: activeSess?.view ?? null });
      }
    });

    window.addEventListener("hashchange", onHashChange);
    window.addEventListener("diverge:deep-link", onCustomDeepLink);
    window.addEventListener("keydown", onKeyDown);

    return () => {
      offMenu?.();
      window.removeEventListener("hashchange", onHashChange);
      window.removeEventListener("diverge:deep-link", onCustomDeepLink);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);
}
