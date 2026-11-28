import { useRef, useState } from "react";
import { clsx } from "clsx";
import {
  Check,
  Copy,
  Download,
  HardDrive,
  RotateCcw,
  ShieldAlert,
  Upload,
} from "lucide-react";
import {
  EXPORT_GROUPS,
  previewSettingsImport,
  SETTINGS_STORAGE_KEY,
  t,
  type ExportGroup,
  type ImportPreview,
  type ImportReport,
} from "@/lib/settings";
import { useSettingsStore } from "@/stores/settingsStore";

export interface ImportExportPanelProps {
  onImported: () => void;
}

export function ImportExportPanel({ onImported }: ImportExportPanelProps) {
  const globalSettings = useSettingsStore((s) => s.global);
  const byViewSettings = useSettingsStore((s) => s.byView);
  const hasBackup = useSettingsStore((s) => s.hasBackup);
  const exportPackage = useSettingsStore((s) => s.exportPackage);
  const importPackage = useSettingsStore((s) => s.importPackage);
  const restoreBackup = useSettingsStore((s) => s.restoreBackup);

  const [selectedGroups, setSelectedGroups] = useState<Set<ExportGroup>>(
    () => new Set(EXPORT_GROUPS)
  );
  const [importMode, setImportMode] = useState<"merge" | "replace">("merge");
  const [rawImportText, setRawImportText] = useState("");
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [report, setReport] = useState<ImportReport | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);
  const [restoreMsg, setRestoreMsg] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const storageLocation =
    typeof window !== "undefined" && window.twincraftDesktop?.isDesktop
      ? `Electron localStorage (${SETTINGS_STORAGE_KEY})`
      : `Browser localStorage (${SETTINGS_STORAGE_KEY})`;

  const toggleGroup = (g: ExportGroup) => {
    setSelectedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(g)) next.delete(g);
      else next.add(g);
      return next;
    });
  };

  const handleExport = () => {
    const groups = Array.from(selectedGroups);
    const pkg = exportPackage(groups);
    const json = JSON.stringify(pkg, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "twincraft-settings.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  const runPreview = (text: string, mode: "merge" | "replace") => {
    setReport(null);
    if (!text.trim()) {
      setPreview(null);
      return;
    }
    const res = previewSettingsImport(
      text,
      { global: globalSettings, byView: byViewSettings },
      mode
    );
    setPreview(res);
  };

  const handleFileChange = (file: File | null) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === "string" ? reader.result : "";
      setRawImportText(text);
      runPreview(text, importMode);
    };
    reader.readAsText(file);
  };

  const handleApplyImport = () => {
    if (!preview || !preview.ok) return;
    const res = importPackage(rawImportText, importMode);
    setReport(res);
    if (res.ok) {
      setPreview(null);
      setRawImportText("");
      onImported();
    }
  };

  const handleCancelImport = () => {
    setPreview(null);
    setRawImportText("");
    setReport(null);
  };

  const handleCopyPath = async () => {
    try {
      await navigator.clipboard.writeText(storageLocation);
      setCopiedPath(true);
      setTimeout(() => setCopiedPath(false), 1800);
    } catch {
      // Clipboard unavailable in restricted context.
    }
  };

  const handleRestoreBackup = () => {
    const ok = restoreBackup();
    setRestoreMsg(ok ? "Settings restored from backup." : "No valid backup could be restored.");
    if (ok) onImported();
  };

  return (
    <div className="space-y-6" data-testid="settings-import-export-panel">
      {/* Export section */}
      <section className="rounded-lg border border-tc-border bg-tc-panel p-4">
        <h3 className="text-sm font-semibold text-tc-text">Export settings package</h3>
        <p className="mt-1 text-xs text-tc-text-muted">
          Choose which setting groups to include. Secrets, credentials, and file contents are never exported.
        </p>
        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
          {EXPORT_GROUPS.map((group) => (
            <label
              key={group}
              className="flex cursor-pointer items-center gap-2 rounded-md border border-tc-border bg-tc-bg px-2.5 py-1.5 text-xs text-tc-text"
            >
              <input
                type="checkbox"
                checked={selectedGroups.has(group)}
                onChange={() => toggleGroup(group)}
              />
              <span>{t(`settings.exportGroup.${group}`, group)}</span>
            </label>
          ))}
        </div>
        <div className="mt-3 flex items-center justify-between">
          <span className="text-[11px] text-tc-text-muted">
            {selectedGroups.size} of {EXPORT_GROUPS.length} groups selected
          </span>
          <button
            type="button"
            disabled={selectedGroups.size === 0}
            onClick={handleExport}
            data-testid="settings-export-btn"
            className="btn-primary inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium text-white"
          >
            <Download size={13} /> Export JSON
          </button>
        </div>
      </section>

      {/* Import section */}
      <section className="rounded-lg border border-tc-border bg-tc-panel p-4">
        <h3 className="text-sm font-semibold text-tc-text">Import settings package</h3>
        <p className="mt-1 text-xs text-tc-text-muted">
          Imported files are validated against the settings schema. A backup is saved automatically before applying.
        </p>

        <div className="mt-3 flex flex-wrap items-center gap-3">
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(e) => handleFileChange(e.target.files?.[0] ?? null)}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="toolbar-btn inline-flex items-center gap-1.5 rounded-md border border-tc-border px-3 py-1.5 text-xs font-medium text-tc-text"
          >
            <Upload size={13} /> Choose JSON file…
          </button>

          <div className="segmented" role="radiogroup" aria-label="Import mode">
            {(["merge", "replace"] as const).map((m) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={importMode === m}
                onClick={() => {
                  setImportMode(m);
                  if (rawImportText.trim()) runPreview(rawImportText, m);
                }}
                className={clsx(
                  "rounded-lg px-2.5 py-1 text-xs font-medium capitalize",
                  importMode === m
                    ? "bg-tc-panel text-tc-text shadow-sm ring-1 ring-tc-border"
                    : "text-tc-text-muted hover:text-tc-text"
                )}
              >
                {m}
              </button>
            ))}
          </div>
        </div>

        <textarea
          aria-label="Settings package JSON"
          data-testid="settings-import-textarea"
          value={rawImportText}
          onChange={(e) => {
            setRawImportText(e.target.value);
            runPreview(e.target.value, importMode);
          }}
          placeholder='Paste a twincraft-settings JSON package here…'
          rows={5}
          className="mt-3 w-full rounded-md border border-tc-border bg-tc-bg p-2.5 font-mono text-xs text-tc-text outline-none focus:border-tc-blue"
        />

        {preview && (
          <div
            data-testid="settings-import-preview"
            className="mt-3 rounded-md border border-tc-border bg-tc-bg p-3 text-xs"
          >
            {!preview.ok ? (
              <div role="alert" className="space-y-1 text-tc-diff">
                <div className="flex items-center gap-1.5 font-semibold">
                  <ShieldAlert size={14} /> Import validation failed
                </div>
                {preview.errors.map((err, i) => (
                  <p key={i}>
                    {t(err.messageKey)}
                    {err.detail ? ` (${err.detail})` : ""}
                  </p>
                ))}
              </div>
            ) : (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-tc-text">
                    Preview: {preview.changes.length} change(s),{" "}
                    {preview.changes.filter((c) => c.kind === "conflict").length} conflict(s)
                    {preview.warnings.length > 0 ? `, ${preview.warnings.length} warning(s)` : ""}
                  </span>
                </div>

                {preview.warnings.length > 0 && (
                  <div className="rounded border border-amber-400/50 bg-amber-500/10 p-2 text-amber-800 dark:text-amber-200">
                    {preview.warnings.map((w, i) => (
                      <div key={i}>
                        {t(w.messageKey, w.messageKey, {
                          settingId: w.settingId ?? "",
                        })}
                      </div>
                    ))}
                  </div>
                )}

                {preview.changes.length === 0 ? (
                  <p className="text-tc-text-muted">No settings would change.</p>
                ) : (
                  <ul className="max-h-40 space-y-1 overflow-auto font-mono text-[11px]">
                    {preview.changes.map((c, idx) => (
                      <li
                        key={`${c.view ?? "global"}:${c.id}:${idx}`}
                        className="flex items-center justify-between gap-2 rounded bg-tc-panel px-2 py-1"
                      >
                        <span className="truncate font-semibold text-tc-text">
                          {c.view ? `[${c.view}] ` : ""}
                          {c.id}
                        </span>
                        <span className="shrink-0 text-tc-text-muted">
                          {JSON.stringify(c.from)} → {JSON.stringify(c.to)} ({c.kind})
                        </span>
                      </li>
                    ))}
                  </ul>
                )}

                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    data-testid="settings-import-cancel-btn"
                    onClick={handleCancelImport}
                    className="toolbar-btn rounded-md border border-tc-border px-3 py-1 text-xs font-medium text-tc-text"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    data-testid="settings-import-apply-btn"
                    onClick={handleApplyImport}
                    className="btn-primary rounded-md px-3 py-1 text-xs font-medium text-white"
                  >
                    Apply import ({preview.changes.length})
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {report && (
          <div
            role="status"
            data-testid="settings-import-report"
            className={clsx(
              "mt-3 rounded-md border px-3 py-2 text-xs",
              report.ok
                ? "border-tc-equal/40 bg-tc-equal/10 text-tc-text"
                : "border-tc-diff/40 bg-tc-diff/10 text-tc-diff"
            )}
          >
            {report.ok
              ? `Applied ${report.appliedCount} setting change(s) (${report.conflictCount} conflict(s), ${report.skippedCount} skipped).`
              : "Import failed; previous settings were preserved."}
          </div>
        )}
      </section>

      {/* Storage location & backup */}
      <section className="rounded-lg border border-tc-border bg-tc-panel p-4">
        <div className="flex items-center gap-2">
          <HardDrive size={15} className="text-tc-text-muted" />
          <h3 className="text-sm font-semibold text-tc-text">Where settings are stored</h3>
        </div>
        <div className="mt-2 flex items-center justify-between gap-2 rounded-md border border-tc-border bg-tc-bg px-3 py-2">
          <code className="truncate font-mono text-xs text-tc-text">{storageLocation}</code>
          <button
            type="button"
            onClick={() => void handleCopyPath()}
            className="toolbar-btn inline-flex shrink-0 items-center gap-1 rounded border border-tc-border px-2 py-1 text-xs text-tc-text"
          >
            {copiedPath ? <Check size={12} /> : <Copy size={12} />}
            {copiedPath ? "Copied" : "Copy path"}
          </button>
        </div>

        <div className="mt-3 flex items-center justify-between gap-2">
          <span className="text-xs text-tc-text-muted">
            {hasBackup
              ? "A backup snapshot is available from before the last reset or import."
              : "No backup snapshot saved yet."}
          </span>
          <button
            type="button"
            disabled={!hasBackup}
            data-testid="settings-restore-backup-btn"
            onClick={handleRestoreBackup}
            className="toolbar-btn inline-flex items-center gap-1.5 rounded-md border border-tc-border px-2.5 py-1 text-xs font-medium text-tc-text disabled:opacity-40"
          >
            <RotateCcw size={12} /> Restore backup
          </button>
        </div>
        {restoreMsg && (
          <p role="status" className="mt-2 text-xs text-tc-text-muted">
            {restoreMsg}
          </p>
        )}
      </section>
    </div>
  );
}
