import { useAppStore } from "@/stores/appStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { AppThemeSetting } from "@/lib/settings";
import type { ThemePreference } from "@/lib/sessions";

let attached = false;

function toAppTheme(theme: AppThemeSetting): ThemePreference {
  if (theme === "high-contrast") return "dark";
  return theme;
}

/**
 * Bidirectional sync bridge between the dedicated `settingsStore`
 * (`twincraft.settings`) and legacy `appStore` fields (`theme`, `fontSize`,
 * `autoRestore`) so existing views and tests stay in sync without duplicating
 * persistence.
 */
export function attachAppStoreSettingsBridge(): () => void {
  if (attached) return () => {};
  attached = true;

  let syncing = false;

  const pushSettingsToAppStore = () => {
    if (syncing) return;
    syncing = true;
    try {
      const s = useSettingsStore.getState();
      const app = useAppStore.getState();

      const theme = s.get<AppThemeSetting>("appearance.theme");
      const mappedTheme = toAppTheme(theme);
      if (app.theme !== mappedTheme) {
        app.setTheme(mappedTheme);
      }

      const fontSize = s.get<number>("appearance.fontSize");
      if (app.fontSize !== fontSize) {
        app.setFontSize(fontSize);
      }

      const autoRestore = s.get<boolean>("startup.restoreLastWorkspace");
      if (app.autoRestore !== autoRestore) {
        app.setAutoRestore(autoRestore);
      }
    } finally {
      syncing = false;
    }
  };

  // Initial sync from settingsStore -> appStore on boot
  pushSettingsToAppStore();

  const unsubSettings = useSettingsStore.subscribe((state, prev) => {
    if (state.global === prev.global && state.byView === prev.byView) return;
    pushSettingsToAppStore();
  });

  const unsubApp = useAppStore.subscribe((state, prev) => {
    if (syncing) return;
    const updates: Array<{ id: string; value: unknown }> = [];

    if (state.theme !== prev.theme) {
      const curTheme = useSettingsStore.getState().get<AppThemeSetting>("appearance.theme");
      if (toAppTheme(curTheme) !== state.theme) {
        updates.push({ id: "appearance.theme", value: state.theme });
      }
    }
    if (state.fontSize !== prev.fontSize) {
      const curFont = useSettingsStore.getState().get<number>("appearance.fontSize");
      if (curFont !== state.fontSize) {
        updates.push({ id: "appearance.fontSize", value: state.fontSize });
      }
    }
    if (state.autoRestore !== prev.autoRestore) {
      const curRestore = useSettingsStore
        .getState()
        .get<boolean>("startup.restoreLastWorkspace");
      if (curRestore !== state.autoRestore) {
        updates.push({ id: "startup.restoreLastWorkspace", value: state.autoRestore });
      }
    }

    if (updates.length > 0) {
      syncing = true;
      try {
        useSettingsStore.getState().setMany(updates);
      } finally {
        syncing = false;
      }
    }
  });

  return () => {
    unsubSettings();
    unsubApp();
    attached = false;
  };
}
