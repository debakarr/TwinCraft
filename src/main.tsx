import "./bootMigration";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./index.css";
import "@/lib/fs";
import { pruneFileStore, rehydrateFileStore } from "@/lib/fileStore";
import { requestPersistentStorage } from "@/lib/sessions";
import {
  attachPersistenceLifecycle,
  referencedFileKeys,
  useAppStore,
} from "@/stores/appStore";
import { attachSettingsLifecycle } from "@/stores/settingsStore";
import { attachAppStoreSettingsBridge } from "@/stores/settingsBridge";
import { attachLayoutLifecycle } from "@/stores/layoutStore";
import { attachFeedbackIntegrations } from "@/lib/feedback";
import { attachOsIntegrationBridge } from "@/stores/osIntegrationBridge";
import { attachFormatSettingsBridge } from "@/stores/formatsBridge";
import { t } from "@/lib/i18n";

const rootEl = document.getElementById("root") as HTMLElement;

// Ensure debounced store writes flush before reload/hide.
attachPersistenceLifecycle();
attachSettingsLifecycle();
attachAppStoreSettingsBridge();
attachLayoutLifecycle();
attachFeedbackIntegrations();
attachFormatSettingsBridge();
attachOsIntegrationBridge();

// Request persistent storage once and surface the result in Settings.
void requestPersistentStorage().then((granted) => {
  useAppStore.getState().setStoragePersisted(granted);
});

// Avoid a blank window while IndexedDB restores previously picked files.
// Without this gate the views mount first, see an empty store, and report
// "Not loaded in this session" for files that are actually restorable.
rootEl.innerHTML =
  `<div style="display:flex;height:100%;align-items:center;justify-content:center;` +
  `font:14px system-ui,sans-serif;color:#6b7280">${t("app.restoringSession")}</div>`;

void rehydrateFileStore()
  // Reclaim browser storage held by picks nothing can reach anymore.
  .then(() => pruneFileStore(referencedFileKeys(useAppStore.getState())))
  .catch(() => {})
  .finally(() => {
    rootEl.innerHTML = "";
    ReactDOM.createRoot(rootEl).render(
      <React.StrictMode>
        <App />
      </React.StrictMode>
    );
  });
