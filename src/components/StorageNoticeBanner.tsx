import { TriangleAlert, X } from "lucide-react";
import { useAppStore } from "@/stores/appStore";

export function StorageNoticeBanner() {
  const quotaError = useAppStore((s) => s.storageHealth.quotaError);
  const migrationNotice = useAppStore((s) => s.storageHealth.migrationNotice);
  const clearStorageNotices = useAppStore((s) => s.clearStorageNotices);

  const message = quotaError ?? migrationNotice;
  if (!message) return null;

  return (
    <div
      role="alert"
      data-testid="storage-notice-banner"
      className="flex items-center gap-2 border-b border-amber-300 bg-amber-50 px-3 py-1.5 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/70 dark:text-amber-200"
    >
      <TriangleAlert size={14} className="shrink-0" />
      <span className="flex-1">{message}</span>
      <button
        type="button"
        onClick={clearStorageNotices}
        aria-label="Dismiss notice"
        className="rounded p-0.5 hover:bg-amber-200/60 dark:hover:bg-amber-900/60"
      >
        <X size={13} />
      </button>
    </div>
  );
}
