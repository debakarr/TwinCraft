import { useEffect } from "react";
import {
  parseLocationSettingsLink,
  parseSettingsDeepLink,
} from "@/lib/settings";
import { useSettingsStore } from "@/stores/settingsStore";
import { activeSessionOf, useAppStore } from "@/stores/appStore";

/**
 * Wires Settings deep-link entry points (`twincraft://settings?section=...`,
 * `?settings=...`, `#settings/...`, or custom event `twincraft:deep-link`).
 *
 * Keyboard shortcut (`Cmd/Ctrl+,`) and desktop menu action (`open-settings`)
 * are routed through the Application Command System (`CommandRuntime` -> `settings.open`).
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

    window.addEventListener("hashchange", onHashChange);
    window.addEventListener("twincraft:deep-link", onCustomDeepLink);

    return () => {
      window.removeEventListener("hashchange", onHashChange);
      window.removeEventListener("twincraft:deep-link", onCustomDeepLink);
    };
  }, []);
}
