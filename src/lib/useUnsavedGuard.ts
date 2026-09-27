import { useCallback, useEffect } from "react";

/**
 * Protects in-memory edits (copied lines, resolved conflicts) from being
 * silently discarded by a recompare, a navigation, or closing the window.
 *
 * Returns `confirmDiscard()`: call it before any action that would throw
 * the edits away; it resolves to true when there is nothing to lose or the
 * user agrees to lose it.
 */
export function useUnsavedGuard(dirty: boolean): () => boolean {
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // Legacy browsers (and Electron) need returnValue set.
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  return useCallback(
    () => !dirty || window.confirm("You have unsaved changes. Discard them?"),
    [dirty]
  );
}
