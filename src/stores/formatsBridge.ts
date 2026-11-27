import {
  BUILTIN_OVERRIDES_SETTING_ID,
  USER_FORMATS_SETTING_ID,
  attachFormatPersistence,
  loadFormatState,
  serializeFormatState,
} from "@/lib/formats/persistence";
import { useSettingsStore } from "@/stores/settingsStore";

let attached = false;

/**
 * Keeps the format registry and the `formats.*` settings in sync (#38): loads
 * stored formats once, writes registry edits back, and reloads when settings
 * change from elsewhere (import, reset).
 */
export function attachFormatSettingsBridge(): () => void {
  if (attached) return () => {};
  attached = true;
  const port = {
    get: (id: string) => useSettingsStore.getState().get(id),
    set: (id: string, value: string) => useSettingsStore.getState().set(id, value),
  };
  const detach = attachFormatPersistence(port);

  const reloadIfExternal = () => {
    const current = serializeFormatState();
    if (
      port.get(USER_FORMATS_SETTING_ID) === current.userFormatsJson &&
      port.get(BUILTIN_OVERRIDES_SETTING_ID) === current.builtinOverridesJson
    ) {
      return;
    }
    loadFormatState(port);
  };
  const unsubs = [USER_FORMATS_SETTING_ID, BUILTIN_OVERRIDES_SETTING_ID].map((id) =>
    useSettingsStore.getState().subscribeSetting(id, reloadIfExternal)
  );

  return () => {
    detach();
    for (const u of unsubs) u();
    attached = false;
  };
}
