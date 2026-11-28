import { useEffect, useState } from "react";
import { Save, Trash2 } from "lucide-react";
import { deriveSessionName, getTabSaveHandler } from "@/lib/sessions";
import { activeSessionOf, useAppStore } from "@/stores/appStore";
import { useT } from "@/lib/i18n";

export function DirtyCloseDialog() {
  const tr = useT();
  const pending = useAppStore((s) => s.pendingDirtyClose);
  const tabs = useAppStore((s) => s.tabs);
  const sessions = useAppStore((s) => s.sessions);
  const confirmDiscardClose = useAppStore((s) => s.confirmDiscardClose);
  const cancelDirtyClose = useAppStore((s) => s.cancelDirtyClose);
  const forceCloseTabs = useAppStore((s) => s.forceCloseTabs);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    setSaveError(null);
    setSaving(false);
  }, [pending]);

  useEffect(() => {
    if (!pending) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        cancelDirtyClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pending, cancelDirtyClose]);

  if (!pending) return null;

  const dirtyTabs = pending.dirtyTabIds
    .map((id) => tabs.find((t) => t.id === id))
    .filter((t): t is NonNullable<typeof t> => Boolean(t));

  const titleOf = (t: (typeof dirtyTabs)[number]) => {
    const linked = sessions.find((s) => s.id === t.sessionId);
    const desc = t.navigation ? activeSessionOf(t.navigation) : null;
    return linked?.name ?? t.title ?? (desc ? deriveSessionName(desc) : tr("dirtyClose.untitled"));
  };

  const isBulk = dirtyTabs.length > 1;
  const singleSaveHandler =
    !isBulk && dirtyTabs.length === 1 ? getTabSaveHandler(dirtyTabs[0].id) : undefined;

  const handleSaveAndClose = async () => {
    if (!singleSaveHandler) return;
    setSaving(true);
    setSaveError(null);
    try {
      const ok = await singleSaveHandler();
      if (ok) {
        forceCloseTabs(pending.tabIds);
      }
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="dirty-close-title"
        data-testid="dirty-close-dialog"
        className="w-full max-w-md rounded-xl border border-bc-border bg-bc-panel p-5 text-bc-text shadow-2xl"
      >
        <h2 id="dirty-close-title" className="text-base font-semibold">
          {tr("dirtyClose.title")}
        </h2>
        <p className="mt-1.5 text-sm text-bc-text-muted">
          {isBulk
            ? tr("dirtyClose.bulkMessage", { count: dirtyTabs.length })
            : tr("dirtyClose.singleMessage", {
                name: dirtyTabs[0] ? titleOf(dirtyTabs[0]) : tr("dirtyClose.thisTab"),
              })}
        </p>

        {isBulk && (
          <ul className="mt-3 max-h-36 list-disc space-y-1 overflow-auto rounded-md border border-bc-border bg-bc-bg/60 py-2 pl-7 pr-3 text-xs">
            {dirtyTabs.map((t) => (
              <li key={t.id} className="truncate font-medium">
                {titleOf(t)}
              </li>
            ))}
          </ul>
        )}

        {saveError && (
          <p role="alert" className="mt-3 text-xs text-bc-diff">
            {saveError}
          </p>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={cancelDirtyClose}
            disabled={saving}
            className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-sm"
          >
            {tr("common.action.cancel")}
          </button>
          <button
            type="button"
            onClick={confirmDiscardClose}
            disabled={saving}
            className="inline-flex items-center gap-1.5 rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50"
          >
            <Trash2 size={14} /> {isBulk ? tr("dirtyClose.discardAll") : tr("dirtyClose.discard")}
          </button>
          {singleSaveHandler && (
            <button
              type="button"
              onClick={handleSaveAndClose}
              disabled={saving}
              className="btn-primary inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
            >
              <Save size={14} /> {saving ? tr("dirtyClose.saving") : tr("dirtyClose.save")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
