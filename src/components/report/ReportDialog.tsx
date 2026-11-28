import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Check,
  Copy,
  Download,
  FileOutput,
  Printer,
  Save,
  X,
} from "lucide-react";
import { useSessionFeedback } from "@/components/feedback";
import { asCommandId, commandRegistry } from "@/lib/commands";
import { activityStore } from "@/lib/feedback";
import { parseFsPath } from "@/lib/fs";
import { useT } from "@/lib/i18n";
import { startReportJob, useJobRunner, type ReportJobSource } from "@/lib/jobs";
import {
  copyReportToClipboard,
  listCsvExportableSections,
  loadReportPrefsForView,
  printReportDocument,
  ReportExportError,
  resolveReportOptions,
  saveReportPrefsForView,
  saveReportToFile,
  type ReportDocument,
  type ReportFormat,
  type ReportOptions,
  type ReportViewKind,
} from "@/lib/report";
import {
  resolveReportSourceForSession,
  subscribeOpenReportDialog,
} from "@/lib/report/optionsStore";
import { activeSessionOf, useAppStore } from "@/stores/appStore";
import { ensureAppCommandsWired } from "@/stores/commandStore";

interface ReportDialogProps {
  sessionId: string;
  source: ReportJobSource;
  initialAutoPrint?: boolean;
  onClose: () => void;
}

function sourceToView(source: ReportJobSource): ReportViewKind {
  if (source.kind === "precomputed") return source.report.meta.view;
  return source.kind;
}

function extractDesktopOpenTarget(
  fsPath: string | null
): { rootId: string; fileName: string } | null {
  if (!fsPath || !fsPath.startsWith("desktop://")) return null;
  try {
    const parsed = parseFsPath(fsPath);
    const parts = parsed.inner.split("/").filter(Boolean);
    if (parts.length < 2) return null;
    const rootId = parts[0];
    // Path shape from desktopFsProvider.registerPick + joinFsPath is desktop://<rootId>/<rootName>/<fileName>
    const fileName = parts.length >= 3 ? parts.slice(2).join("/") : parts[1];
    return { rootId, fileName };
  } catch {
    return null;
  }
}

export function ReportDialog({
  sessionId,
  source,
  initialAutoPrint = false,
  onClose,
}: ReportDialogProps) {
  const tr = useT();
  const job = useJobRunner();
  const jobRef = useRef(job);
  jobRef.current = job;
  const reportSessionKey = useId();
  const effectiveView = sourceToView(source);

  const initialPrefs = useMemo(() => loadReportPrefsForView(effectiveView), [effectiveView]);
  const [format, setFormat] = useState<ReportFormat>(initialPrefs.format);
  const [options, setOptions] = useState<ReportOptions>(() =>
    resolveReportOptions(initialPrefs.options)
  );
  const [doc, setDoc] = useState<ReportDocument | null>(null);
  const hasDocRef = useRef(false);
  hasDocRef.current = doc !== null;
  const [rendered, setRendered] = useState<string>("");
  const [csvNotice, setCsvNotice] = useState<string | null>(null);
  const [csvSections, setCsvSections] = useState<Array<{ id: string; title: string }>>([]);
  const [copied, setCopied] = useState(false);
  const [busyExport, setBusyExport] = useState(false);
  const [regenVersion, setRegenVersion] = useState(0);
  const autoPrintedRef = useRef(false);

  const { error, setError } = useSessionFeedback({
    sessionId,
    category: "save",
    operation: "report.export",
    onRetry: () => setRegenVersion((v) => v + 1),
  });

  // Persist last options per view whenever user changes format or options
  useEffect(() => {
    saveReportPrefsForView(effectiveView, { format, options });
  }, [effectiveView, format, options]);

  // Close on Escape unless exporting
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busyExport) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busyExport, onClose]);

  // Generate report via worker-backed job whenever format/options change
  useEffect(() => {
    void regenVersion;
    let cancelled = false;
    setError(null);
    setCsvNotice(null);

    const run = async () => {
      try {
        const res = await jobRef.current.track(
          startReportJob({
            source,
            format,
            options,
            sessionKey: reportSessionKey,
          }),
          hasDocRef.current
        );
        if (cancelled || !res) return;
        setDoc(res.report);
        setRendered(res.rendered);
        const tabular = listCsvExportableSections(res.report).map((s) => ({
          id: s.id,
          title: s.title,
        }));
        setCsvSections(tabular);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ReportExportError || (err instanceof Error && err.name === "ReportExportError")) {
          const exportErr = err as ReportExportError;
          setCsvNotice(exportErr.message);
          if (exportErr.availableSections) {
            setCsvSections(exportErr.availableSections);
            if (!options.csvSectionId && exportErr.availableSections.length > 0) {
              setOptions((prev) => ({
                ...prev,
                csvSectionId: exportErr.availableSections![0].id,
              }));
              return;
            }
          }
          // Generate JSON metadata report as fallback preview so summary stays visible
          const fallbackRes = await jobRef.current.track(
            startReportJob({
              source,
              format: "json",
              options,
              sessionKey: `${reportSessionKey}:meta`,
            }),
            false
          );
          if (!cancelled && fallbackRes) {
            setDoc(fallbackRes.report);
            setRendered("");
          }
          return;
        }
        setError(err, { operation: "report.generate" });
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [source, format, options, reportSessionKey, regenVersion, setError]);

  const supportsLayout =
    effectiveView === "text" || effectiveView === "patch";
  const supportsLineOptions =
    effectiveView === "text" || effectiveView === "patch" || effectiveView === "merge";

  const pushSavedToast = useCallback(
    (displayName: string, savedPath: string | null) => {
      const desktopTarget = extractDesktopOpenTarget(savedPath);
      const desktopOpenFn =
        typeof window !== "undefined" ? window.twincraftDesktop?.report?.openSaved : undefined;

      const actions = [];
      if (desktopTarget && typeof desktopOpenFn === "function") {
        actions.push({
          id: "report-open-saved",
          labelKey: "report.action.open",
          kind: "primary" as const,
          handler: async () => {
            await desktopOpenFn(desktopTarget);
          },
        });
      }
      actions.push({
        id: "report-copy-path",
        labelKey: "report.action.copyPath",
        kind: (actions.length === 0 ? "primary" : "secondary") as "primary" | "secondary",
        handler: async () => {
          const textToCopy = savedPath ?? displayName;
          if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(textToCopy);
          }
          activityStore.push({
            severity: "info",
            category: "save",
            titleKey: "report.toast.pathCopied",
            sessionId,
            toast: true,
            read: true,
          });
        },
      });

      activityStore.push({
        severity: "success",
        category: "save",
        titleKey: "report.toast.savedTitle",
        messageKey: "report.toast.savedMessage",
        values: { name: displayName },
        sessionId,
        toast: true,
        read: true,
        actions,
      });
    },
    [sessionId]
  );

  const handleSave = useCallback(
    async (forceDownload: boolean) => {
      if (!doc || busyExport) return;
      setBusyExport(true);
      setError(null);
      try {
        const res = await saveReportToFile(doc, format, {
          forceDownload,
          reportOptions: options,
          suggestedName: doc.meta.title,
        });
        if (res.mode !== "cancelled" && res.mode !== "skipped") {
          pushSavedToast(res.displayName, res.path);
        }
      } catch (err) {
        setError(err, { operation: "report.save" });
      } finally {
        setBusyExport(false);
      }
    },
    [busyExport, doc, format, options, pushSavedToast, setError]
  );

  const handleCopy = useCallback(async () => {
    if (!doc || busyExport) return;
    setBusyExport(true);
    setError(null);
    try {
      const res = await copyReportToClipboard(doc, format, options);
      if (!res.ok) {
        setError(tr("report.error.clipboard"), { operation: "report.clipboard" });
        return;
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
      activityStore.push({
        severity: "success",
        category: "save",
        titleKey: "report.toast.copiedTitle",
        sessionId,
        toast: true,
        read: true,
      });
    } catch (err) {
      setError(err, { operation: "report.clipboard" });
    } finally {
      setBusyExport(false);
    }
  }, [busyExport, doc, format, options, sessionId, setError, tr]);

  const handlePrint = useCallback(async () => {
    if (!doc || busyExport) return;
    setBusyExport(true);
    setError(null);
    try {
      await printReportDocument(doc, options);
    } catch (err) {
      setError(err, { operation: "report.print" });
    } finally {
      setBusyExport(false);
    }
  }, [busyExport, doc, options, setError]);

  useEffect(() => {
    if (initialAutoPrint && doc && !autoPrintedRef.current) {
      autoPrintedRef.current = true;
      void handlePrint();
    }
  }, [initialAutoPrint, doc, handlePrint]);

  const canExport = Boolean(doc && !job.running && !csvNotice && !busyExport);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={() => {
        if (!busyExport) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="report-dialog-title"
        data-testid="report-dialog"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90vh] w-full max-w-4xl flex-col rounded-xl border border-tc-border bg-tc-panel text-tc-text shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-tc-border px-5 py-3.5">
          <div className="flex items-center gap-2">
            <FileOutput size={18} className="text-tc-blue" aria-hidden="true" />
            <h2 id="report-dialog-title" className="text-sm font-semibold">
              {tr("report.dialog.title")}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busyExport}
            aria-label={tr("report.dialog.closeAria")}
            data-testid="report-dialog-close-btn"
            className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text disabled:opacity-40"
          >
            <X size={16} />
          </button>
        </div>

        {/* Summary pills */}
        {doc && (
          <div
            data-testid="report-dialog-summary"
            className="flex flex-wrap items-center gap-2 border-b border-tc-border bg-tc-bg/50 px-5 py-2 text-xs"
          >
            <span className="rounded bg-tc-panel px-2 py-0.5 border border-tc-border font-medium">
              {tr("report.summary.equal", { count: doc.summary.equal })}
            </span>
            <span className="rounded bg-tc-panel px-2 py-0.5 border border-tc-border font-medium">
              {tr("report.summary.different", { count: doc.summary.different })}
            </span>
            {doc.summary.errors > 0 && (
              <span className="rounded border border-red-400/50 bg-red-500/10 px-2 py-0.5 font-medium text-red-700 dark:text-red-300">
                {tr("report.summary.errors", { count: doc.summary.errors })}
              </span>
            )}
            {(doc.summary.conflicts ?? 0) > 0 && (
              <span className="rounded border border-red-400/50 bg-red-500/10 px-2 py-0.5 font-medium text-red-700 dark:text-red-300">
                {tr("report.summary.conflicts", { count: doc.summary.conflicts ?? 0 })}
              </span>
            )}
          </div>
        )}

        {/* Controls */}
        <div className="grid grid-cols-1 gap-3 border-b border-tc-border px-5 py-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
          <label className="flex flex-col gap-1">
            <span className="font-medium text-tc-text-muted">{tr("report.format.label")}</span>
            <select
              data-testid="report-format-select"
              value={format}
              onChange={(e) => setFormat(e.target.value as ReportFormat)}
              className="rounded border border-tc-border bg-tc-bg px-2 py-1 text-xs text-tc-text"
            >
              <option value="html">{tr("report.format.html")}</option>
              <option value="markdown">{tr("report.format.markdown")}</option>
              <option value="text">{tr("report.format.text")}</option>
              <option value="csv">{tr("report.format.csv")}</option>
              <option value="json">{tr("report.format.json")}</option>
              <option value="xml">{tr("report.format.xml")}</option>
            </select>
          </label>

          <label className="flex flex-col gap-1">
            <span className="font-medium text-tc-text-muted">{tr("report.include.label")}</span>
            <select
              data-testid="report-include-select"
              value={options.include}
              onChange={(e) =>
                setOptions((o) => ({
                  ...o,
                  include: e.target.value as ReportOptions["include"],
                }))
              }
              className="rounded border border-tc-border bg-tc-bg px-2 py-1 text-xs text-tc-text"
            >
              <option value="differences">{tr("report.include.differences")}</option>
              <option value="all">{tr("report.include.all")}</option>
              <option value="same">{tr("report.include.same")}</option>
            </select>
          </label>

          {supportsLayout && (
            <label className="flex flex-col gap-1">
              <span className="font-medium text-tc-text-muted">{tr("report.layout.label")}</span>
              <select
                data-testid="report-layout-select"
                value={options.layout ?? "unified"}
                onChange={(e) =>
                  setOptions((o) => ({
                    ...o,
                    layout: e.target.value as "unified" | "side-by-side",
                  }))
                }
                className="rounded border border-tc-border bg-tc-bg px-2 py-1 text-xs text-tc-text"
              >
                <option value="unified">{tr("report.layout.unified")}</option>
                <option value="side-by-side">{tr("report.layout.sideBySide")}</option>
              </select>
            </label>
          )}

          {supportsLineOptions && (
            <label className="flex flex-col gap-1">
              <span className="font-medium text-tc-text-muted">
                {tr("report.options.contextLines")}
              </span>
              <input
                type="number"
                min={0}
                max={50}
                data-testid="report-context-lines-input"
                value={options.contextLines}
                onChange={(e) =>
                  setOptions((o) => ({
                    ...o,
                    contextLines: Math.max(0, Math.min(50, Number(e.target.value) || 0)),
                  }))
                }
                className="rounded border border-tc-border bg-tc-bg px-2 py-1 text-xs text-tc-text"
              />
            </label>
          )}

          {format === "csv" && csvSections.length > 1 && (
            <label className="flex flex-col gap-1">
              <span className="font-medium text-tc-text-muted">
                {tr("report.options.csvSection")}
              </span>
              <select
                data-testid="report-csv-section-select"
                value={options.csvSectionId ?? ""}
                onChange={(e) =>
                  setOptions((o) => ({
                    ...o,
                    csvSectionId: e.target.value || undefined,
                  }))
                }
                className="rounded border border-tc-border bg-tc-bg px-2 py-1 text-xs text-tc-text"
              >
                {csvSections.map((sec) => (
                  <option key={sec.id} value={sec.id}>
                    {sec.title}
                  </option>
                ))}
              </select>
            </label>
          )}

          <div className="flex flex-wrap items-center gap-4 sm:col-span-2 lg:col-span-4">
            {supportsLineOptions && (
              <label className="inline-flex items-center gap-1.5">
                <input
                  type="checkbox"
                  data-testid="report-line-numbers-checkbox"
                  checked={options.includeLineNumbers}
                  onChange={(e) =>
                    setOptions((o) => ({ ...o, includeLineNumbers: e.target.checked }))
                  }
                />
                <span>{tr("report.options.lineNumbers")}</span>
              </label>
            )}
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                data-testid="report-unimportant-checkbox"
                checked={options.includeUnimportant}
                onChange={(e) =>
                  setOptions((o) => ({ ...o, includeUnimportant: e.target.checked }))
                }
              />
              <span>{tr("report.options.unimportant")}</span>
            </label>
            {format === "html" && (
              <label className="inline-flex items-center gap-1.5">
                <input
                  type="checkbox"
                  data-testid="report-color-checkbox"
                  checked={options.color}
                  onChange={(e) => setOptions((o) => ({ ...o, color: e.target.checked }))}
                />
                <span>{tr("report.options.color")}</span>
              </label>
            )}
          </div>
        </div>

        {/* Error / Notice */}
        {(error || csvNotice) && (
          <div
            role="alert"
            data-testid="report-dialog-error"
            className="mx-5 mt-3 rounded-md border border-red-400/50 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300"
          >
            {error ?? csvNotice}
          </div>
        )}

        {/* Preview */}
        <div className="flex min-h-0 flex-1 flex-col px-5 py-3">
          <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-tc-text-muted">
            <span>{tr("report.preview.heading")}</span>
            {job.running && <span>{tr("report.preview.generating")}</span>}
          </div>

          {format === "html" ? (
            <iframe
              data-testid="report-html-preview"
              title={tr("report.dialog.title")}
              sandbox=""
              srcDoc={rendered}
              className="h-80 w-full flex-1 rounded-md border border-tc-border bg-white"
            />
          ) : (
            <pre
              data-testid="report-text-preview"
              className="h-80 w-full flex-1 overflow-auto rounded-md border border-tc-border bg-tc-bg p-3 font-mono text-[11px] text-tc-text"
            >
              {rendered || (job.running ? tr("report.preview.generating") : "")}
            </pre>
          )}
        </div>

        {/* Actions */}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-tc-border px-5 py-3">
          <button
            type="button"
            data-testid="report-print-btn"
            disabled={!canExport}
            onClick={() => void handlePrint()}
            className="inline-flex items-center gap-1.5 rounded border border-tc-border bg-tc-bg px-3 py-1.5 text-xs font-medium text-tc-text hover:bg-tc-panel disabled:opacity-40"
          >
            <Printer size={13} aria-hidden="true" />
            {tr("report.action.print")}
          </button>
          <button
            type="button"
            data-testid="report-copy-btn"
            disabled={!canExport}
            onClick={() => void handleCopy()}
            className="inline-flex items-center gap-1.5 rounded border border-tc-border bg-tc-bg px-3 py-1.5 text-xs font-medium text-tc-text hover:bg-tc-panel disabled:opacity-40"
          >
            {copied ? (
              <Check size={13} className="text-emerald-500" aria-hidden="true" />
            ) : (
              <Copy size={13} aria-hidden="true" />
            )}
            {copied ? tr("report.action.copied") : tr("report.action.copy")}
          </button>
          <button
            type="button"
            data-testid="report-download-btn"
            disabled={!canExport}
            onClick={() => void handleSave(true)}
            className="inline-flex items-center gap-1.5 rounded border border-tc-border bg-tc-bg px-3 py-1.5 text-xs font-medium text-tc-text hover:bg-tc-panel disabled:opacity-40"
          >
            <Download size={13} aria-hidden="true" />
            {tr("report.action.download")}
          </button>
          <button
            type="button"
            data-testid="report-save-btn"
            disabled={!canExport}
            onClick={() => void handleSave(false)}
            className="inline-flex items-center gap-1.5 rounded bg-tc-blue px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-40"
          >
            <Save size={13} aria-hidden="true" />
            {tr("report.action.save")}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Mounted once at root (`App.tsx`). Binds `file.exportReport` and `file.printReport`
 * in the shared CommandRegistry and hosts the modal ReportDialog.
 */
export function ReportDialogHost() {
  const tr = useT();
  const [openState, setOpenState] = useState<{
    sessionId: string;
    source: ReportJobSource;
    autoPrint: boolean;
  } | null>(null);

  const openForActiveSession = useCallback(
    async (opts: { autoPrint: boolean; explicitSource?: ReportJobSource }) => {
      const active = activeSessionOf(useAppStore.getState().navigation);
      const sessionId = active?.id ?? "global";
      const source =
        opts.explicitSource ?? (await resolveReportSourceForSession(active?.id));

      if (!source) {
        activityStore.push({
          severity: "warning",
          category: "comparison",
          titleKey: "report.error.noSource",
          sessionId,
          toast: true,
        });
        return;
      }

      setOpenState({
        sessionId,
        source,
        autoPrint: opts.autoPrint,
      });
    },
    []
  );

  useEffect(() => {
    ensureAppCommandsWired();
    const unbindExport = commandRegistry.bindHandler(asCommandId("file.exportReport"), {
      run: () => openForActiveSession({ autoPrint: false }),
    });
    const unbindPrint = commandRegistry.bindHandler(asCommandId("file.printReport"), {
      run: () => openForActiveSession({ autoPrint: true }),
    });
    const unsubOpen = subscribeOpenReportDialog((req) => {
      void openForActiveSession({
        autoPrint: req.mode === "print",
        explicitSource: req.source,
      });
    });

    return () => {
      unbindExport();
      unbindPrint();
      unsubOpen();
    };
  }, [openForActiveSession, tr]);

  if (!openState) return null;

  return (
    <ReportDialog
      sessionId={openState.sessionId}
      source={openState.source}
      initialAutoPrint={openState.autoPrint}
      onClose={() => setOpenState(null)}
    />
  );
}
