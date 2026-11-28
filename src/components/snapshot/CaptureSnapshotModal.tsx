import { useEffect, useState, useCallback, useRef } from "react";
import { PathPicker } from "@/components/PathPicker";
import { displayName } from "@/lib/fileStore";
import { formatBytes } from "@/lib/format";
import { browserFsProvider, formatFsError, type FsPath } from "@/lib/fs";
import { useJobRunner } from "@/lib/jobs";
import {
  buildSnapshotRootPath,
  defaultSnapshotFilename,
  snapshotFsProvider,
  startSnapshotCaptureJob,
  type CaptureSummary,
  type SnapshotHeader,
} from "@/lib/snapshot";
import { Camera, X, ShieldAlert, CheckCircle2, Loader2, FolderOpen } from "lucide-react";

interface CaptureSnapshotModalProps {
  initialRoot?: string;
  onClose: () => void;
  /** Optional callback to open the captured snapshot against its live root in Folder Compare. */
  onCompareWithLive?: (snapshotRootPath: FsPath, liveRootPath: FsPath, includeCrc32: boolean) => void;
}

interface CompletedCapture {
  summary: CaptureSummary;
  header: SnapshotHeader;
  compressedBytes: number;
  filename: string;
  snapshotRootPath: FsPath;
  savedMode: "picker" | "download";
}

function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function CaptureSnapshotModal({
  initialRoot = "",
  onClose,
  onCompareWithLive,
}: CaptureSnapshotModalProps) {
  const [rootPath, setRootPath] = useState(initialRoot);
  const [includeCrc32, setIncludeCrc32] = useState(false);
  const [followSymlinks, setFollowSymlinks] = useState(false);
  const [includeEmptyDirs, setIncludeEmptyDirs] = useState(true);
  const [label, setLabel] = useState("");
  const [filename, setFilename] = useState(() =>
    initialRoot ? defaultSnapshotFilename(displayName(initialRoot)) : ""
  );
  const customFilenameRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [completed, setCompleted] = useState<CompletedCapture | null>(null);
  const job = useJobRunner();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !job.running) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, job.running]);

  const handleRootChange = useCallback((next: string) => {
    setRootPath(next);
    setError(null);
    setCompleted(null);
    if (!customFilenameRef.current && next) {
      setFilename(defaultSnapshotFilename(displayName(next)));
    }
  }, []);

  const handleCapture = useCallback(async () => {
    if (!rootPath.trim()) return;
    setError(null);
    setCompleted(null);

    const rootDisplay = displayName(rootPath.trim());
    const suggestedName = filename.trim() || defaultSnapshotFilename(rootDisplay);

    // If native Save File Picker is available, ask for destination up front so
    // dismissing the dialog skips the scan and cancellation aborts cleanly.
    let saveHandle: FileSystemFileHandle | null = null;
    if (typeof window !== "undefined" && "showSaveFilePicker" in window) {
      try {
        saveHandle = await (
          window as unknown as {
            showSaveFilePicker: (opts: object) => Promise<FileSystemFileHandle>;
          }
        ).showSaveFilePicker({
          suggestedName,
          types: [
            {
              description: "Diverge Folder Snapshot",
              accept: { "application/gzip": [".dvgsnap", ".jsonl.gz"] },
            },
          ],
        });
      } catch (e) {
        if ((e as { name?: string })?.name === "AbortError") {
          return;
        }
        saveHandle = null;
      }
    }

    const handle = startSnapshotCaptureJob({
      root: rootPath.trim(),
      includeCrc32,
      followSymlinks,
      includeEmptyDirs,
      rootDisplayName: rootDisplay,
      ...(label.trim() ? { annotations: { label: label.trim() } } : {}),
    });

    try {
      const res = await job.track(handle, false);
      if (!res) {
        // Cancelled by user
        return;
      }
      if (res.mode !== "blob") return;

      let snapshotRootPath: FsPath;
      let savedMode: "picker" | "download" = "download";
      const finalName = saveHandle?.name || suggestedName;

      if (saveHandle) {
        const writable = await saveHandle.createWritable();
        try {
          await writable.write(res.blob);
          await writable.close();
        } catch (err) {
          await writable.abort().catch(() => {});
          throw err;
        }
        const file = new File([res.blob], finalName, { type: "application/gzip" });
        const fileKey = browserFsProvider.registerFile(saveHandle, { file, name: finalName });
        snapshotRootPath = buildSnapshotRootPath(fileKey);
        savedMode = "picker";
      } else {
        downloadBlob(finalName, res.blob);
        snapshotRootPath = snapshotFsProvider.mount(res.bytes);
        savedMode = "download";
      }

      setCompleted({
        summary: res.summary,
        header: res.header,
        compressedBytes: res.bytes.byteLength,
        filename: finalName,
        snapshotRootPath,
        savedMode,
      });
    } catch (e) {
      setError(formatFsError(e));
    }
  }, [rootPath, filename, includeCrc32, followSymlinks, includeEmptyDirs, label, job]);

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
        aria-labelledby="capture-snapshot-title"
        data-testid="capture-snapshot-dialog"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg rounded-xl border border-dv-border bg-dv-panel p-5 text-dv-text shadow-2xl"
      >
        <div className="mb-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Camera size={18} className="text-dv-blue" />
            <h2 id="capture-snapshot-title" className="text-base font-semibold">
              Capture Folder Snapshot
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={job.running}
            aria-label="Close snapshot dialog"
            className="toolbar-btn rounded p-1 text-dv-text-muted hover:text-dv-text disabled:opacity-40"
          >
            <X size={16} />
          </button>
        </div>

        <div className="mb-4 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
          <ShieldAlert size={14} className="mt-0.5 shrink-0" />
          <span>
            Snapshots record relative paths and metadata (never file contents). Be mindful when
            sharing: filenames and folder structure are included.
          </span>
        </div>

        <div className="space-y-3">
          <div>
            <label className="mb-1 block text-xs font-medium text-dv-text-muted">Root folder</label>
            <PathPicker
              value={rootPath}
              onChange={handleRootChange}
              type="folder"
              placeholder="Select folder to capture..."
            />
          </div>

          <div>
            <label
              htmlFor="snapshot-output-filename"
              className="mb-1 block text-xs font-medium text-dv-text-muted"
            >
              Output snapshot filename
            </label>
            <input
              id="snapshot-output-filename"
              data-testid="snapshot-filename-input"
              type="text"
              value={filename}
              onChange={(e) => {
                customFilenameRef.current = true;
                setFilename(e.target.value);
              }}
              placeholder="folder-YYYYMMDD-HHmmss.dvgsnap"
              disabled={job.running}
              className="w-full rounded border border-dv-border bg-dv-bg px-2.5 py-1.5 text-sm text-dv-text outline-none focus:border-dv-blue disabled:opacity-50"
              spellCheck={false}
            />
          </div>

          <fieldset className="space-y-2 rounded-lg border border-dv-border bg-dv-bg/50 p-3">
            <legend className="px-1 text-xs font-semibold text-dv-text-muted">
              Capture options
            </legend>
            <label className="flex cursor-pointer items-start gap-2 text-xs">
              <input
                type="checkbox"
                data-testid="snapshot-opt-crc32"
                checked={includeCrc32}
                onChange={(e) => setIncludeCrc32(e.target.checked)}
                disabled={job.running}
                className="mt-0.5"
              />
              <span>
                <span className="font-medium text-dv-text">Include CRC-32 checksums</span>
                <span className="block text-dv-text-muted">
                  Slower — streams every file so content changes can be verified later.
                </span>
              </span>
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-xs">
              <input
                type="checkbox"
                data-testid="snapshot-opt-symlinks"
                checked={followSymlinks}
                onChange={(e) => setFollowSymlinks(e.target.checked)}
                disabled={job.running}
              />
              <span className="font-medium text-dv-text">Follow symbolic links</span>
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-xs">
              <input
                type="checkbox"
                data-testid="snapshot-opt-empty-dirs"
                checked={includeEmptyDirs}
                onChange={(e) => setIncludeEmptyDirs(e.target.checked)}
                disabled={job.running}
              />
              <span className="font-medium text-dv-text">Include empty directories</span>
            </label>
          </fieldset>

          <div>
            <label
              htmlFor="snapshot-annotation-label"
              className="mb-1 block text-xs font-medium text-dv-text-muted"
            >
              Optional label (annotation)
            </label>
            <input
              id="snapshot-annotation-label"
              data-testid="snapshot-label-input"
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="e.g. Before release v2.0"
              disabled={job.running}
              className="w-full rounded border border-dv-border bg-dv-bg px-2.5 py-1.5 text-sm text-dv-text outline-none focus:border-dv-blue disabled:opacity-50"
            />
          </div>
        </div>

        {job.running && (
          <div
            data-testid="snapshot-capture-progress"
            className="mt-4 rounded-lg border border-dv-blue/30 bg-dv-blue/5 p-3 text-xs"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-medium text-dv-blue">
                <Loader2 size={14} className="animate-spin" />
                {includeCrc32 ? "Capturing & hashing…" : "Capturing snapshot…"}
              </span>
              <span className="tabular-nums text-dv-text-muted">
                {job.visibleProgress?.done ?? 0} entries
                {(job.visibleProgress?.bytesRead ?? 0) > 0
                  ? ` · ${formatBytes(job.visibleProgress!.bytesRead!)}`
                  : ""}
              </span>
            </div>
            {job.visibleProgress?.currentPath && (
              <div className="mt-1 truncate font-mono text-[11px] text-dv-text-muted">
                {job.visibleProgress.currentPath}
              </div>
            )}
          </div>
        )}

        {completed && (
          <div
            data-testid="snapshot-capture-summary"
            className="mt-4 rounded-lg border border-dv-equal/40 bg-dv-equal/10 p-3 text-xs"
          >
            <div className="flex items-center gap-1.5 font-semibold text-dv-equal">
              <CheckCircle2 size={14} />
              Snapshot saved ({completed.filename})
            </div>
            <div className="mt-1.5 grid grid-cols-2 gap-x-4 gap-y-1 text-dv-text-muted">
              <span>
                Entries: <strong className="text-dv-text">{completed.summary.entries}</strong> (
                {completed.summary.files} files, {completed.summary.dirs} dirs)
              </span>
              <span>
                Data covered:{" "}
                <strong className="text-dv-text">{formatBytes(completed.summary.totalBytes)}</strong>
              </span>
              <span>
                Snapshot size:{" "}
                <strong className="text-dv-text">{formatBytes(completed.compressedBytes)}</strong>
              </span>
              <span>
                Duration:{" "}
                <strong className="text-dv-text">{completed.summary.durationMs} ms</strong>
              </span>
              {completed.summary.errors > 0 && (
                <span className="col-span-2 text-amber-700 dark:text-amber-300">
                  Skipped/unreadable entries: <strong>{completed.summary.errors}</strong>
                </span>
              )}
            </div>
          </div>
        )}

        {error && (
          <p role="alert" data-testid="snapshot-capture-error" className="mt-3 text-xs text-dv-diff">
            {error}
          </p>
        )}

        <div className="mt-5 flex items-center justify-end gap-2">
          {job.running ? (
            <button
              type="button"
              data-testid="snapshot-capture-cancel-btn"
              onClick={job.cancel}
              className="rounded-md border border-dv-border px-3 py-1.5 text-sm font-medium text-dv-diff hover:bg-dv-bg"
            >
              Cancel capture
            </button>
          ) : completed ? (
            <>
              {onCompareWithLive && (
                <button
                  type="button"
                  data-testid="snapshot-open-compare-btn"
                  onClick={() => {
                    onCompareWithLive(
                      completed.snapshotRootPath,
                      rootPath.trim(),
                      completed.header.options.includeCrc32
                    );
                    onClose();
                  }}
                  className="toolbar-btn flex items-center gap-1.5 rounded-md border border-dv-border px-3 py-1.5 text-sm font-medium text-dv-text hover:border-dv-blue"
                >
                  <FolderOpen size={14} /> Compare with live folder
                </button>
              )}
              <button
                type="button"
                data-testid="snapshot-done-btn"
                onClick={onClose}
                className="btn-primary rounded-md px-4 py-1.5 text-sm font-medium text-white"
              >
                Done
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={onClose}
                className="toolbar-btn rounded-md border border-dv-border px-3 py-1.5 text-sm"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="snapshot-start-capture-btn"
                onClick={() => void handleCapture()}
                disabled={!rootPath.trim()}
                className="btn-primary rounded-md px-4 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
              >
                Capture Snapshot
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
