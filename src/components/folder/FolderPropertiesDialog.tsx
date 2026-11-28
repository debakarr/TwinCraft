import { useState, useEffect } from "react";
import { X, Clock, Shield } from "lucide-react";
import { formatBytes, formatTimestamp } from "@/lib/format";
import { formatUnixMode, formatWindowsAttrs } from "@/lib/folder";
import type { FsPath } from "@/lib/fs";
import type { FolderEntry } from "@/types";

export interface SideCapabilities {
  path?: FsPath;
  canTouch: boolean;
  canChmod: boolean;
}

export interface FolderPropertiesDialogProps {
  entry: FolderEntry;
  leftCaps: SideCapabilities;
  rightCaps: SideCapabilities;
  readOnly: boolean;
  onTouch: (side: "left" | "right", mtimeMs: number) => Promise<void>;
  onChmod: (side: "left" | "right", mode: number) => Promise<void>;
  onClose: () => void;
}

function toDatetimeLocalValue(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function FolderPropertiesDialog({
  entry,
  leftCaps,
  rightCaps,
  readOnly,
  onTouch,
  onChmod,
  onClose,
}: FolderPropertiesDialogProps) {
  const defaultSide: "left" | "right" = entry.left ? "left" : "right";
  const [activeSide, setActiveSide] = useState<"left" | "right">(defaultSide);
  const sideInfo = activeSide === "left" ? entry.left : entry.right;
  const sideCaps = activeSide === "left" ? leftCaps : rightCaps;

  const [mtimeInput, setMtimeInput] = useState(() =>
    toDatetimeLocalValue(sideInfo?.mtimeMs ?? (activeSide === "left" ? entry.left_modified : entry.right_modified))
  );
  const [modeInput, setModeInput] = useState(() =>
    sideInfo?.mode !== undefined ? (sideInfo.mode & 0o7777).toString(8).padStart(4, "0") : "0644"
  );
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  useEffect(() => {
    const info = activeSide === "left" ? entry.left : entry.right;
    const mod = info?.mtimeMs ?? (activeSide === "left" ? entry.left_modified : entry.right_modified);
    setMtimeInput(toDatetimeLocalValue(mod));
    setModeInput(info?.mode !== undefined ? (info.mode & 0o7777).toString(8).padStart(4, "0") : "0644");
    setErrMsg(null);
  }, [activeSide, entry]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const handleApplyTouch = async (overrideMs?: number) => {
    const ms = overrideMs ?? Date.parse(mtimeInput);
    if (!Number.isFinite(ms) || ms < 0) {
      setErrMsg("Enter a valid date and time.");
      return;
    }
    setBusy(true);
    setErrMsg(null);
    try {
      await onTouch(activeSide, ms);
      setMtimeInput(toDatetimeLocalValue(ms));
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleApplyChmod = async () => {
    const trimmed = modeInput.trim();
    if (!/^[0-7]{3,4}$/.test(trimmed)) {
      setErrMsg("Enter a 3- or 4-digit octal mode (e.g. 0644 or 0755).");
      return;
    }
    const parsed = parseInt(trimmed, 8);
    setBusy(true);
    setErrMsg(null);
    try {
      await onChmod(activeSide, parsed);
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="absolute inset-0 z-40 flex items-center justify-center bg-black/45 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="folder-properties-title"
        data-testid="folder-properties-dialog"
        className="w-full max-w-lg rounded-lg border border-dv-border bg-dv-panel shadow-xl"
      >
        <div className="flex items-center justify-between border-b border-dv-border px-4 py-3">
          <div>
            <h3 id="folder-properties-title" className="font-semibold text-sm">
              Properties &amp; Attributes
            </h3>
            <p className="font-mono text-xs text-dv-text-muted">{entry.relative_path}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close properties dialog"
            className="rounded p-1 text-dv-text-muted hover:bg-dv-border/40 hover:text-dv-text"
          >
            <X size={15} />
          </button>
        </div>

        <div className="p-4 space-y-4 text-xs">
          {/* Side selector */}
          <div className="flex items-center gap-2">
            <span className="text-dv-text-muted">Side:</span>
            <div className="inline-flex rounded border border-dv-border overflow-hidden">
              <button
                type="button"
                disabled={!entry.left && entry.status === "right_only"}
                onClick={() => setActiveSide("left")}
                className={`px-3 py-1 ${
                  activeSide === "left"
                    ? "bg-dv-blue text-white font-medium"
                    : "text-dv-text-muted hover:text-dv-text disabled:opacity-40"
                }`}
              >
                Left
              </button>
              <button
                type="button"
                disabled={!entry.right && entry.status === "left_only"}
                onClick={() => setActiveSide("right")}
                className={`px-3 py-1 border-l border-dv-border ${
                  activeSide === "right"
                    ? "bg-dv-blue text-white font-medium"
                    : "text-dv-text-muted hover:text-dv-text disabled:opacity-40"
                }`}
              >
                Right
              </button>
            </div>
          </div>

          {/* Metadata table */}
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 rounded border border-dv-border/60 bg-dv-bg/40 p-3">
            <div>
              <dt className="text-dv-text-muted">Kind</dt>
              <dd className="font-mono text-dv-text">{sideInfo?.kind ?? (entry.is_directory ? "dir" : "file")}</dd>
            </div>
            <div>
              <dt className="text-dv-text-muted">Size</dt>
              <dd className="font-mono tabular-nums text-dv-text">
                {entry.is_directory
                  ? "Directory"
                  : formatBytes(sideInfo?.size ?? (activeSide === "left" ? entry.left_size : entry.right_size) ?? 0)}
              </dd>
            </div>
            <div>
              <dt className="text-dv-text-muted">Modified</dt>
              <dd className="font-mono tabular-nums text-dv-text">
                {formatTimestamp(sideInfo?.mtimeMs ?? (activeSide === "left" ? entry.left_modified : entry.right_modified) ?? 0)}
              </dd>
            </div>
            <div>
              <dt className="text-dv-text-muted">Mode</dt>
              <dd className="font-mono text-dv-text">
                {sideInfo?.mode !== undefined
                  ? `${formatUnixMode(sideInfo.mode)} (${(sideInfo.mode & 0o7777).toString(8).padStart(4, "0")})`
                  : "Not supported"}
              </dd>
            </div>
            <div>
              <dt className="text-dv-text-muted">Owner / Group</dt>
              <dd className="font-mono text-dv-text">
                {sideInfo?.uid !== undefined || sideInfo?.gid !== undefined
                  ? `${sideInfo?.uid ?? "—"} : ${sideInfo?.gid ?? "—"} (read-only)`
                  : "—"}
              </dd>
            </div>
            <div>
              <dt className="text-dv-text-muted">Attributes</dt>
              <dd className="font-mono text-dv-text">
                {sideInfo?.attrs !== undefined ? formatWindowsAttrs(sideInfo.attrs) : "—"}
              </dd>
            </div>
            {sideInfo?.linkTarget && (
              <div className="col-span-2">
                <dt className="text-dv-text-muted">Symlink target</dt>
                <dd className="font-mono text-dv-text break-all">{sideInfo.linkTarget}</dd>
              </div>
            )}
          </dl>

          {/* Touch (modify timestamp) */}
          <div className="space-y-1.5 rounded border border-dv-border/60 p-3">
            <div className="flex items-center gap-1.5 font-medium text-dv-text">
              <Clock size={13} /> Timestamp (Touch)
            </div>
            {!readOnly && sideCaps.canTouch ? (
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="datetime-local"
                  value={mtimeInput}
                  onChange={(e) => setMtimeInput(e.target.value)}
                  data-testid="properties-mtime-input"
                  className="flex-1 rounded border border-dv-border bg-dv-bg px-2 py-1 font-mono text-xs outline-none focus:border-dv-blue"
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleApplyTouch(Date.now())}
                  className="toolbar-btn rounded border border-dv-border px-2 py-1 text-xs"
                >
                  Now
                </button>
                <button
                  type="button"
                  disabled={busy}
                  data-testid="properties-touch-apply"
                  onClick={() => void handleApplyTouch()}
                  className="btn-primary rounded px-2.5 py-1 text-xs font-medium text-white"
                >
                  Update
                </button>
              </div>
            ) : (
              <p className="text-dv-text-muted">
                {readOnly
                  ? "Session is read-only / locked."
                  : "This filesystem provider does not support changing modification timestamps."}
              </p>
            )}
          </div>

          {/* Chmod (permissions) */}
          <div className="space-y-1.5 rounded border border-dv-border/60 p-3">
            <div className="flex items-center gap-1.5 font-medium text-dv-text">
              <Shield size={13} /> Permissions (POSIX mode)
            </div>
            {!readOnly && sideCaps.canChmod ? (
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={modeInput}
                  onChange={(e) => setModeInput(e.target.value)}
                  placeholder="0644"
                  data-testid="properties-mode-input"
                  className="w-28 rounded border border-dv-border bg-dv-bg px-2 py-1 font-mono text-xs outline-none focus:border-dv-blue"
                />
                <button
                  type="button"
                  disabled={busy}
                  data-testid="properties-chmod-apply"
                  onClick={() => void handleApplyChmod()}
                  className="btn-primary rounded px-2.5 py-1 text-xs font-medium text-white"
                >
                  Apply mode
                </button>
              </div>
            ) : (
              <p className="text-dv-text-muted">
                {readOnly
                  ? "Session is read-only / locked."
                  : "This filesystem provider does not support editing POSIX permissions."}
              </p>
            )}
          </div>

          {errMsg && <p className="text-dv-diff">{errMsg}</p>}
        </div>

        <div className="flex justify-end border-t border-dv-border px-4 py-2.5">
          <button
            type="button"
            onClick={onClose}
            className="toolbar-btn rounded-md border border-dv-border px-3 py-1.5 text-sm"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
