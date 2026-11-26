import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import {
  ArrowLeftRight,
  Check,
  Copy,
  FileText,
  Hash,
  Info,
  RefreshCw,
  Square,
  X,
} from "lucide-react";
import {
  diffFileInfo,
  formatFileInfoForCopy,
  inspectFileInfo,
  streamFileHashes,
  streamTextStats,
  type FileHashEntry,
  type FileInfo,
  type HashStreamProgress,
} from "@/lib/info";
import { useLauncherStore } from "@/stores/launcherStore";

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const selector = [
    "a[href]",
    "button:not([disabled])",
    'input:not([disabled]):not([type="hidden"])',
    "select:not([disabled])",
    "textarea:not([disabled])",
    '[tabindex]:not([tabindex="-1"])',
  ].join(",");
  return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
    (el) => el.offsetParent !== null || el.getBoundingClientRect().width > 0
  );
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to textarea copy
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function FileInfoDialog() {
  const infoOpen = useLauncherStore((s) => s.infoOpen);
  const infoLeft = useLauncherStore((s) => s.infoLeft);
  const infoRight = useLauncherStore((s) => s.infoRight);
  const infoToken = useLauncherStore((s) => s.infoToken);
  const closeFileInfo = useLauncherStore((s) => s.closeFileInfo);
  const openCompareDialog = useLauncherStore((s) => s.openCompareDialog);

  const [leftInfo, setLeftInfo] = useState<FileInfo | null>(null);
  const [rightInfo, setRightInfo] = useState<FileInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshCount, setRefreshCount] = useState(0);

  const [hashProgress, setHashProgress] = useState<HashStreamProgress | null>(null);
  const [hashing, setHashing] = useState(false);
  const [hashError, setHashError] = useState<string | null>(null);
  const hashAbortRef = useRef<AbortController | null>(null);

  const [statsLoading, setStatsLoading] = useState(false);
  const statsAbortRef = useRef<AbortController | null>(null);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const isPair = Boolean(infoLeft && infoRight);

  // Focus capture & restore
  useEffect(() => {
    if (infoOpen) {
      previousFocusRef.current = document.activeElement as HTMLElement | null;
      requestAnimationFrame(() => closeBtnRef.current?.focus());
    } else {
      hashAbortRef.current?.abort();
      statsAbortRef.current?.abort();
      if (previousFocusRef.current && previousFocusRef.current.isConnected) {
        const prev = previousFocusRef.current;
        previousFocusRef.current = null;
        requestAnimationFrame(() => prev.focus());
      }
    }
  }, [infoOpen]);

  // Fast metadata load — never blocks on hashes or full large-file reads.
  useEffect(() => {
    if (!infoOpen || !infoLeft) return;
    hashAbortRef.current?.abort();
    statsAbortRef.current?.abort();
    setHashing(false);
    setHashProgress(null);
    setHashError(null);
    setStatsLoading(false);

    const controller = new AbortController();
    setLoading(true);
    void Promise.all([
      inspectFileInfo(infoLeft, { signal: controller.signal }),
      infoRight ? inspectFileInfo(infoRight, { signal: controller.signal }) : Promise.resolve(null),
    ])
      .then(([l, r]) => {
        if (controller.signal.aborted) return;
        setLeftInfo(l);
        setRightInfo(r);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [infoOpen, infoLeft, infoRight, infoToken, refreshCount]);

  // Keyboard trap + Escape close
  useEffect(() => {
    if (!infoOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeFileInfo();
        return;
      }
      if (e.key === "Tab" && dialogRef.current) {
        const focusables = getFocusableElements(dialogRef.current);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first || !dialogRef.current.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last || !dialogRef.current.contains(document.activeElement)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [infoOpen, closeFileInfo]);

  const handleCopy = useCallback(async (key: string, value: string) => {
    const ok = await copyText(value);
    if (ok) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
    }
  }, []);

  const mergeHashes = (existing: FileHashEntry[] | undefined, added: FileHashEntry[]): FileHashEntry[] => {
    const byAlgo = new Map<string, FileHashEntry>();
    for (const h of existing ?? []) byAlgo.set(h.algorithm, h);
    for (const h of added) byAlgo.set(h.algorithm, h);
    return [...byAlgo.values()];
  };

  const handleComputeHashes = useCallback(
    async (algorithms: readonly ("crc32" | "sha256")[]) => {
      const leftHashable = Boolean(leftInfo && leftInfo.kind !== "folder" && !leftInfo.error && leftInfo.logicalPath);
      const rightHashable = Boolean(rightInfo && rightInfo.kind !== "folder" && !rightInfo.error && rightInfo.logicalPath);
      if (!leftHashable && !rightHashable) return;
      hashAbortRef.current?.abort();
      const controller = new AbortController();
      hashAbortRef.current = controller;
      setHashing(true);
      setHashError(null);
      const initialTotal = leftHashable ? (leftInfo?.size ?? null) : (rightInfo?.size ?? null);
      setHashProgress({ bytesProcessed: 0, totalBytes: initialTotal, percent: 0 });

      try {
        if (leftHashable && leftInfo) {
          const leftHashes = await streamFileHashes(leftInfo.logicalPath, {
            algorithms,
            totalBytes: leftInfo.size,
            signal: controller.signal,
            onProgress: (p) => setHashProgress(p),
          });
          if (controller.signal.aborted) return;
          setLeftInfo((prev) =>
            prev ? { ...prev, hashes: mergeHashes(prev.hashes, leftHashes) } : prev
          );
        }

        if (rightHashable && rightInfo) {
          const rightHashes = await streamFileHashes(rightInfo.logicalPath, {
            algorithms,
            totalBytes: rightInfo.size,
            signal: controller.signal,
            onProgress: (p) => setHashProgress(p),
          });
          if (controller.signal.aborted) return;
          setRightInfo((prev) =>
            prev ? { ...prev, hashes: mergeHashes(prev.hashes, rightHashes) } : prev
          );
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          setHashError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!controller.signal.aborted) {
          setHashing(false);
          setHashProgress(null);
        }
      }
    },
    [leftInfo, rightInfo]
  );

  const handleCancelHashes = useCallback(() => {
    hashAbortRef.current?.abort();
    setHashing(false);
    setHashProgress(null);
  }, []);

  const handleComputeTextStats = useCallback(async () => {
    if (!leftInfo) return;
    statsAbortRef.current?.abort();
    const controller = new AbortController();
    statsAbortRef.current = controller;
    setStatsLoading(true);
    try {
      if (leftInfo.textStatsDeferred && leftInfo.logicalPath) {
        const res = await streamTextStats(leftInfo.logicalPath, {
          encoding: leftInfo.encoding?.charset,
          totalBytes: leftInfo.size,
          signal: controller.signal,
        });
        if (!controller.signal.aborted) {
          setLeftInfo((prev) =>
            prev
              ? {
                  ...prev,
                  textStats: res.textStats,
                  lineEndings: res.lineEndings,
                  textStatsDeferred: false,
                }
              : prev
          );
        }
      }
      if (rightInfo?.textStatsDeferred && rightInfo.logicalPath) {
        const res = await streamTextStats(rightInfo.logicalPath, {
          encoding: rightInfo.encoding?.charset,
          totalBytes: rightInfo.size,
          signal: controller.signal,
        });
        if (!controller.signal.aborted) {
          setRightInfo((prev) =>
            prev
              ? {
                  ...prev,
                  textStats: res.textStats,
                  lineEndings: res.lineEndings,
                  textStatsDeferred: false,
                }
              : prev
          );
        }
      }
    } finally {
      if (!controller.signal.aborted) setStatsLoading(false);
    }
  }, [leftInfo, rightInfo]);

  const rows = useMemo(() => diffFileInfo(leftInfo, rightInfo), [leftInfo, rightInfo]);
  const diffCount = useMemo(() => rows.filter((r) => r.differs).length, [rows]);

  if (!infoOpen) return null;

  const canHash = Boolean(
    (leftInfo && leftInfo.kind !== "folder" && !leftInfo.error) ||
      (rightInfo && rightInfo.kind !== "folder" && !rightInfo.error)
  );
  const hasDeferredStats = Boolean(leftInfo?.textStatsDeferred || rightInfo?.textStatsDeferred);

  const useInCompare = (slot: "left" | "right") => {
    const targetRef = leftInfo?.ref ?? infoLeft;
    if (!targetRef) return;
    const mode = leftInfo?.kind === "folder" ? "folders" : "files";
    closeFileInfo();
    openCompareDialog({
      mode,
      [slot]: targetRef,
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-0 sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeFileInfo();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="file-info-dialog-title"
        data-testid="file-info-dialog"
        className="flex h-full w-full flex-col bg-bc-panel text-bc-text shadow-2xl sm:h-auto sm:max-h-[88vh] sm:max-w-3xl sm:rounded-xl sm:border sm:border-bc-border"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-bc-border px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <Info size={18} className="shrink-0 text-bc-blue" aria-hidden="true" />
            <div className="min-w-0">
              <h2 id="file-info-dialog-title" className="truncate text-base font-semibold">
                {isPair ? "Comparison File Info" : `File Info — ${leftInfo?.displayName ?? ""}`}
              </h2>
              <p className="text-xs text-bc-text-muted">
                {isPair
                  ? `${diffCount} metadata difference${diffCount === 1 ? "" : "s"} · read-only`
                  : "Read-only metadata inspector"}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-testid="file-info-refresh-btn"
              onClick={() => setRefreshCount((c) => c + 1)}
              disabled={loading}
              title="Refresh metadata"
              className="toolbar-btn inline-flex items-center gap-1 rounded-md border border-bc-border px-2 py-1 text-xs text-bc-text-muted hover:text-bc-text"
            >
              <RefreshCw size={13} className={loading ? "animate-spin" : ""} />
              <span>Refresh</span>
            </button>
            <button
              type="button"
              data-testid="file-info-copy-all-btn"
              onClick={() => void handleCopy("__all__", formatFileInfoForCopy(leftInfo, rightInfo))}
              className="toolbar-btn inline-flex items-center gap-1 rounded-md border border-bc-border px-2 py-1 text-xs text-bc-text-muted hover:text-bc-text"
            >
              {copiedKey === "__all__" ? <Check size={13} className="text-bc-equal" /> : <Copy size={13} />}
              <span>{copiedKey === "__all__" ? "Copied" : "Copy all"}</span>
            </button>
            <button
              ref={closeBtnRef}
              type="button"
              onClick={closeFileInfo}
              aria-label="Close File Info"
              className="toolbar-btn rounded-md p-1.5 text-bc-text-muted hover:text-bc-text"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {leftInfo?.error && (
            <div
              role="alert"
              className="mb-3 rounded-md border border-bc-diff/40 bg-bc-diff/10 px-3 py-2 text-xs text-bc-diff"
            >
              {leftInfo.error}
            </div>
          )}

          {/* Metadata table */}
          <div className="overflow-x-auto rounded-lg border border-bc-border">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-bc-border bg-bc-bg/80 text-[11px] uppercase tracking-wider text-bc-text-muted">
                  <th className="w-36 px-3 py-2 font-semibold">Property</th>
                  <th className="px-3 py-2 font-semibold">
                    {isPair ? `Left (${leftInfo?.displayName ?? "—"})` : "Value"}
                  </th>
                  {isPair && (
                    <th className="px-3 py-2 font-semibold">
                      Right ({rightInfo?.displayName ?? "—"})
                    </th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-bc-border/60">
                {rows.map((row) => (
                  <tr
                    key={row.key}
                    data-testid={`file-info-row-${row.key}`}
                    data-differs={row.differs ? "true" : undefined}
                    className={clsx(
                      row.differs && "bg-amber-500/10"
                    )}
                  >
                    <td className="px-3 py-2 align-top font-medium text-bc-text-muted">
                      <div className="flex flex-col gap-0.5">
                        <span>{row.label}</span>
                        {row.differs && row.diffNote && (
                          <span
                            data-testid={`file-info-diff-${row.key}`}
                            className="inline-block w-fit rounded bg-amber-500/20 px-1.5 py-px text-[10px] font-medium text-amber-800 dark:text-amber-300"
                          >
                            {row.diffNote}
                          </span>
                        )}
                      </div>
                    </td>

                    <td className="px-3 py-2 align-top">
                      <MetadataCell
                        value={row.leftValue}
                        unavailableReason={row.leftUnavailableReason}
                        copyKey={`left:${row.key}`}
                        copiedKey={copiedKey}
                        onCopy={handleCopy}
                        testId={`file-info-val-left-${row.key}`}
                      />
                    </td>

                    {isPair && (
                      <td className="px-3 py-2 align-top">
                        <MetadataCell
                          value={row.rightValue}
                          unavailableReason={row.rightUnavailableReason}
                          copyKey={`right:${row.key}`}
                          copiedKey={copiedKey}
                          onCopy={handleCopy}
                          testId={`file-info-val-right-${row.key}`}
                        />
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* On-demand hashes & large-file text stats */}
          <div className="mt-4 flex flex-col gap-2 rounded-lg border border-bc-border bg-bc-bg/60 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-bc-text">
                <Hash size={14} className="text-bc-blue" />
                <span>Checksums (computed on demand)</span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {canHash && !hashing && (
                  <>
                    <button
                      type="button"
                      data-testid="file-info-compute-crc32-btn"
                      onClick={() => void handleComputeHashes(["crc32"])}
                      className="toolbar-btn rounded-md border border-bc-border bg-bc-panel px-2.5 py-1 text-xs font-medium text-bc-text hover:border-bc-blue"
                    >
                      Compute CRC-32
                    </button>
                    <button
                      type="button"
                      data-testid="file-info-compute-sha256-btn"
                      onClick={() => void handleComputeHashes(["sha256"])}
                      className="toolbar-btn rounded-md border border-bc-border bg-bc-panel px-2.5 py-1 text-xs font-medium text-bc-text hover:border-bc-blue"
                    >
                      Compute SHA-256
                    </button>
                    <button
                      type="button"
                      data-testid="file-info-compute-all-hashes-btn"
                      onClick={() => void handleComputeHashes(["crc32", "sha256"])}
                      className="toolbar-btn rounded-md border border-bc-blue/40 bg-bc-blue/10 px-2.5 py-1 text-xs font-medium text-bc-blue hover:bg-bc-blue/20"
                    >
                      Compute both
                    </button>
                  </>
                )}
                {hashing && (
                  <button
                    type="button"
                    data-testid="file-info-cancel-hash-btn"
                    onClick={handleCancelHashes}
                    className="toolbar-btn inline-flex items-center gap-1 rounded-md border border-bc-diff/50 px-2.5 py-1 text-xs font-medium text-bc-diff"
                  >
                    <Square size={11} /> Cancel
                  </button>
                )}
              </div>
            </div>

            {hashing && hashProgress && (
              <div className="flex items-center gap-2 text-xs text-bc-text-muted">
                <div
                  role="progressbar"
                  aria-label="Hash computation progress"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={hashProgress.percent ?? 0}
                  className="h-1.5 flex-1 overflow-hidden rounded-full bg-bc-border"
                >
                  <div
                    className="h-full bg-bc-blue transition-all"
                    style={{ width: `${hashProgress.percent ?? 50}%` }}
                  />
                </div>
                <span className="font-mono tabular-nums">
                  {hashProgress.percent !== null ? `${hashProgress.percent}%` : `${hashProgress.bytesProcessed} B`}
                </span>
              </div>
            )}

            {hashError && (
              <p role="alert" className="text-xs text-bc-diff">
                {hashError}
              </p>
            )}

            {hasDeferredStats && (
              <div className="mt-1 flex items-center justify-between gap-2 border-t border-bc-border/60 pt-2">
                <span className="inline-flex items-center gap-1.5 text-xs text-bc-text-muted">
                  <FileText size={13} /> Large file — text statistics are deferred to keep File Info instant.
                </span>
                <button
                  type="button"
                  data-testid="file-info-compute-stats-btn"
                  disabled={statsLoading}
                  onClick={() => void handleComputeTextStats()}
                  className="toolbar-btn rounded-md border border-bc-border bg-bc-panel px-2.5 py-1 text-xs text-bc-text hover:border-bc-blue"
                >
                  {statsLoading ? "Counting…" : "Count lines & words"}
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-bc-border px-5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="file-info-use-left-btn"
              onClick={() => useInCompare("left")}
              className="toolbar-btn inline-flex items-center gap-1 rounded-md border border-bc-border px-2.5 py-1 text-xs font-medium text-bc-text hover:border-bc-blue"
            >
              <ArrowLeftRight size={12} /> Use as Left
            </button>
            <button
              type="button"
              data-testid="file-info-use-right-btn"
              onClick={() => useInCompare("right")}
              className="toolbar-btn inline-flex items-center gap-1 rounded-md border border-bc-border px-2.5 py-1 text-xs font-medium text-bc-text hover:border-bc-blue"
            >
              <ArrowLeftRight size={12} /> Use as Right
            </button>
          </div>

          <button
            type="button"
            data-testid="file-info-close-btn"
            onClick={closeFileInfo}
            className="toolbar-btn rounded-lg border border-bc-border px-3 py-1.5 text-sm font-medium text-bc-text"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

function MetadataCell({
  value,
  unavailableReason,
  copyKey,
  copiedKey,
  onCopy,
  testId,
}: {
  value: string | null;
  unavailableReason?: string;
  copyKey: string;
  copiedKey: string | null;
  onCopy: (key: string, value: string) => Promise<void>;
  testId: string;
}) {
  if (value === null) {
    return (
      <div data-testid={testId} className="flex flex-col gap-0.5 text-bc-text-muted">
        <span className="italic">Not available</span>
        {unavailableReason && (
          <span className="text-[11px] opacity-80">{unavailableReason}</span>
        )}
      </div>
    );
  }

  const copied = copiedKey === copyKey;
  return (
    <div data-testid={testId} className="group flex items-start justify-between gap-2">
      <span dir="auto" className="break-all font-mono text-[11px] text-bc-text">
        {value}
      </span>
      <button
        type="button"
        data-testid={`${testId}-copy`}
        onClick={() => void onCopy(copyKey, value)}
        aria-label={copied ? "Copied" : "Copy value"}
        title={copied ? "Copied" : "Copy"}
        className="toolbar-btn shrink-0 rounded p-0.5 text-bc-text-muted opacity-70 hover:text-bc-text group-hover:opacity-100"
      >
        {copied ? <Check size={12} className="text-bc-equal" /> : <Copy size={12} />}
      </button>
    </div>
  );
}
