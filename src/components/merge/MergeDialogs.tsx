import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, Copy, Download, FileText, Save, X } from "lucide-react";
import {
  DEFAULT_MERGE_REPORT_OPTIONS,
  renderMergeReport,
  type BulkResolutionPlan,
  type ConflictMarkerLabels,
  type MergeEncoding,
  type MergeLineEnding,
  type MergeReportData,
  type MergeReportFormat,
  type MergeReportOptions,
  type MergeSaveMode,
  type Resolution,
  type SaveMergeOutputResult,
} from "@/lib/merge";

function ModalFrame({
  title,
  testId,
  onClose,
  children,
}: {
  title: string;
  testId: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid={testId}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[85vh] w-full max-w-xl flex-col overflow-hidden rounded-lg border border-dv-border bg-dv-panel shadow-2xl text-dv-text">
        <div className="flex items-center justify-between border-b border-dv-border px-4 py-2.5">
          <h2 className="text-sm font-semibold">{title}</h2>
          <button
            type="button"
            aria-label="Close dialog"
            onClick={onClose}
            className="rounded p-1 text-dv-text-muted hover:bg-dv-bg hover:text-dv-text"
          >
            <X size={15} />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-4">{children}</div>
      </div>
    </div>
  );
}

/* ---------------- Bulk Resolution Confirmation ---------------- */

export interface BulkResolveConfirmDialogProps {
  scopeLabel: string;
  resolution: Resolution;
  plan: BulkResolutionPlan;
  onConfirm: () => void;
  onCancel: () => void;
}

function describeResolution(res: Resolution): string {
  switch (res.kind) {
    case "left":
      return "Left";
    case "right":
      return "Right";
    case "base":
      return "Base";
    case "both":
      return res.order === "left-right" ? "Both (Left then Right)" : "Both (Right then Left)";
    case "custom":
      return "Custom";
    case "unresolved":
      return "Unresolved";
  }
}

export function BulkResolveConfirmDialog({
  scopeLabel,
  resolution,
  plan,
  onConfirm,
  onCancel,
}: BulkResolveConfirmDialogProps) {
  const [confirmOverwriteCustom, setConfirmOverwriteCustom] = useState(plan.customEditCount === 0);

  return (
    <ModalFrame
      title={`Resolve ${plan.totalCount} segment${plan.totalCount === 1 ? "" : "s"} with ${describeResolution(resolution)}`}
      testId="bulk-resolve-dialog"
      onClose={onCancel}
    >
      <div className="space-y-3 text-xs">
        <p className="text-dv-text-muted">
          Scope: <strong className="text-dv-text">{scopeLabel}</strong> ({plan.totalCount}{" "}
          {plan.totalCount === 1 ? "segment" : "segments"}). This action is recorded as a single undo step.
        </p>

        {plan.customEditCount > 0 && (
          <div
            role="alert"
            data-testid="bulk-custom-edit-warning"
            className="rounded-md border border-amber-400/60 bg-amber-500/10 p-2.5 text-amber-800 dark:text-amber-200 space-y-2"
          >
            <div className="flex items-center gap-1.5 font-medium">
              <AlertTriangle size={14} />
              <span>
                {plan.customEditCount} segment{plan.customEditCount === 1 ? " has" : "s have"} custom edits that will be overwritten.
              </span>
            </div>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                data-testid="bulk-confirm-custom-checkbox"
                checked={confirmOverwriteCustom}
                onChange={(e) => setConfirmOverwriteCustom(e.target.checked)}
                className="accent-amber-600"
              />
              <span>Overwrite custom edits in affected segments</span>
            </label>
          </div>
        )}

        <div>
          <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-dv-text-muted">
            Preview (first {plan.previews.length} of {plan.totalCount})
          </div>
          <div className="divide-y divide-dv-border/60 rounded border border-dv-border bg-dv-bg">
            {plan.previews.map((p) => (
              <div key={p.segIdx} className="px-2.5 py-1.5">
                <div className="flex items-center justify-between text-[11px] text-dv-text-muted">
                  <span>
                    Segment #{p.segIdx + 1} ({p.lineSummary})
                  </span>
                  {p.hasCustomEdit && (
                    <span className="text-amber-600 dark:text-amber-400 font-medium">Custom edit</span>
                  )}
                </div>
                <div className="mt-0.5 truncate font-mono text-[11px] text-dv-text">{p.preview}</div>
              </div>
            ))}
          </div>
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded border border-dv-border px-3 py-1.5 text-xs hover:bg-dv-bg"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="bulk-resolve-confirm-btn"
            disabled={!confirmOverwriteCustom || plan.totalCount === 0}
            onClick={onConfirm}
            className="rounded bg-dv-blue px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-40"
          >
            Resolve {plan.totalCount}
          </button>
        </div>
      </div>
    </ModalFrame>
  );
}

/* ---------------- Save Merge Dialog ---------------- */

export interface SaveMergeDialogProps {
  initialMode: MergeSaveMode;
  targetName: string;
  targetWritable: boolean;
  readOnlySession: boolean;
  unresolvedCount: number;
  outputEmpty: boolean;
  targetHadContent: boolean;
  defaultEncoding: MergeEncoding;
  defaultLineEnding: MergeLineEnding;
  defaultBackupBeforeOverwrite?: boolean;
  defaultLeftLabel: string;
  defaultBaseLabel: string;
  defaultRightLabel: string;
  lastSaveResult: SaveMergeOutputResult | null;
  onExecuteSave: (params: {
    mode: MergeSaveMode;
    encoding: MergeEncoding;
    lineEnding: MergeLineEnding;
    backupBeforeOverwrite: boolean;
    saveWithMarkers: boolean;
    markerLabels: ConflictMarkerLabels;
    allowEmptyOverwrite: boolean;
  }) => Promise<void>;
  onDownloadBackup?: () => void;
  onClose: () => void;
}

export function SaveMergeDialog({
  initialMode,
  targetName,
  targetWritable,
  readOnlySession,
  unresolvedCount,
  outputEmpty,
  targetHadContent,
  defaultEncoding,
  defaultLineEnding,
  defaultBackupBeforeOverwrite = true,
  defaultLeftLabel,
  defaultBaseLabel,
  defaultRightLabel,
  lastSaveResult,
  onExecuteSave,
  onDownloadBackup,
  onClose,
}: SaveMergeDialogProps) {
  const [mode, setMode] = useState<MergeSaveMode>(
    initialMode === "save" && !targetWritable ? "save-as" : initialMode
  );
  const [encoding, setEncoding] = useState<MergeEncoding>(defaultEncoding);
  const [lineEnding, setLineEnding] = useState<MergeLineEnding>(defaultLineEnding);
  const [backup, setBackup] = useState(defaultBackupBeforeOverwrite);
  const [saveWithMarkers, setSaveWithMarkers] = useState(false);
  const [leftLabel, setLeftLabel] = useState(defaultLeftLabel || "LEFT");
  const [baseLabel, setBaseLabel] = useState(defaultBaseLabel || "BASE");
  const [rightLabel, setRightLabel] = useState(defaultRightLabel || "RIGHT");
  const [includeBaseMarker, setIncludeBaseMarker] = useState(false);
  const [confirmEmpty, setConfirmEmpty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const needsEmptyConfirm = mode === "save" && outputEmpty && targetHadContent;
  const blockedByConflicts = unresolvedCount > 0 && !saveWithMarkers;
  const blockedByReadOnlyTarget = mode === "save" && !targetWritable;

  const canSubmit =
    !busy &&
    !readOnlySession &&
    !blockedByConflicts &&
    !blockedByReadOnlyTarget &&
    (!needsEmptyConfirm || confirmEmpty);

  const handleSubmit = async () => {
    setBusy(true);
    setLocalError(null);
    try {
      await onExecuteSave({
        mode,
        encoding,
        lineEnding,
        backupBeforeOverwrite: backup,
        saveWithMarkers,
        markerLabels: {
          left: leftLabel,
          base: baseLabel,
          right: rightLabel,
          includeBase: includeBaseMarker,
        },
        allowEmptyOverwrite: confirmEmpty,
      });
    } catch (e) {
      setLocalError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalFrame title="Save Merged Output" testId="save-merge-dialog" onClose={onClose}>
      <div className="space-y-3 text-xs">
        {readOnlySession && (
          <div role="alert" className="rounded border border-amber-400/60 bg-amber-500/10 p-2 text-amber-800 dark:text-amber-200">
            Session is locked (read-only). Unlock the session before saving.
          </div>
        )}

        {/* Save mode */}
        <div className="space-y-1">
          <div className="font-medium text-dv-text">Destination</div>
          <div className="flex flex-wrap gap-2">
            <label className="inline-flex items-center gap-1.5">
              <input
                type="radio"
                name="save-mode"
                value="save"
                checked={mode === "save"}
                disabled={!targetWritable}
                onChange={() => setMode("save")}
              />
              <span>Overwrite target ({targetName})</span>
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input
                type="radio"
                name="save-mode"
                value="save-as"
                checked={mode === "save-as"}
                onChange={() => setMode("save-as")}
              />
              <span>Save As…</span>
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input
                type="radio"
                name="save-mode"
                value="save-copy"
                checked={mode === "save-copy"}
                onChange={() => setMode("save-copy")}
              />
              <span>Save a Copy…</span>
            </label>
          </div>
          {!targetWritable && (
            <div className="text-[11px] text-amber-700 dark:text-amber-300">
              Target file is read-only. Use Save As… or Save a Copy… instead.
            </div>
          )}
        </div>

        {/* Encoding & Line Endings */}
        <div className="grid grid-cols-2 gap-3">
          <label className="space-y-1">
            <span className="block font-medium text-dv-text">Encoding</span>
            <select
              data-testid="save-encoding-select"
              value={encoding}
              onChange={(e) => setEncoding(e.target.value as MergeEncoding)}
              className="w-full rounded border border-dv-border bg-dv-bg px-2 py-1 text-xs"
            >
              <option value="utf-8">UTF-8</option>
              <option value="utf-8-bom">UTF-8 with BOM</option>
              <option value="utf-16le">UTF-16 LE</option>
              <option value="utf-16be">UTF-16 BE</option>
            </select>
          </label>
          <label className="space-y-1">
            <span className="block font-medium text-dv-text">Line endings</span>
            <select
              data-testid="save-eol-select"
              value={lineEnding}
              onChange={(e) => setLineEnding(e.target.value as MergeLineEnding)}
              className="w-full rounded border border-dv-border bg-dv-bg px-2 py-1 text-xs"
            >
              <option value="lf">LF (\n)</option>
              <option value="crlf">CRLF (\r\n)</option>
              <option value="cr">CR (\r)</option>
            </select>
          </label>
        </div>

        {/* Backup before overwrite */}
        {mode === "save" && (
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              data-testid="save-backup-checkbox"
              checked={backup}
              onChange={(e) => setBackup(e.target.checked)}
              className="accent-dv-blue"
            />
            <span>Create backup before overwriting target</span>
          </label>
        )}

        {/* Unresolved conflict markers opt-in */}
        {unresolvedCount > 0 && (
          <div
            role="alert"
            data-testid="save-conflicts-warning"
            className="space-y-2 rounded-md border border-red-400/60 bg-red-500/10 p-2.5 text-dv-text"
          >
            <div className="flex items-center gap-1.5 font-semibold text-dv-conflict">
              <AlertTriangle size={14} />
              <span>
                {unresolvedCount} unresolved conflict{unresolvedCount === 1 ? "" : "s"} remain.
              </span>
            </div>
            <p className="text-[11px] text-dv-text-muted">
              Saving is blocked by default until all conflicts are resolved. Check below only if you intentionally want conflict markers written into the file.
            </p>
            <label className="flex items-center gap-2 cursor-pointer font-medium">
              <input
                type="checkbox"
                data-testid="save-with-markers-checkbox"
                checked={saveWithMarkers}
                onChange={(e) => setSaveWithMarkers(e.target.checked)}
                className="accent-red-600"
              />
              <span>Save with conflict markers (file is not fully merged)</span>
            </label>
            {saveWithMarkers && (
              <div className="grid grid-cols-2 gap-2 pt-1">
                <label className="space-y-0.5">
                  <span className="text-[10px] text-dv-text-muted">Left marker label</span>
                  <input
                    type="text"
                    data-testid="marker-label-left"
                    value={leftLabel}
                    onChange={(e) => setLeftLabel(e.target.value)}
                    className="w-full rounded border border-dv-border bg-dv-bg px-1.5 py-0.5 text-xs"
                  />
                </label>
                <label className="space-y-0.5">
                  <span className="text-[10px] text-dv-text-muted">Right marker label</span>
                  <input
                    type="text"
                    data-testid="marker-label-right"
                    value={rightLabel}
                    onChange={(e) => setRightLabel(e.target.value)}
                    className="w-full rounded border border-dv-border bg-dv-bg px-1.5 py-0.5 text-xs"
                  />
                </label>
                <label className="col-span-2 flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={includeBaseMarker}
                    onChange={(e) => setIncludeBaseMarker(e.target.checked)}
                  />
                  <span>Include diff3 base section (||||||| {baseLabel})</span>
                </label>
                {includeBaseMarker && (
                  <label className="col-span-2 space-y-0.5">
                    <span className="text-[10px] text-dv-text-muted">Base marker label</span>
                    <input
                      type="text"
                      value={baseLabel}
                      onChange={(e) => setBaseLabel(e.target.value)}
                      className="w-full rounded border border-dv-border bg-dv-bg px-1.5 py-0.5 text-xs"
                    />
                  </label>
                )}
              </div>
            )}
          </div>
        )}

        {/* Empty output overwrite warning */}
        {needsEmptyConfirm && (
          <div
            role="alert"
            data-testid="empty-overwrite-warning"
            className="space-y-1.5 rounded-md border border-amber-400/60 bg-amber-500/10 p-2.5"
          >
            <div className="font-medium text-amber-800 dark:text-amber-200">
              Output is empty, but the target file currently has content.
            </div>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={confirmEmpty}
                onChange={(e) => setConfirmEmpty(e.target.checked)}
              />
              <span>Overwrite non-empty target with an empty file</span>
            </label>
          </div>
        )}

        {localError && (
          <div role="alert" className="rounded border border-dv-diff/50 bg-red-500/10 p-2 text-dv-diff">
            {localError}
          </div>
        )}

        {lastSaveResult?.saved && (
          <div
            data-testid="save-confirmation-summary"
            className="rounded-md border border-emerald-500/50 bg-emerald-500/10 p-2.5 text-emerald-800 dark:text-emerald-200 space-y-1"
          >
            <div className="flex items-center gap-1.5 font-semibold">
              <CheckCircle2 size={14} />
              <span>
                Saved {lastSaveResult.displayName} ({lastSaveResult.bytesWritten.toLocaleString()} bytes)
              </span>
            </div>
            {lastSaveResult.path && (
              <div className="text-[11px] opacity-80 truncate">Path: {lastSaveResult.path}</div>
            )}
            {lastSaveResult.backupPath && (
              <div className="text-[11px] opacity-80 truncate">Backup: {lastSaveResult.backupPath}</div>
            )}
            {lastSaveResult.backupBytes && onDownloadBackup && (
              <button
                type="button"
                onClick={onDownloadBackup}
                className="mt-1 inline-flex items-center gap-1 rounded border border-emerald-500/50 px-2 py-0.5 text-[11px] hover:bg-emerald-500/15"
              >
                <Download size={11} /> Download backup snapshot
              </button>
            )}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded border border-dv-border px-3 py-1.5 text-xs hover:bg-dv-bg"
          >
            Close
          </button>
          <button
            type="button"
            data-testid="save-merge-submit-btn"
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
            className="inline-flex items-center gap-1.5 rounded bg-dv-blue px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-40"
          >
            <Save size={13} />
            {busy
              ? "Saving..."
              : mode === "save"
                ? "Save"
                : mode === "save-as"
                  ? "Save As…"
                  : "Save a Copy…"}
          </button>
        </div>
      </div>
    </ModalFrame>
  );
}

/* ---------------- Merge Report Dialog ---------------- */

export interface MergeReportDialogProps {
  generateReport: (options: MergeReportOptions) => Promise<MergeReportData>;
  onClose: () => void;
}

export function MergeReportDialog({ generateReport, onClose }: MergeReportDialogProps) {
  const [options, setOptions] = useState<MergeReportOptions>({ ...DEFAULT_MERGE_REPORT_OPTIONS });
  const [format, setFormat] = useState<MergeReportFormat>("markdown");
  const [reportData, setReportData] = useState<MergeReportData | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let active = true;
    void generateReport(options).then((data) => {
      if (active) setReportData(data);
    });
    return () => {
      active = false;
    };
  }, [generateReport, options]);

  const rendered = reportData ? renderMergeReport(reportData, format) : "";

  const handleCopy = async () => {
    if (!rendered) return;
    try {
      await navigator.clipboard.writeText(rendered);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Ignore clipboard denial in restricted environments.
    }
  };

  const handleDownload = () => {
    if (!rendered) return;
    const ext =
      format === "markdown" ? "md" : format === "html" ? "html" : format === "csv" ? "csv" : "json";
    const mime =
      format === "html"
        ? "text/html;charset=utf-8"
        : format === "json"
          ? "application/json;charset=utf-8"
          : format === "csv"
            ? "text/csv;charset=utf-8"
            : "text/markdown;charset=utf-8";
    const blob = new Blob([rendered], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `merge-report.${ext}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  return (
    <ModalFrame title="Merge Report" testId="merge-report-dialog" onClose={onClose}>
      <div className="space-y-3 text-xs">
        {reportData && (
          <div
            data-testid="merge-report-summary"
            className="grid grid-cols-2 gap-2 rounded-md border border-dv-border bg-dv-bg p-2.5 text-[11px]"
          >
            <div>
              <strong>Status:</strong>{" "}
              <span data-testid="report-save-status">
                {reportData.saved ? `Saved (${reportData.savedPath ?? "output"})` : "Not saved"}
              </span>
            </div>
            <div>
              <strong>Segments:</strong> {reportData.summary.totalSegments} ({reportData.summary.unresolved} unresolved)
            </div>
            <div>
              <strong>Auto / User resolved:</strong> {reportData.summary.autoResolved} / {reportData.summary.userResolved}
            </div>
            <div>
              <strong>Output:</strong> {reportData.output.lines} lines · {reportData.output.bytes} bytes
            </div>
            {reportData.output.sha256 && (
              <div className="col-span-2 truncate font-mono text-[10px] text-dv-text-muted">
                SHA-256: <span data-testid="report-sha256">{reportData.output.sha256}</span>
              </div>
            )}
          </div>
        )}

        {/* Options & Format */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={options.includeUnchanged}
                onChange={(e) => setOptions((o) => ({ ...o, includeUnchanged: e.target.checked }))}
              />
              <span>Include unchanged</span>
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={options.includePreviews}
                onChange={(e) => setOptions((o) => ({ ...o, includePreviews: e.target.checked }))}
              />
              <span>Include previews</span>
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={options.includeHashes}
                onChange={(e) => setOptions((o) => ({ ...o, includeHashes: e.target.checked }))}
              />
              <span>Include SHA-256</span>
            </label>
          </div>
          <select
            aria-label="Report export format"
            data-testid="report-format-select"
            value={format}
            onChange={(e) => setFormat(e.target.value as MergeReportFormat)}
            className="rounded border border-dv-border bg-dv-bg px-2 py-1 text-xs"
          >
            <option value="markdown">Markdown (.md)</option>
            <option value="html">HTML (.html)</option>
            <option value="csv">CSV (.csv)</option>
            <option value="json">JSON (.json)</option>
          </select>
        </div>

        {/* Rendered Preview */}
        <pre
          data-testid="merge-report-preview"
          className="max-h-64 overflow-auto rounded border border-dv-border bg-dv-bg p-2.5 font-mono text-[11px] whitespace-pre-wrap"
        >
          {rendered || "Generating report..."}
        </pre>

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="inline-flex items-center gap-1 rounded border border-dv-border px-2.5 py-1.5 text-xs hover:bg-dv-bg"
          >
            <Copy size={12} /> {copied ? "Copied" : "Copy"}
          </button>
          <button
            type="button"
            data-testid="report-export-btn"
            onClick={handleDownload}
            className="inline-flex items-center gap-1 rounded bg-dv-blue px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"
          >
            <FileText size={12} /> Export {format.toUpperCase()}
          </button>
        </div>
      </div>
    </ModalFrame>
  );
}

/* ---------------- Restart Merge Confirmation ---------------- */

export interface RestartMergeDialogProps {
  manualCount: number;
  customCount: number;
  onConfirm: () => void;
  onCancel: () => void;
}

export function RestartMergeDialog({
  manualCount,
  customCount,
  onConfirm,
  onCancel,
}: RestartMergeDialogProps) {
  return (
    <ModalFrame title="Restart Merge" testId="restart-merge-dialog" onClose={onCancel}>
      <div className="space-y-3 text-xs">
        <p className="text-dv-text">
          Re-running the merge engine will discard{" "}
          <strong>
            {manualCount} manual resolution{manualCount === 1 ? "" : "s"}
          </strong>
          {customCount > 0
            ? ` (including ${customCount} custom edit${customCount === 1 ? "" : "s"})`
            : ""}
          .
        </p>
        <p className="text-dv-text-muted">
          A one-step backup of your current review state will be kept in memory until your next edit.
        </p>
        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded border border-dv-border px-3 py-1.5 text-xs hover:bg-dv-bg"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="restart-merge-confirm-btn"
            onClick={onConfirm}
            className="rounded bg-dv-diff px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"
          >
            Restart Merge
          </button>
        </div>
      </div>
    </ModalFrame>
  );
}
