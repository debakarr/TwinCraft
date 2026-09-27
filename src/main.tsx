import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./index.css";
import { pruneFileStore, rehydrateFileStore } from "@/lib/fileStore";
import { referencedFileKeys, useAppStore } from "@/stores/appStore";

const rootEl = document.getElementById("root") as HTMLElement;

// Avoid a blank window while IndexedDB restores previously picked files.
// Without this gate the views mount first, see an empty store, and report
// "Not loaded in this session" for files that are actually restorable.
rootEl.innerHTML =
  '<div style="display:flex;height:100%;align-items:center;justify-content:center;' +
  'font:14px system-ui,sans-serif;color:#6b7280">Restoring session…</div>';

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
