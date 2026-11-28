import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { RestoreBanner } from "@/components/RestoreBanner";
import { useSessionFeedback } from "@/components/feedback";
import { StatusIcon } from "@/components/StatusIcon";
import { compareFolders, defaultFolderOptions, pickFolder } from "@/lib/api";
import { aliveOrEmpty, deadDisplayNames, displayName } from "@/lib/fileStore";
import { formatBytes, formatTimestamp } from "@/lib/format";
import {
  buildArchiveRootPath,
  DEFAULT_ARCHIVE_OPEN_SETTINGS,
  detectArchiveFormatFromPath,
  detectArchiveFormatFromSample,
  extractArchiveEntries,
  formatFsError,
  fsRegistry,
  getSupportedArchiveFormat,
  isArchiveConflictError,
  isArchivePath,
  joinFsPath,
  openArchiveReader,
  readPathSample,
  type ArchiveOpenBehavior,
  type ArchiveProgress,
  type ArchiveWarning,
  type ExtractConflictPolicy,
  type FsPath,
  type SupportedArchiveFormat,
} from "@/lib/fs";
import { LOCKED_TOOLTIP } from "@/lib/sessions";
import { resolveFormat } from "@/lib/formats";
import {
  createSession,
  makeSessionInput,
  type InputSlot,
  type SessionInput,
  type ViewProps,
} from "@/lib/views";
import { useAppStore } from "@/stores/appStore";
import type { FolderCompareResult, FolderEntry } from "@/types";
import { clsx } from "clsx";
import {
  Archive,
  Binary,
  ChevronDown,
  ChevronRight,
  Download,
  FileText,
  FolderOpen,
  Lock,
  Settings2,
  TriangleAlert,
  X,
} from "lucide-react";

const ARCHIVE_FORMATS_LIST: ReadonlyArray<{ format: SupportedArchiveFormat; label: string }> = [
  { format: "zip", label: "ZIP (.zip)" },
  { format: "tar", label: "TAR (.tar)" },
  { format: "tar.gz", label: "TAR.GZ (.tar.gz, .tgz)" },
  { format: "gz", label: "GZIP (.gz)" },
];

interface ResolvedArchiveSide {
  filePath: FsPath;
  rootPath: FsPath;
  format: SupportedArchiveFormat;
  warnings: readonly ArchiveWarning[];
}

async function resolveArchiveSide(
  path: FsPath,
  signal?: AbortSignal
): Promise<ResolvedArchiveSide> {
  // If already a compound archive root (`zip+...://...!`), keep it directly.
  if (isArchivePath(path) && (path.endsWith("!") || path.endsWith("!/"))) {
    const cleanRoot = path.endsWith("!/") ? path.slice(0, -1) : path;
    const scheme = cleanRoot.slice(0, cleanRoot.indexOf("+")).toLowerCase();
    const format: SupportedArchiveFormat =
      scheme === "tar"
        ? "tar"
        : scheme === "tar.gz" || scheme === "tgz"
          ? "tar.gz"
          : scheme === "gz"
            ? "gz"
            : "zip";
    return { filePath: cleanRoot, rootPath: cleanRoot, format, warnings: [] };
  }

  let sample: Uint8Array | undefined;
  try {
    sample = await readPathSample(path, 512, { signal });
  } catch {
    // Let openArchiveReader report the typed FsError.
  }

  const detected =
    (sample && sample.byteLength > 0 ? detectArchiveFormatFromSample(sample, path) : null) ??
    detectArchiveFormatFromPath(path);
  if (detected && !detected.supported) {
    throw new Error(detected.unsupportedReason ?? `Archive format "${detected.format}" is not supported.`);
  }

  const reader = await openArchiveReader(path, {
    format: detected?.supported ? (detected.format as SupportedArchiveFormat) : undefined,
    signal,
  });
  try {
    await reader.list();
    const format = reader.format as SupportedArchiveFormat;
    const warnings = [...(reader.warnings ?? [])];
    return {
      filePath: path,
      rootPath: buildArchiveRootPath(format, path),
      format,
      warnings,
    };
  } finally {
    await reader.close();
  }
}

async function buildSingleArchiveTree(
  rootPath: FsPath,
  side: "left" | "right",
  signal?: AbortSignal
): Promise<FolderCompareResult> {
  const { provider } = fsRegistry.resolve(rootPath);
  const stats = {
    equal: 0,
    different: 0,
    left_only: 0,
    right_only: 0,
    folders_compared: 0,
  };

  const walk = async (dirPath: FsPath, relPrefix: string): Promise<FolderEntry[]> => {
    const items = await provider.list(dirPath, { signal });
    const out: FolderEntry[] = [];
    for (const item of items) {
      const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      if (item.kind === "dir") {
        const children = await walk(item.path, rel);
        stats.folders_compared++;
        out.push({
          name: item.name,
          relative_path: rel,
          is_directory: true,
          status: side === "left" ? "folder_left_only" : "folder_right_only",
          left_size: null,
          right_size: null,
          left_modified: null,
          right_modified: null,
          children,
        });
      } else {
        if (side === "left") stats.left_only++;
        else stats.right_only++;
        out.push({
          name: item.name,
          relative_path: rel,
          is_directory: false,
          status: side === "left" ? "left_only" : "right_only",
          left_size: side === "left" ? (item.size ?? 0) : null,
          right_size: side === "right" ? (item.size ?? 0) : null,
          left_modified: side === "left" ? (item.mtimeMs ?? null) : null,
          right_modified: side === "right" ? (item.mtimeMs ?? null) : null,
          children: [],
        });
      }
    }
    out.sort((a, b) =>
      a.is_directory !== b.is_directory ? (a.is_directory ? -1 : 1) : a.name.localeCompare(b.name)
    );
    return out;
  };

  const entries = await walk(rootPath, "");
  return { entries, stats };
}

export function ArchiveCompareView({ session, onUpdateSession, onOpen }: ViewProps) {
  const [leftPath, setLeftPath] = useState(() => aliveOrEmpty(session.inputs.left?.path));
  const [rightPath, setRightPath] = useState(() => aliveOrEmpty(session.inputs.right?.path));
  const [unrestorable] = useState(() =>
    deadDisplayNames([session.inputs.left?.path, session.inputs.right?.path])
  );

  const [leftSide, setLeftSide] = useState<ResolvedArchiveSide | null>(null);
  const [rightSide, setRightSide] = useState<ResolvedArchiveSide | null>(null);
  const [result, setResult] = useState<FolderCompareResult | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const { error, statusMsg, setError, setStatusMsg } = useSessionFeedback({
    sessionId: session.id,
    category: "scan",
    operation: "archive.compare",
    onResetView: () => {
      setExpanded(new Set());
      setSelected(null);
    },
  });
  const [showSettings, setShowSettings] = useState(false);
  const [extractProgress, setExtractProgress] = useState<ArchiveProgress | null>(null);
  const [extractConflict, setExtractConflict] = useState<{
    archiveRoot: FsPath;
    destinationDir: FsPath;
    entryPaths?: string[];
    conflicts: readonly string[];
  } | null>(null);
  const extractAbortRef = useRef<AbortController | null>(null);

  const archiveOpenSettings = useAppStore((s) => s.archiveOpenSettings ?? DEFAULT_ARCHIVE_OPEN_SETTINGS);
  const setArchiveOpenBehavior = useAppStore((s) => s.setArchiveOpenBehavior);

  const isDual = Boolean(leftPath && rightPath);

  const loadArchives = useCallback(async () => {
    if (!leftPath && !rightPath) {
      setLeftSide(null);
      setRightSide(null);
      setResult(null);
      setError(null);
      return;
    }

    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    setStatusMsg(null);

    try {
      const [resolvedLeft, resolvedRight] = await Promise.all([
        leftPath ? resolveArchiveSide(leftPath, ctrl.signal) : Promise.resolve(null),
        rightPath ? resolveArchiveSide(rightPath, ctrl.signal) : Promise.resolve(null),
      ]);
      if (ctrl.signal.aborted) return;
      setLeftSide(resolvedLeft);
      setRightSide(resolvedRight);

      let cmp: FolderCompareResult;
      if (resolvedLeft && resolvedRight) {
        cmp = await compareFolders(
          resolvedLeft.rootPath,
          resolvedRight.rootPath,
          { ...defaultFolderOptions, include_hidden: true, respect_gitignore: false },
          { signal: ctrl.signal }
        );
      } else if (resolvedLeft) {
        cmp = await buildSingleArchiveTree(resolvedLeft.rootPath, "left", ctrl.signal);
      } else if (resolvedRight) {
        cmp = await buildSingleArchiveTree(resolvedRight.rootPath, "right", ctrl.signal);
      } else {
        cmp = {
          entries: [],
          stats: { equal: 0, different: 0, left_only: 0, right_only: 0, folders_compared: 0 },
        };
      }
      if (ctrl.signal.aborted) return;

      // Expand top-level folders by default for quick inspection
      const initialExpanded = new Set<string>();
      for (const e of cmp.entries) {
        if (e.is_directory) initialExpanded.add(e.relative_path);
      }
      setExpanded(initialExpanded);
      setResult(cmp);
    } catch (err) {
      if (!ctrl.signal.aborted) {
        setError(formatFsError(err));
        setResult(null);
      }
    } finally {
      if (!ctrl.signal.aborted) setLoading(false);
    }
  }, [leftPath, rightPath]);

  useEffect(() => {
    void loadArchives();
  }, [loadArchives]);

  const handleLeftChange = useCallback(
    (p: string) => {
      setLeftPath(p);
      onUpdateSession({
        inputs: {
          ...session.inputs,
          ...(p ? { left: makeSessionInput("left", p, undefined, "file") } : { left: undefined }),
        },
      });
    },
    [onUpdateSession, session.inputs]
  );

  const handleRightChange = useCallback(
    (p: string) => {
      setRightPath(p);
      onUpdateSession({
        inputs: {
          ...session.inputs,
          ...(p ? { right: makeSessionInput("right", p, undefined, "file") } : { right: undefined }),
        },
      });
    },
    [onUpdateSession, session.inputs]
  );

  const warnings = useMemo(
    () => [...(leftSide?.warnings ?? []), ...(rightSide?.warnings ?? [])],
    [leftSide, rightSide]
  );

  const flatRows = useMemo(() => {
    if (!result) return [];
    const out: Array<{ entry: FolderEntry; depth: number }> = [];
    const walk = (entries: FolderEntry[], depth: number) => {
      for (const entry of entries) {
        out.push({ entry, depth });
        if (entry.is_directory && expanded.has(entry.relative_path)) {
          walk(entry.children, depth + 1);
        }
      }
    };
    walk(result.entries, 0);
    return out;
  }, [result, expanded]);

  const toggleExpand = useCallback((relPath: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
  }, []);

  const handleOpenEntry = useCallback(
    async (entry: FolderEntry) => {
      if (entry.is_directory) {
        toggleExpand(entry.relative_path);
        return;
      }
      const hasLeft =
        Boolean(leftSide) &&
        entry.status !== "right_only" &&
        entry.status !== "folder_right_only";
      const hasRight =
        Boolean(rightSide) &&
        entry.status !== "left_only" &&
        entry.status !== "folder_left_only";

      const leftEntryPath = hasLeft && leftSide ? joinFsPath(leftSide.rootPath, entry.relative_path) : undefined;
      const rightEntryPath =
        hasRight && rightSide ? joinFsPath(rightSide.rootPath, entry.relative_path) : undefined;
      const primaryPath = leftEntryPath ?? rightEntryPath;
      if (!primaryPath) return;

      try {
        setError(null);
        const sample = await readPathSample(primaryPath, 8192);
        const nestedFormat = getSupportedArchiveFormat(entry.name, sample);
        const inputs: Partial<Record<InputSlot, SessionInput>> = {};
        if (leftEntryPath) inputs.left = makeSessionInput("left", leftEntryPath, entry.name, "file");
        if (rightEntryPath) inputs.right = makeSessionInput("right", rightEntryPath, entry.name, "file");

        // Nested archive: open another Archive Compare session directly!
        if (nestedFormat) {
          onOpen(
            createSession(inputs, {
              view: "archive",
              formatId: "archive.bundle",
              ...(session.readOnly ? { readOnly: true } : {}),
              title: entry.name,
              sample,
            })
          );
          return;
        }

        const format = resolveFormat({ path: entry.name, sample });
        const singleSided = Boolean(leftEntryPath) !== Boolean(rightEntryPath);
        onOpen(
          createSession(inputs, {
            view: singleSided && format.view === "text" ? "editor" : undefined,
            formatId: format.id,
            ...(session.readOnly || singleSided ? { readOnly: true } : {}),
            sample,
          })
        );
      } catch (err) {
        setError(formatFsError(err));
      }
    },
    [leftSide, rightSide, onOpen, toggleExpand, session.readOnly]
  );

  const handleOpenAsFolderCompare = useCallback(() => {
    if (!leftSide || !rightSide) return;
    onOpen(
      createSession(
        {
          left: makeSessionInput("left", leftSide.rootPath, displayName(leftSide.filePath), "folder"),
          right: makeSessionInput("right", rightSide.rootPath, displayName(rightSide.filePath), "folder"),
        },
        {
          view: "folder",
          ...(session.readOnly ? { readOnly: true } : {}),
          title: `${displayName(leftSide.filePath)} ↔ ${displayName(rightSide.filePath)}`,
        }
      )
    );
  }, [leftSide, rightSide, onOpen, session.readOnly]);

  const handleOpenInHex = useCallback(() => {
    onOpen(
      createSession(session.inputs, {
        view: "hex",
        formatId: "hex.binary",
      })
    );
  }, [session.inputs, onOpen]);

  const runExtract = useCallback(
    async (
      archiveRoot: FsPath,
      destinationDir: FsPath,
      entryPaths: string[] | undefined,
      onConflict: ExtractConflictPolicy
    ) => {
      const ctrl = new AbortController();
      extractAbortRef.current = ctrl;
      setExtractProgress({ doneEntries: 0, totalEntries: 0, doneBytes: 0, totalBytes: 0 });
      try {
        const res = await extractArchiveEntries({
          archiveRoot,
          destinationDir,
          ...(entryPaths ? { entryPaths } : {}),
          onConflict,
          locked: Boolean(session.readOnly),
          signal: ctrl.signal,
          onProgress: setExtractProgress,
        });
        const skippedNote =
          res.skippedPaths.length > 0 ? `, skipped ${res.skippedPaths.length} existing` : "";
        setStatusMsg(
          `Extracted ${res.extractedFiles} file(s)${skippedNote} (${formatBytes(res.bytesWritten)}) to ${displayName(destinationDir)}`
        );
      } catch (err) {
        if (isArchiveConflictError(err)) {
          setExtractConflict({
            archiveRoot,
            destinationDir,
            entryPaths,
            conflicts: err.conflicts,
          });
          return;
        }
        setError(formatFsError(err));
      } finally {
        extractAbortRef.current = null;
        setExtractProgress(null);
      }
    },
    [session.readOnly]
  );

  const handleExtract = useCallback(async () => {
    const activeSide = leftSide ?? rightSide;
    if (!activeSide) return;
    setError(null);
    setStatusMsg(null);
    if (session.readOnly) {
      setError(LOCKED_TOOLTIP);
      return;
    }
    const dest = await pickFolder("Select destination folder for extraction");
    if (!dest) return;
    await runExtract(activeSide.rootPath, dest, selected ? [selected] : undefined, "fail");
  }, [leftSide, rightSide, selected, session.readOnly, runExtract]);

  const cancelExtract = useCallback(() => {
    extractAbortRef.current?.abort();
  }, []);

  const stats = result?.stats;
  const changeSummary = useMemo(() => {
    if (!stats) return null;
    if (!isDual) {
      const count = stats.left_only + stats.right_only;
      return `${count} file${count === 1 ? "" : "s"}, ${stats.folders_compared} folder${stats.folders_compared === 1 ? "" : "s"}`;
    }
    const parts: string[] = [];
    if (stats.equal > 0) parts.push(`${stats.equal} equal`);
    if (stats.different > 0) parts.push(`${stats.different} changed`);
    if (stats.right_only > 0) parts.push(`${stats.right_only} added`);
    if (stats.left_only > 0) parts.push(`${stats.left_only} removed`);
    return parts.length > 0 ? parts.join(", ") : "Empty archives";
  }, [stats, isDual]);

  return (
    <ComparisonShell
      type="archive"
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={handleLeftChange}
      onRightPathChange={handleRightChange}
      onRefresh={() => void loadArchives()}
      loading={loading || extractProgress !== null}
      readOnly={session.readOnly}
      toolbar={
        <>
          <span
            data-testid="archive-readonly-badge"
            className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300"
            title="Archive contents are opened read-only without extracting to disk"
          >
            <Lock size={12} /> Read-only archive
          </span>
          {leftSide && rightSide && (
            <>
              <ToolSeparator />
              <ToolButton
                title="Open both archives in Folder Compare"
                onClick={handleOpenAsFolderCompare}
              >
                <FolderOpen size={14} /> Open as Folder
              </ToolButton>
            </>
          )}
          <ToolSeparator />
          <ToolButton
            title={
              session.readOnly
                ? LOCKED_TOOLTIP
                : selected
                  ? `Extract "${selected}" to a folder…`
                  : "Extract all entries to a folder…"
            }
            onClick={() => void handleExtract()}
            disabled={(!leftSide && !rightSide) || extractProgress !== null || Boolean(session.readOnly)}
          >
            <Download size={14} /> {selected ? "Extract Selected…" : "Extract…"}
          </ToolButton>
          {extractProgress && (
            <button
              type="button"
              onClick={cancelExtract}
              className="toolbar-btn rounded border border-dv-border px-2 py-0.5 text-xs text-dv-diff hover:bg-dv-diff/10"
            >
              Cancel extract ({extractProgress.doneEntries}/{extractProgress.totalEntries})
            </button>
          )}
          <ToolButton
            title="Inspect raw archive bytes in Hex Compare"
            onClick={handleOpenInHex}
            disabled={!leftPath && !rightPath}
          >
            <Binary size={14} /> Open in Hex
          </ToolButton>
          <ToolSeparator />
          <ToolButton
            title="Configure archive open behavior per format"
            active={showSettings}
            onClick={() => setShowSettings((v) => !v)}
          >
            <Settings2 size={14} /> Archive Settings
          </ToolButton>
          {changeSummary && (
            <span
              data-testid="archive-change-summary"
              className="ml-auto text-xs font-medium text-dv-text-muted"
            >
              {changeSummary}
            </span>
          )}
        </>
      }
      footer={
        <div className="flex flex-wrap items-center gap-4">
          {leftSide && <span>Left: {leftSide.format.toUpperCase()}</span>}
          {rightSide && <span>Right: {rightSide.format.toUpperCase()}</span>}
          {stats && (
            <>
              <span>Equal: {stats.equal}</span>
              <span className="text-dv-diff">Different: {stats.different}</span>
              <span className="text-dv-left">Left only: {stats.left_only}</span>
              <span className="text-dv-right">Right only: {stats.right_only}</span>
            </>
          )}
          {statusMsg && <span className="text-dv-equal">{statusMsg}</span>}
          {error && <span className="text-dv-diff">Error: {error}</span>}
        </div>
      }
    >
      <div className="flex h-full flex-col" data-view-kind="archive">
        <RestoreBanner names={unrestorable} />

        {showSettings && (
          <div
            data-testid="archive-settings-panel"
            className="flex flex-wrap items-center gap-4 border-b border-dv-border bg-dv-panel px-4 py-2 text-xs"
          >
            <span className="font-semibold text-dv-text">When opening archives in Folder Compare:</span>
            {ARCHIVE_FORMATS_LIST.map(({ format, label }) => (
              <label key={format} className="flex items-center gap-1.5 text-dv-text-muted">
                <span>{label}:</span>
                <select
                  aria-label={`${label} open behavior`}
                  value={archiveOpenSettings[format] ?? "open-as-folder"}
                  onChange={(e) =>
                    setArchiveOpenBehavior(format, e.target.value as ArchiveOpenBehavior)
                  }
                  className="rounded border border-dv-border bg-dv-bg px-1.5 py-0.5 text-xs text-dv-text"
                >
                  <option value="open-as-folder">Open as folder</option>
                  <option value="treat-as-file">Treat as file</option>
                  <option value="ask">Ask</option>
                </select>
              </label>
            ))}
            <button
              type="button"
              aria-label="Close archive settings"
              onClick={() => setShowSettings(false)}
              className="ml-auto rounded p-0.5 text-dv-text-muted hover:text-dv-text"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {warnings.length > 0 && (
          <div
            role="status"
            data-testid="archive-warnings-banner"
            className="flex items-center gap-2 border-b border-amber-300/60 bg-amber-50 px-4 py-1.5 text-xs text-amber-900 dark:border-amber-700/40 dark:bg-amber-950/40 dark:text-amber-200"
          >
            <TriangleAlert size={14} className="shrink-0" />
            <span>
              {warnings.length} archive warning(s): {warnings[0].message}
            </span>
          </div>
        )}

        <div className="flex-1 overflow-auto">
          {error && !result ? (
            <div
              role="alert"
              className="flex h-full items-center justify-center p-6 text-center text-sm text-dv-diff"
            >
              {error}
            </div>
          ) : loading && !result ? (
            <div className="flex h-full items-center justify-center text-sm text-dv-text-muted">
              Reading archive index…
            </div>
          ) : !result ? (
            <div className="flex h-full items-center justify-center text-sm text-dv-text-muted">
              Select one or two archive files (.zip, .tar, .tar.gz, .gz) to browse or compare.
            </div>
          ) : flatRows.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-sm text-dv-text-muted">
              <Archive size={24} className="opacity-50" />
              <div>Archive is empty (0 entries)</div>
            </div>
          ) : (
            <div className="min-w-[540px] text-sm" role="tree" aria-label="Archive entries">
              <div className="sticky top-0 z-10 flex h-8 items-center border-b border-dv-border bg-dv-panel/95 px-3 text-xs font-medium text-dv-text-muted">
                <div className="min-w-0 flex-1">Entry</div>
                <div className="w-10 shrink-0 text-center">Status</div>
                <div className="w-24 shrink-0 text-right">Left Size</div>
                {isDual && <div className="w-24 shrink-0 text-right">Right Size</div>}
                <div className="w-36 shrink-0 text-right">Modified</div>
              </div>
              {flatRows.map(({ entry, depth }) => {
                const isSelected = selected === entry.relative_path;
                const isNestedArchive =
                  !entry.is_directory && getSupportedArchiveFormat(entry.name) !== null;
                const mtime = entry.left_modified ?? entry.right_modified;
                return (
                  <div
                    key={entry.relative_path}
                    role="treeitem"
                    aria-selected={isSelected}
                    aria-expanded={entry.is_directory ? expanded.has(entry.relative_path) : undefined}
                    tabIndex={0}
                    data-archive-row={entry.relative_path}
                    onClick={() => setSelected(entry.relative_path)}
                    onDoubleClick={() => void handleOpenEntry(entry)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        void handleOpenEntry(entry);
                      }
                    }}
                    className={clsx(
                      "flex h-7 cursor-pointer items-center border-b border-dv-border/30 px-3 outline-none focus:ring-1 focus:ring-dv-blue",
                      isSelected ? "bg-blue-50 dark:bg-blue-950/30" : "hover:bg-dv-text/[0.04]"
                    )}
                    title={
                      entry.is_directory
                        ? "Double-click to expand/collapse"
                        : isNestedArchive
                          ? "Double-click to open nested archive"
                          : "Double-click to compare/view entry without extracting"
                    }
                  >
                    <div
                      className="flex min-w-0 flex-1 items-center gap-1.5"
                      style={{ paddingLeft: depth * 18 }}
                    >
                      {entry.is_directory ? (
                        <button
                          type="button"
                          aria-label={expanded.has(entry.relative_path) ? "Collapse folder" : "Expand folder"}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleExpand(entry.relative_path);
                          }}
                          className="shrink-0 rounded p-0.5 text-dv-text-muted hover:text-dv-text"
                        >
                          {expanded.has(entry.relative_path) ? (
                            <ChevronDown size={13} />
                          ) : (
                            <ChevronRight size={13} />
                          )}
                        </button>
                      ) : isNestedArchive ? (
                        <Archive size={13} className="shrink-0 text-dv-blue" />
                      ) : (
                        <FileText size={13} className="shrink-0 text-dv-text-muted" />
                      )}
                      <span className={clsx("truncate", entry.is_directory && "font-medium")}>
                        {entry.name}
                      </span>
                    </div>
                    <div className="flex w-10 shrink-0 justify-center">
                      <StatusIcon status={entry.status} size={14} />
                    </div>
                    <div className="w-24 shrink-0 text-right text-xs tabular-nums text-dv-text-muted">
                      {entry.left_size !== null ? formatBytes(entry.left_size) : "—"}
                    </div>
                    {isDual && (
                      <div className="w-24 shrink-0 text-right text-xs tabular-nums text-dv-text-muted">
                        {entry.right_size !== null ? formatBytes(entry.right_size) : "—"}
                      </div>
                    )}
                    <div className="w-36 shrink-0 text-right text-xs text-dv-text-muted">
                      {mtime !== null ? formatTimestamp(mtime) : ""}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        {extractConflict && (
          <div className="absolute inset-0 z-30 flex items-center justify-center bg-black/40">
            <div
              role="dialog"
              aria-modal="true"
              data-testid="extract-conflict-dialog"
              className="max-w-md rounded-lg border border-dv-border bg-dv-panel p-4 shadow-xl"
            >
              <h3 className="mb-2 font-semibold">Overwrite existing files?</h3>
              <p className="mb-2 text-sm text-dv-text-muted">
                <span className="font-mono text-dv-text">{extractConflict.conflicts.length}</span>{" "}
                conflicting file(s) already exist in{" "}
                <span className="font-mono text-dv-text">
                  {displayName(extractConflict.destinationDir)}
                </span>
                :
              </p>
              <ul className="mb-4 max-h-32 list-disc overflow-auto pl-5 font-mono text-xs text-dv-text-muted">
                {extractConflict.conflicts.slice(0, 5).map((p) => (
                  <li key={p}>{p}</li>
                ))}
                {extractConflict.conflicts.length > 5 && (
                  <li className="italic">
                    …and {extractConflict.conflicts.length - 5} more
                  </li>
                )}
              </ul>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setExtractConflict(null)}
                  className="toolbar-btn rounded-md border border-dv-border px-3 py-1.5 text-sm"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const c = extractConflict;
                    setExtractConflict(null);
                    void runExtract(c.archiveRoot, c.destinationDir, c.entryPaths, "skip");
                  }}
                  className="toolbar-btn rounded-md border border-dv-border px-3 py-1.5 text-sm"
                >
                  Skip
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const c = extractConflict;
                    setExtractConflict(null);
                    void runExtract(c.archiveRoot, c.destinationDir, c.entryPaths, "overwrite");
                  }}
                  className="rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700"
                >
                  Overwrite
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </ComparisonShell>
  );
}

export default ArchiveCompareView;
