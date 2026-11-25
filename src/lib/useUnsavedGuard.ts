import { useCallback, useEffect } from "react";
import { useSettingsStore } from "@/stores/settingsStore";

/**
 * Protects in-memory edits (copied lines, resolved conflicts) from being
 * silently discarded by a recompare, a navigation, or closing the window.
 *
 * Respects the `tabs.confirmCloseDirty` setting (default `true`).
 */
export function useUnsavedGuard(dirty: boolean): () => boolean {
  useEffect(() => {
    if (!dirty) return;
    if (!useSettingsStore.getState().get<boolean>("tabs.confirmCloseDirty")) {
      return;
    }
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // Legacy browsers (and Electron) need returnValue set.
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  return useCallback(() => {
    if (!dirty) return true;
    if (!useSettingsStore.getState().get<boolean>("tabs.confirmCloseDirty")) {
      return true;
    }
    return window.confirm("You have unsaved changes. Discard them?");
  }, [dirty]);
}
