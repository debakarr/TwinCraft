/**
 * Runtime-only registry of per-tab save handlers for the dirty-tab close
 * dialog. Kept outside the Zustand store so functions are never placed in
 * session records or persisted state.
 */
type TabSaveHandler = () => Promise<boolean>;

const handlers = new Map<string, TabSaveHandler>();

export function registerTabSaveHandler(tabId: string, fn: TabSaveHandler): () => void {
  handlers.set(tabId, fn);
  return () => {
    if (handlers.get(tabId) === fn) {
      handlers.delete(tabId);
    }
  };
}

export function getTabSaveHandler(tabId: string): TabSaveHandler | undefined {
  return handlers.get(tabId);
}
