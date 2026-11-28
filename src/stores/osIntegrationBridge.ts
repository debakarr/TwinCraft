import { useSettingsStore } from "@/stores/settingsStore";

const SETTING_ID = "startup.registerProtocol";
let attached = false;

/**
 * Desktop only: applies the `diverge://` protocol-handler setting to the OS
 * (#28). Registration is opt-in; the setting mirrors the actual OS state at
 * startup and is the only way it changes.
 */
export function attachOsIntegrationBridge(): void {
  const integration = window.divergeDesktop?.integration;
  if (attached || !integration) return;
  attached = true;

  void integration.getProtocolHandler().then((registered) => {
    if (useSettingsStore.getState().get(SETTING_ID) !== registered) {
      useSettingsStore.getState().set(SETTING_ID, registered);
    }
  });
  useSettingsStore.getState().subscribeSetting(SETTING_ID, (value) => {
    void integration.setProtocolHandler(value === true);
  });
}
