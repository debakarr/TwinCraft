import { useEffect, useState, useCallback } from "react";
import { PathPicker } from "@/components/PathPicker";
import { formatBytes, formatTimestamp } from "@/lib/format";
import { formatFsError, type FsPath } from "@/lib/fs";
import { useJobRunner } from "@/lib/jobs";
import { requestOpenReportDialog } from "@/lib/report/optionsStore";
import {
  buildSnapshotRootPath,
  isSnapshotPath,
  openSnapshotFromPath,
  parseSnapshotPath,
  startSnapshotVerifyJob,
  type SnapshotHeader,
  type SnapshotReader,
  type VerifySnapshotResult,
} from "@/lib/snapshot";
import {
  X,
  ShieldCheck,
  ShieldAlert,
  Loader2,
  FolderOpen,
  CheckCircle2,
  AlertTriangle,
} from "lucide-react";
import { clsx } from "clsx";

interface CompareSnapshotModalProps {
  initialSnapshotPath?: string;
  initialLivePath?: string;
  /** When true, immediately start verification once both inputs are present. */
  autoVerify?: boolean;
  onClose: () => void;
  onOpenFolderCompare?: (snapshotRoot: FsPath, liveRoot: FsPath, verifyContent: boolean) => void;
}

export function CompareSnapshotModal({
  initialSnapshotPath = "",
  initialLivePath = "",
  autoVerify = false,
  onClose,
  onOpenFolderCompare,
}: CompareSnapshotModalProps) {
  const [snapshotInput, setSnapshotInput] = useState(initialSnapshotPath);
  const [livePath, setLivePath] = useState(initialLivePath);
  const [header, setHeader] = useState<SnapshotHeader | null>(null);
  const [reader, setReader] = useState<SnapshotReader | null>(null);
  const [loadingHeader, setLoadingHeader] = useState(false);
  const [verifyContent, setVerifyContent] = useState(true);
  const [trustConfirmed, setTrustConfirmed] = useState(Boolean(initialSnapshotPath));
  const [error, setError] = useState<string | null>(null);
  const [verifyResult, setVerifyResult] = useState<VerifySnapshotResult | null>(null);
  const job = useJobRunner();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !job.running) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, job.running]);

  const resolveBackingFilePath = useCallback((raw: string): FsPath => {
    const trimmed = raw.trim();
    if (isSnapshotPath(trimmed)) {
      const parsed = parseSnapshotPath(trimmed);
      if (parsed.mode === "compound") return parsed.target;
    }
    return trimmed;
  }, []);

  // Validate & preview snapshot header whenever snapshotInput changes
  useEffect(() => {
    const raw = snapshotInput.trim();
    if (!raw) {
      setHeader(null);
      setReader(null);
      setVerifyResult(null);
      return;
    }
    const ctrl = new AbortController();
    setLoadingHeader(true);
    setError(null);
    setVerifyResult(null);

    const backing = resolveBackingFilePath(raw);
    void openSnapshotFromPath(backing, { signal: ctrl.signal })
      .then((r) => {
        if (ctrl.signal.aborted) return;
        setReader(r);
        setHeader(r.header);
        setVerifyContent(r.header.options.includeCrc32);
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setReader(null);
        setHeader(null);
        setError(formatFsError(err));
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoadingHeader(false);
      });

    return () => ctrl.abort();
  }, [snapshotInput, resolveBackingFilePath]);

  const handleVerify = useCallback(async () => {
    if (!reader || !livePath.trim()) return;
    setError(null);
    setVerifyResult(null);
    const handle = startSnapshotVerifyJob({
      snapshot: reader,
      liveRoot: livePath.trim(),
      verifyContent: verifyContent && Boolean(header?.options.includeCrc32),
      failOnDifference: true,
    });
    try {
      const res = await job.track(handle, false);
      if (res) setVerifyResult(res);
    } catch (err) {
      setError(formatFsError(err));
    }
  }, [reader, livePath, verifyContent, header?.options.includeCrc32, job]);

  // Trigger auto-verify once header is loaded when opened from Folder Compare's "Verify" button.
  useEffect(() => {
    if (autoVerify && reader && livePath.trim() && !verifyResult && !job.running && !error) {
      void handleVerify();
    }
  }, [autoVerify, reader, livePath, verifyResult, job.running, error, handleVerify]);

  const handleOpenInFolderCompare = () => {
    if (!header || !livePath.trim() || !onOpenFolderCompare) return;
    const raw = snapshotInput.trim();
    const snapshotRoot = isSnapshotPath(raw)
      ? parseSnapshotPath(raw).snapshotRoot
      : buildSnapshotRootPath(raw);
    onOpenFolderCompare(
      snapshotRoot,
      livePath.trim(),
      verifyContent && header.options.includeCrc32
    );
    onClose();
  };

  const canAct = Boolean(header && livePath.trim() && trustConfirmed && !loadingHeader && !job.running);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
      onClick={() => {
        if (!job.running) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="compare-snapshot-title"
        data-testid="compare-snapshot-dialog"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[85vh] w-full max-w-xl flex-col rounded-xl border border-bc-border bg-bc-panel p-5 text-bc-text shadow-2xl"
      >
        <div className="mb-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldCheck size={18} className="text-bc-blue" />
            <h2 id="compare-snapshot-title" className="text-base font-semibold">
              Compare &amp; Verify Snapshot
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={job.running}
            aria-label="Close compare snapshot dialog"
            className="toolbar-btn rounded p-1 text-bc-text-muted hover:text-bc-text disabled:opacity-40"
          >
            <X size={16} />
          </button>
        </div>

        <div className="space-y-3 overflow-y-auto pr-1">
          <div>
            <label className="mb-1 block text-xs font-medium text-bc-text-muted">
              Snapshot file (.dvgsnap / .jsonl.gz)
            </label>
            <PathPicker
              value={snapshotInput}
              onChange={(v) => {
                setSnapshotInput(v);
                setTrustConfirmed(false);
              }}
              type="file"
              placeholder="Select a snapshot file..."
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-bc-text-muted">
              Live folder to compare against
            </label>
            <PathPicker
              value={livePath}
              onChange={(v) => {
                setLivePath(v);
                setVerifyResult(null);
              }}
              type="folder"
              placeholder="Select live folder..."
            />
          </div>

          {loadingHeader && (
            <div className="flex items-center gap-2 text-xs text-bc-text-muted">
              <Loader2 size={13} className="animate-spin" /> Validating snapshot manifest…
            </div>
          )}

          {header && (
            <div
              data-testid="snapshot-header-preview"
              className="rounded-lg border border-bc-border bg-bc-bg/60 p-3 text-xs"
            >
              <div className="mb-1.5 flex items-center justify-between">
                <span className="font-semibold text-bc-text">Snapshot Manifest (v{header.version})</span>
                <span className="rounded bg-bc-blue/10 px-1.5 py-0.5 text-[11px] font-medium text-bc-blue">
                  {header.options.includeCrc32 ? "Includes CRC-32" : "Metadata only"}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-bc-text-muted">
                <span>
                  Captured root: <strong className="text-bc-text">{header.root}</strong>
                </span>
                <span>
                  Captured at:{" "}
                  <strong className="text-bc-text">
                    {formatTimestamp(Date.parse(header.createdAt) || 0)}
                  </strong>
                </span>
                <span>
                  Provider: <strong className="text-bc-text">{header.provider}</strong>
                </span>
                <span>
                  Empty dirs:{" "}
                  <strong className="text-bc-text">
                    {header.options.includeEmptyDirs ? "Yes" : "No"}
                  </strong>
                </span>
                {header.annotations?.label && (
                  <span className="col-span-2">
                    Label: <strong className="text-bc-text">{header.annotations.label}</strong>
                  </span>
                )}
              </div>

              <label className="mt-2.5 flex cursor-pointer items-center gap-2 border-t border-bc-border pt-2">
                <input
                  type="checkbox"
                  data-testid="snapshot-verify-content-checkbox"
                  checked={verifyContent && header.options.includeCrc32}
                  disabled={!header.options.includeCrc32 || job.running}
                  onChange={(e) => setVerifyContent(e.target.checked)}
                />
                <span className={clsx(!header.options.includeCrc32 && "text-bc-text-muted")}>
                  Verify content with CRC-32{" "}
                  {!header.options.includeCrc32 && "(unavailable: snapshot has no CRC-32 digests)"}
                </span>
              </label>

              <label className="mt-2 flex cursor-pointer items-start gap-2 rounded border border-amber-500/30 bg-amber-500/10 p-2 text-[11px] text-amber-800 dark:text-amber-200">
                <input
                  type="checkbox"
                  data-testid="snapshot-trust-checkbox"
                  checked={trustConfirmed}
                  onChange={(e) => setTrustConfirmed(e.target.checked)}
                  className="mt-0.5"
                />
                <span className="flex items-start gap-1">
                  <ShieldAlert size={13} className="mt-0.5 shrink-0" />
                  I trust this snapshot file (validated for path traversal and decompression bombs).
                </span>
              </label>
            </div>
          )}

          {job.running && (
            <div
              data-testid="snapshot-verify-progress"
              className="rounded-lg border border-bc-blue/30 bg-bc-blue/5 p-3 text-xs"
            >
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5 font-medium text-bc-blue">
                  <Loader2 size={14} className="animate-spin" /> Verifying snapshot…
                </span>
                <span className="tabular-nums text-bc-text-muted">
                  {job.visibleProgress?.done ?? 0} entries checked
                </span>
              </div>
            </div>
          )}

          {verifyResult && (
            <div
              data-testid="snapshot-verify-result"
              className={clsx(
                "rounded-lg border p-3 text-xs",
                verifyResult.ok
                  ? "border-bc-equal/40 bg-bc-equal/10"
                  : "border-bc-diff/40 bg-bc-diff/10"
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span
                  className={clsx(
                    "flex items-center gap-1.5 font-semibold",
                    verifyResult.ok ? "text-bc-equal" : "text-bc-diff"
                  )}
                >
                  {verifyResult.ok ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
                  {verifyResult.ok ? "No drift detected" : "Drift detected"}
                </span>
                <span
                  data-testid="snapshot-verify-confidence"
                  className="rounded bg-bc-panel px-1.5 py-0.5 text-[11px] text-bc-text-muted"
                >
                  Confidence:{" "}
                  {verifyResult.summary.confidence === "content-crc32"
                    ? "Content (CRC-32)"
                    : "Metadata only"}
                </span>
              </div>

              <div className="mt-2 grid grid-cols-3 gap-2 text-bc-text-muted">
                <span>
                  Unchanged: <strong className="text-bc-text">{verifyResult.summary.unchanged}</strong>
                </span>
                <span>
                  Added: <strong className="text-bc-right">{verifyResult.summary.added}</strong>
                </span>
                <span>
                  Deleted: <strong className="text-bc-left">{verifyResult.summary.deleted}</strong>
                </span>
                <span>
                  Modified: <strong className="text-bc-diff">{verifyResult.summary.modified}</strong>
                </span>
                <span>
                  Metadata:{" "}
                  <strong className="text-bc-text">{verifyResult.summary.metadataChanged}</strong>
                </span>
                <span>
                  Type changed:{" "}
                  <strong className="text-bc-diff">{verifyResult.summary.typeChanged}</strong>
                </span>
              </div>

              <div className="mt-1.5 flex items-center justify-between text-[11px] text-bc-text-muted">
                <span>Bytes changed: {formatBytes(verifyResult.summary.totalBytesChanged)}</span>
                <span>
                  {verifyResult.summary.durationMs} ms ({verifyResult.summary.strategy})
                </span>
                <button
                  type="button"
                  data-testid="snapshot-report-btn"
                  onClick={() =>
                    requestOpenReportDialog({
                      source: {
                        kind: "snapshot",
                        input: {
                          result: verifyResult,
                          header: header ?? undefined,
                          snapshotPath: snapshotInput.trim(),
                          livePath: livePath.trim(),
                        },
                      },
                    })
                  }
                  className="rounded border border-bc-border bg-bc-panel px-2 py-0.5 text-[11px] font-medium text-bc-text hover:border-bc-blue hover:text-bc-blue"
                >
                  Report…
                </button>
              </div>

              {verifyResult.diffs.length > 0 && (
                <div
                  data-testid="snapshot-verify-diff-list"
                  className="mt-2 max-h-40 overflow-y-auto rounded border border-bc-border bg-bc-bg p-2 font-mono text-[11px]"
                >
                  {verifyResult.diffs.slice(0, 100).map((d) => (
                    <div key={d.path} className="flex items-center justify-between gap-2 py-0.5">
                      <span className="truncate text-bc-text">{d.path}</span>
                      <span className="shrink-0 text-bc-text-muted">
                        {d.status}
                        {d.reasons.length > 0 ? ` (${d.reasons.join(", ")})` : ""}
                      </span>
                    </div>
                  ))}
                  {verifyResult.diffs.length > 100 && (
                    <div className="pt-1 italic text-bc-text-muted">
                      …and {verifyResult.diffs.length - 100} more
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {error && (
            <p role="alert" data-testid="snapshot-compare-error" className="text-xs text-bc-diff">
              {error}
            </p>
          )}
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
          {job.running ? (
            <button
              type="button"
              onClick={job.cancel}
              className="rounded-md border border-bc-border px-3 py-1.5 text-sm font-medium text-bc-diff hover:bg-bc-bg"
            >
              Cancel verification
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={onClose}
                className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-sm"
              >
                Close
              </button>
              <button
                type="button"
                data-testid="snapshot-verify-btn"
                onClick={() => void handleVerify()}
                disabled={!canAct}
                className="toolbar-btn flex items-center gap-1.5 rounded-md border border-bc-border px-3 py-1.5 text-sm font-medium text-bc-text hover:border-bc-blue disabled:opacity-50"
              >
                <ShieldCheck size={14} /> Verify Snapshot
              </button>
              {onOpenFolderCompare && (
                <button
                  type="button"
                  data-testid="snapshot-open-folder-compare-btn"
                  onClick={handleOpenInFolderCompare}
                  disabled={!canAct}
                  className="btn-primary flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
                >
                  <FolderOpen size={14} /> Open in Folder Compare
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
