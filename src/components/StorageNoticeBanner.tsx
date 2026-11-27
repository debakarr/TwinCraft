import { TriangleAlert, X } from "lucide-react";
import { t } from "@/lib/settings";
import { useT } from "@/lib/i18n";
import { useAppStore } from "@/stores/appStore";
import { useLayoutStore } from "@/stores/layoutStore";
import { useSettingsStore } from "@/stores/settingsStore";

export function StorageNoticeBanner() {
  const tr = useT();
  const quotaError = useAppStore((s) => s.storageHealth.quotaError);
  const migrationNotice = useAppStore((s) => s.storageHealth.migrationNotice);
  const clearStorageNotices = useAppStore((s) => s.clearStorageNotices);

  const settingsWarnings = useSettingsStore((s) => s.warnings);
  const settingsQuotaError = useSettingsStore((s) => s.quotaError);
  const dismissSettingsWarnings = useSettingsStore((s) => s.dismissWarnings);
  const openSettings = useSettingsStore((s) => s.openSettings);

  const layoutWarnings = useLayoutStore((s) => s.warnings);
  const layoutQuotaError = useLayoutStore((s) => s.quotaError);
  const dismissLayoutWarnings = useLayoutStore((s) => s.dismissWarnings);

  const settingsMessage =
    settingsQuotaError ??
    (settingsWarnings.length > 0
      ? t(
          settingsWarnings[0].messageKey,
          settingsWarnings[0].detail ?? tr("storageNotice.settingsWarningFallback"),
          {
            settingId: settingsWarnings[0].settingId ?? "",
          }
        )
      : null);

  const layoutMessage =
    layoutQuotaError ?? (layoutWarnings.length > 0 ? layoutWarnings[0].message : null);

  const message = quotaError ?? migrationNotice ?? settingsMessage ?? layoutMessage;
  const isSettingsNotice = !quotaError && !migrationNotice && Boolean(settingsMessage);
  const isLayoutNotice =
    !quotaError && !migrationNotice && !settingsMessage && Boolean(layoutMessage);
  if (!message) return null;

  return (
    <div
      role="alert"
      data-testid="storage-notice-banner"
      className="flex items-center gap-2 border-b border-amber-300 bg-amber-50 px-3 py-1.5 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/70 dark:text-amber-200"
    >
      <TriangleAlert size={14} className="shrink-0" />
      <span className="flex-1">{message}</span>
      {isSettingsNotice && (
        <button
          type="button"
          onClick={() => openSettings({ section: "privacy-storage" })}
          className="rounded border border-amber-500/40 px-2 py-0.5 text-xs font-medium hover:bg-amber-200/60 dark:hover:bg-amber-900/60"
        >
          {tr("common.action.openSettings")}
        </button>
      )}
      <button
        type="button"
        onClick={() => {
          if (isSettingsNotice) dismissSettingsWarnings();
          else if (isLayoutNotice) dismissLayoutWarnings();
          else clearStorageNotices();
        }}
        aria-label={tr("storageNotice.dismissAria")}
        className="rounded p-0.5 hover:bg-amber-200/60 dark:hover:bg-amber-900/60"
      >
        <X size={13} />
      </button>
    </div>
  );
}
