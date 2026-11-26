import { useState, useCallback, useEffect, useMemo, useRef, useId } from "react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { useElementSize } from "@/components/layout";
import {
  getEffectivePreset,
  getEffectiveSplitRatio,
  SPLIT_RATIO_DEFAULT,
  type PanelSlotConfig,
} from "@/lib/layout";
import { useLayoutStore, useViewLayout } from "@/stores/layoutStore";
import { FolderCriteriaModal } from "@/components/folder/FolderCriteriaModal";
import { CommandContextMenu, useCommandHandlers, type ContextMenuExtraItem } from "@/components/commands";
import { FolderColumnChooser, type StatusLabelMode } from "@/components/folder/FolderColumnChooser";
import { FolderLegendModal } from "@/components/folder/FolderLegendModal";
import { FolderLogPanel } from "@/components/folder/FolderLogPanel";
import {
  FolderVirtualTree,
  type FolderVirtualTreeHandle,
} from "@/components/folder/FolderVirtualTree";
import { CaptureSnapshotModal } from "@/components/snapshot/CaptureSnapshotModal";
import { CompareSnapshotModal } from "@/components/snapshot/CompareSnapshotModal";
import { isSnapshotPath, snapshotFsProvider, type SnapshotHeader } from "@/lib/snapshot";
import { RestoreBanner } from "@/components/RestoreBanner";
import {
  copyToSide,
  deleteEntry,
  pickFolder,
  syncFolders,
  planSync,
  canWrite,
  reloadFromDisk,
  type SyncDirection,
  type SyncOutcome,
  type SyncPlan,
} from "@/lib/api";
import { formatBytes, formatTimestamp } from "@/lib/format";
import {
  aliveOrEmpty,
  deadDisplayNames,
  displayName,
} from "@/lib/fileStore";
import {
  compressToZip,
  DEFAULT_ARCHIVE_OPEN_SETTINGS,
  extractArchiveEntries,
  formatFsError,
  fsRegistry,
  getSupportedArchiveFormat,
  isArchiveConflictError,
  isArchivePath,
  isFsError,
  joinFsPath,
  readPathSample,
  type ExtractConflictPolicy,
  type FsPath,
  type SupportedArchiveFormat,
} from "@/lib/fs";
import {
  FolderLogBuffer,
  FolderWatchTracker,
  applyExpansionDelta,
  buildFolderTreeIndex,
  buildScanLogEntries,
  collectAncestorPaths,
  computeAutoFitColumnWidth,
  countEntryStatuses,
  createDefaultColumnStates,
  cycleSortState,
  defaultFolderCriteriaCache,
  detectSupportedColumnRequirements,
  flattenVisibleRows,
  formatCrc32,
  getStatusDefinition,
  pruneExpandedPaths,
  resizeColumn,
  resolveFolderCriteria,
  resolveVisibleColumns,
  sanitizeColumnStates,
  sanitizeFolderCriteria,
  sanitizeFolderSortState,
  summarizeFolderChanges,
  type ColumnId,
  type ColumnState,
  type FolderCriteria,
  type FolderFlatRow,
  type FolderSortState,
} from "@/lib/folder";
import { useAppStore } from "@/stores/appStore";
import { useLauncherStore } from "@/stores/launcherStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { assertSessionUnlocked } from "@/lib/sessions";
import { DEFAULT_RULES, mergeRules, pathToInputRef, resolveImportanceRules, resultCacheKey } from "@/lib/compare";
import { resolveFolderContentMode } from "@/lib/folderScanCore";
import { resolveFormat, type FileFormat } from "@/lib/formats";
import {
  createSession,
  listCompatibleViews,
  makeSessionInput,
  type InputSlot,
  type SessionInput,
  type ViewKind,
  type ViewProps,
} from "@/lib/views";
import { ViewIcon } from "@/components/ViewIcon";
import { isWorkerCrashedError, startFolderScanJob, useJobRunner } from "@/lib/jobs";
import type {
  EntryStatus,
  FolderCompareResult,
  FolderEntry,
  FolderCompareOptions,
} from "@/types";
import {
  ChevronDown,
  ArrowRight,
  ArrowLeft,
  ArrowLeftRight,
  Eye,
  EyeOff,
  RefreshCw,
  ChevronUp,
  Hash,
  Filter,
  Play,
  GitBranch,
  XCircle,
  Sparkles,
  MessageSquareOff,
  Lock,
  Download,
  SlidersHorizontal,
  Link2,
  Info,
  Columns3,
  BookOpen,
  ScrollText,
  FilterX,
  Camera,
  ShieldCheck,
} from "lucide-react";
import { clsx } from "clsx";

const OPEN_IN_CANDIDATES: readonly ViewKind[] = [
  "text",
  "hex",
  "table",
  "picture",
  "patch",
  "archive",
];

async function readEntrySample(path: string, maxBytes = 8192): Promise<Uint8Array> {
  return readPathSample(path, maxBytes);
}

interface ContextMenuState {
  x: number;
  y: number;
  entry: FolderEntry;
  format?: FileFormat;
  sample?: Uint8Array;
}

export function FolderCompareView({ session, onUpdateSession, onOpen }: ViewProps) {
  const initialLeft = session.inputs.left?.path;
  const initialRight = session.inputs.right?.path;
  // See TextCompareView: dead keys from a previous session reset to "" with
  // a recovery banner instead of a dead error.
  const [leftPath, setLeftPath] = useState(() => aliveOrEmpty(initialLeft));
  const [rightPath, setRightPath] = useState(() => aliveOrEmpty(initialRight));
  const [unrestorable] = useState(() => deadDisplayNames([initialLeft, initialRight]));
  const sessionKey = useId();
  const job = useJobRunner();
  const [result, setResult] = useState<FolderCompareResult | null>(null);
  const resultRef = useRef<FolderCompareResult | null>(null);
  resultRef.current = result;
  const [busyOp, setBusyOp] = useState(false);
  const loading = job.running || busyOp;
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<{ side: "left" | "right"; entry: FolderEntry } | null>(null);
  const [confirmSync, setConfirmSync] = useState<{ direction: SyncDirection; plan: SyncPlan } | null>(null);
  const [askArchivePrompt, setAskArchivePrompt] = useState<{
    entry: FolderEntry;
    format: SupportedArchiveFormat;
    inputs: Partial<Record<InputSlot, SessionInput>>;
    sample: Uint8Array;
  } | null>(null);
  const [extractConflict, setExtractConflict] = useState<{
    archiveRoot: FsPath;
    destinationDir: FsPath;
    entryPaths?: string[];
    conflicts: readonly string[];
  } | null>(null);
  const [compressConflict, setCompressConflict] = useState<{
    entry: FolderEntry;
    srcPath: FsPath;
    destZip: FsPath;
  } | null>(null);
  const [showFilters, setShowFilters] = useState(false);
  const [showCriteriaModal, setShowCriteriaModal] = useState(false);
  const [showColumnsModal, setShowColumnsModal] = useState(false);
  const [showLegendModal, setShowLegendModal] = useState(false);
  const [statusFilter, setStatusFilter] = useState<EntryStatus | null>(null);
  const [reviewed, setReviewed] = useState<Set<string>>(() => new Set());
  const [showCaptureSnapshot, setShowCaptureSnapshot] = useState(false);
  const [showVerifySnapshot, setShowVerifySnapshot] = useState(false);
  const [snapshotHeaders, setSnapshotHeaders] = useState<{
    left?: SnapshotHeader;
    right?: SnapshotHeader;
  }>({});
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const watchTrackerRef = useRef<FolderWatchTracker | null>(null);

  // Bounded in-memory comparison log (ring buffer, max 5,000 entries, never persisted).
  const logBufferRef = useRef<FolderLogBuffer>(new FolderLogBuffer());
  const [logVersion, setLogVersion] = useState(0);
  const pushLog = useCallback(
    (
      entry: Parameters<FolderLogBuffer["push"]>[0] | Array<Parameters<FolderLogBuffer["push"]>[0]>
    ) => {
      if (Array.isArray(entry)) {
        logBufferRef.current.pushMany(entry);
      } else {
        logBufferRef.current.push(entry);
      }
      setLogVersion((v) => v + 1);
    },
    []
  );
  const clearLog = useCallback(() => {
    logBufferRef.current.clear();
    setLogVersion((v) => v + 1);
  }, []);

  // Latest session.options ref so rapid option patches never clobber sibling keys.
  const sessionOptionsRef = useRef<Record<string, unknown> | undefined>(session.options);
  sessionOptionsRef.current = session.options;
  const patchSessionOptions = useCallback(
    (patch: Record<string, unknown>) => {
      const merged = { ...(sessionOptionsRef.current ?? {}), ...patch };
      sessionOptionsRef.current = merged;
      onUpdateSession({ options: merged });
    },
    [onUpdateSession]
  );

  // App-level defaults + per-session overrides for columns, sorting, and status labels.
  const appDefaultColumns = useAppStore((s) => s.folderColumnDefaults);
  const setAppDefaultColumns = useAppStore((s) => s.setFolderColumnDefaults);
  const appDirectoriesFirst = useAppStore((s) => s.folderDirectoriesFirst);
  const setAppDirectoriesFirst = useAppStore((s) => s.setFolderDirectoriesFirst);
  const appStatusLabelMode = useAppStore((s) => s.folderStatusLabelMode);
  const setAppStatusLabelMode = useAppStore((s) => s.setFolderStatusLabelMode);

  const [columnStates, setColumnStates] = useState<ColumnState[]>(() => {
    if (session.options?.folderColumns) {
      return sanitizeColumnStates(session.options.folderColumns);
    }
    if (appDefaultColumns) {
      return sanitizeColumnStates(appDefaultColumns);
    }
    return createDefaultColumnStates();
  });

  const [sortState, setSortState] = useState<FolderSortState>(() => {
    if (session.options?.folderSort) {
      return sanitizeFolderSortState(session.options.folderSort);
    }
    return {
      keys: [{ columnId: "name", direction: "asc" }],
      directoriesFirst: appDirectoriesFirst ?? true,
    };
  });

  const [statusLabelMode, setStatusLabelMode] = useState<StatusLabelMode>(() => {
    const opt = session.options?.folderStatusLabelMode;
    if (opt === "icon" || opt === "icon-text") return opt;
    return appStatusLabelMode ?? "icon";
  });

  const updateColumnStates = useCallback(
    (next: ColumnState[]) => {
      const clean = sanitizeColumnStates(next);
      setColumnStates(clean);
      patchSessionOptions({ folderColumns: clean });
    },
    [patchSessionOptions]
  );

  const updateSortState = useCallback(
    (next: FolderSortState) => {
      setSortState(next);
      patchSessionOptions({ folderSort: next });
    },
    [patchSessionOptions]
  );

  const handleChangeStatusLabelMode = useCallback(
    (mode: StatusLabelMode) => {
      setStatusLabelMode(mode);
      setAppStatusLabelMode(mode);
      patchSessionOptions({ folderStatusLabelMode: mode });
    },
    [patchSessionOptions, setAppStatusLabelMode]
  );

  const treeRef = useRef<FolderVirtualTreeHandle>(null);
  const restoredScrollRef = useRef(false);
  const pendingRestoreScrollTopRef = useRef<number | null>(null);
  const handleTreeScrollTop = useCallback(
    (scrollTop: number) => {
      if (restoredScrollRef.current) {
        patchSessionOptions({ scrollTop });
      }
    },
    [patchSessionOptions]
  );

  const updateLeftPath = useCallback(
    (p: string) => {
      setLeftPath(p);
      onUpdateSession({
        inputs: {
          ...session.inputs,
          ...(p ? { left: makeSessionInput("left", p, undefined, "folder") } : { left: undefined }),
        },
      });
    },
    [onUpdateSession, session.inputs]
  );

  const updateRightPath = useCallback(
    (p: string) => {
      setRightPath(p);
      onUpdateSession({
        inputs: {
          ...session.inputs,
          ...(p ? { right: makeSessionInput("right", p, undefined, "folder") } : { right: undefined }),
        },
      });
    },
    [onUpdateSession, session.inputs]
  );

  // Persistent folder UI state — survives navigating into a file and Back.
  const expanded = useAppStore((s) => s.folderExpanded);
  const setExpanded = useAppStore((s) => s.setFolderExpanded);
  const options = useAppStore((s) => s.folderOptions);
  const sessionCriteria = useMemo(
    () => sanitizeFolderCriteria(session.options?.criteria),
    [session.options?.criteria]
  );
  const effectiveOptions = useMemo<FolderCompareOptions>(
    () =>
      sessionCriteria
        ? {
            ...options,
            criteria: sessionCriteria,
            compare_contents: sessionCriteria.content !== "none",
            content: sessionCriteria.content,
            respect_case: sessionCriteria.quick.caseSensitiveNames,
          }
        : options,
    [options, sessionCriteria]
  );
  const effectiveCriteria = useMemo(
    () => resolveFolderCriteria(effectiveOptions),
    [effectiveOptions]
  );
  const displayFilter = useAppStore((s) => s.folderDisplayFilter);
  const setDisplayFilter = useAppStore((s) => s.setFolderDisplayFilter);
  const excludedPaths = useAppStore((s) => s.folderExcluded);
  const archiveOpenSettings = useAppStore(
    (s) => s.archiveOpenSettings ?? DEFAULT_ARCHIVE_OPEN_SETTINGS
  );
  const setArchiveOpenBehavior = useAppStore((s) => s.setArchiveOpenBehavior);
  const hasArchiveSide = isArchivePath(leftPath) || isArchivePath(rightPath);
  const leftIsSnapshot = isSnapshotPath(leftPath);
  const rightIsSnapshot = isSnapshotPath(rightPath);
  const hasSnapshotSide = leftIsSnapshot || rightIsSnapshot;

  useEffect(() => {
    let active = true;
    const initialLeft = leftIsSnapshot ? snapshotFsProvider.getCachedHeader(leftPath) : undefined;
    const initialRight = rightIsSnapshot ? snapshotFsProvider.getCachedHeader(rightPath) : undefined;
    setSnapshotHeaders({ left: initialLeft, right: initialRight });
    if (!leftIsSnapshot && !rightIsSnapshot) return;
    void Promise.all([
      leftIsSnapshot ? snapshotFsProvider.getHeader(leftPath).catch(() => undefined) : Promise.resolve(undefined),
      rightIsSnapshot ? snapshotFsProvider.getHeader(rightPath).catch(() => undefined) : Promise.resolve(undefined),
    ]).then(([lh, rh]) => {
      if (active) setSnapshotHeaders({ left: lh, right: rh });
    });
    return () => {
      active = false;
    };
  }, [leftPath, rightPath, leftIsSnapshot, rightIsSnapshot]);

  const updateOptions = useCallback(
    (fn: (o: FolderCompareOptions) => FolderCompareOptions) => {
      const next = fn(useAppStore.getState().folderOptions);
      useAppStore.getState().setFolderOptions(next);
    },
    []
  );

  const applyCriteria = useCallback(
    (nextCriteria: FolderCriteria) => {
      patchSessionOptions({ criteria: nextCriteria });
      updateOptions((o) => ({
        ...o,
        criteria: nextCriteria,
        compare_contents: nextCriteria.content !== "none",
        content: nextCriteria.content,
        respect_case: nextCriteria.quick.caseSensitiveNames,
      }));
      pushLog({
        level: "info",
        scope: "settings",
        message: `Updated comparison criteria (content: ${nextCriteria.content}, when: ${nextCriteria.contentWhen})`,
      });
    },
    [patchSessionOptions, updateOptions, pushLog]
  );

  // Attach provider watch listeners when available so Refresh invalidates only changed entries.
  useEffect(() => {
    const tracker = new FolderWatchTracker();
    watchTrackerRef.current = tracker;
    for (const key of [leftPath, rightPath]) {
      if (!key) continue;
      try {
        const resolved = fsRegistry.resolve(key);
        tracker.attach(resolved.provider, resolved.path, defaultFolderCriteriaCache);
      } catch {
        // Provider unavailable or not watchable; full scan fallback.
      }
    }
    return () => {
      tracker.dispose();
      if (watchTrackerRef.current === tracker) watchTrackerRef.current = null;
    };
  }, [leftPath, rightPath]);

  const writable = useMemo(() => !!(leftPath && rightPath && canWrite(leftPath, rightPath)), [leftPath, rightPath]);

  const prevPairRef = useRef<string>("");

  const runCompare = useCallback(
    async (force = false) => {
      if (!leftPath || !rightPath) return;
      const pairKey = `${leftPath}\0${rightPath}`;
      const isSamePair = prevPairRef.current === pairKey;
      prevPairRef.current = pairKey;

      const key = resultCacheKey({
        formatId: "folder",
        rules: mergeRules(DEFAULT_RULES, effectiveOptions.rules),
        extra: [leftPath, rightPath, effectiveOptions],
      });
      const cached = useAppStore.getState().folderCache;
      // Cache hit: same folders + same options → restore instantly (e.g. Back
      // from Text Compare) with no recompare flash and preserved expansion.
      if (!force && cached && cached.key === key) {
        setResult(cached.result);
        setError(null);
        job.clearStale();
        return;
      }

      // Preserve current scroll top across Refresh on the same folder pair.
      const prevScrollTop = force && isSamePair ? (treeRef.current?.getScrollTop() ?? null) : null;
      if (prevScrollTop !== null) {
        pendingRestoreScrollTopRef.current = prevScrollTop;
      }

      setError(null);
      setStatusMsg(null);
      // Fresh comparison for a brand-new folder pair starts collapsed; Refresh preserves existing paths.
      if (!force && !isSamePair && (!cached || cached.key !== key)) {
        setExpanded(new Set());
      }
      const tracker = watchTrackerRef.current;
      // When watching, dirty entries were already invalidated in defaultFolderCriteriaCache;
      // only bypass cache completely when no watcher is active.
      const bypassCache = force && (!tracker?.isWatching || tracker.consumeDirtyPaths().length === 0);
      const startedAt = Date.now();
      let lastBytesRead = 0;
      const handle = startFolderScanJob({
        leftKey: leftPath,
        rightKey: rightPath,
        options: effectiveOptions,
        sessionKey: `folder:${sessionKey}`,
        bypassCache,
      });
      const unsubBytes = handle.onProgress((p) => {
        if (typeof p.bytesRead === "number") lastBytesRead = p.bytesRead;
      });
      try {
        const r = await job.track(handle, resultRef.current !== null);
        if (!r) return; // Cancelled or superseded; leave previous result visible.
        // Prune expanded paths that no longer exist while preserving surviving paths across Refresh.
        const currentExpanded = useAppStore.getState().folderExpanded;
        if (currentExpanded.size > 0) {
          const pruned = pruneExpandedPaths(currentExpanded, r.entries);
          if (pruned.size !== currentExpanded.size) {
            setExpanded(pruned);
          }
        }
        setResult(r);
        useAppStore.getState().setFolderCache({ key, result: r });
        pushLog(
          buildScanLogEntries(r, {
            durationMs: Math.max(0, Date.now() - startedAt),
            bytesRead: lastBytesRead,
          })
        );
      } catch (e) {
        const msg = isWorkerCrashedError(e)
          ? "Comparison worker stopped unexpectedly. Click Refresh to retry."
          : e instanceof Error
            ? e.message
            : String(e);
        setError(msg);
        if (!isWorkerCrashedError(e)) setResult(null);
        pushLog({
          level: "error",
          scope: "scan",
          message: isFsError(e) ? `${e.code}: ${e.message}` : msg,
        });
      } finally {
        unsubBytes();
      }
    },
    [leftPath, rightPath, effectiveOptions, setExpanded, sessionKey, job.track, job.clearStale, pushLog]
  );

  useEffect(() => {
    if (leftPath && rightPath) void runCompare(false);
  }, [runCompare]);

  // Restore scroll position saved in `session.options.scrollTop` or preserved across Refresh.
  useEffect(() => {
    if (!result) return;
    if (pendingRestoreScrollTopRef.current !== null) {
      const target = pendingRestoreScrollTopRef.current;
      pendingRestoreScrollTopRef.current = null;
      requestAnimationFrame(() => {
        treeRef.current?.scrollToOffset(target);
      });
      return;
    }
    if (restoredScrollRef.current) return;
    restoredScrollRef.current = true;
    const saved = session.options?.scrollTop;
    if (typeof saved === "number" && saved > 0) {
      requestAnimationFrame(() => {
        treeRef.current?.scrollToOffset(saved);
      });
    }
  }, [result, session.options?.scrollTop]);

  // Close context menu on outside click / Escape
  useEffect(() => {
    if (!contextMenu) return;
    const onClick = () => setContextMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null);
    };
    window.addEventListener("click", onClick);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", onClick);
      window.removeEventListener("keydown", onKey);
    };
  }, [contextMenu]);

  const openContextMenuFor = useCallback(
    (x: number, y: number, entry: FolderEntry) => {
      setSelected(entry.relative_path);
      if (entry.is_directory) {
        setContextMenu({ x, y, entry });
        return;
      }
      const initialFormat = resolveFormat({ path: entry.name });
      setContextMenu({ x, y, entry, format: initialFormat });
      const hasLeft = entry.status !== "right_only" && entry.status !== "folder_right_only";
      const hasRight = entry.status !== "left_only" && entry.status !== "folder_left_only";
      const sampleTarget = hasLeft && leftPath
        ? joinFsPath(leftPath, entry.relative_path)
        : hasRight && rightPath
          ? joinFsPath(rightPath, entry.relative_path)
          : null;
      if (sampleTarget) {
        void readEntrySample(sampleTarget)
          .then((sample) => {
            const sniffed = resolveFormat({ path: entry.name, sample });
            setContextMenu((prev) =>
              prev && prev.entry.relative_path === entry.relative_path
                ? { ...prev, format: sniffed, sample }
                : prev
            );
          })
          .catch(() => {});
      }
    },
    [leftPath, rightPath]
  );

  const handleOpenInDiff = useCallback(
    async (entry: FolderEntry, explicitView?: ViewKind) => {
      if (entry.is_directory) return;
      const hasLeft = entry.status !== "right_only" && entry.status !== "folder_right_only";
      const hasRight = entry.status !== "left_only" && entry.status !== "folder_left_only";
      const leftFilePath = hasLeft && leftPath ? joinFsPath(leftPath, entry.relative_path) : undefined;
      const rightFilePath = hasRight && rightPath ? joinFsPath(rightPath, entry.relative_path) : undefined;
      if (!leftFilePath && !rightFilePath) return;

      const curScroll = treeRef.current?.getScrollTop();
      if (typeof curScroll === "number") {
        patchSessionOptions({ scrollTop: curScroll });
      }

      try {
        const readablePath =
          leftFilePath && !isSnapshotPath(leftFilePath)
            ? leftFilePath
            : rightFilePath && !isSnapshotPath(rightFilePath)
              ? rightFilePath
              : undefined;
        let sample: Uint8Array = new Uint8Array(0);
        if (readablePath) {
          try {
            sample = await readEntrySample(readablePath);
          } catch {
            sample = new Uint8Array(0);
          }
        }
        const format = resolveFormat({ path: entry.name, sample });
        const inputs: Partial<Record<InputSlot, SessionInput>> = {};
        if (leftFilePath) inputs.left = makeSessionInput("left", leftFilePath, entry.name, "file");
        if (rightFilePath) inputs.right = makeSessionInput("right", rightFilePath, entry.name, "file");

        const singleSided = Boolean(leftFilePath) !== Boolean(rightFilePath);
        if (!explicitView && format.view === "archive") {
          const archFmt = getSupportedArchiveFormat(entry.name, sample);
          if (archFmt) {
            const behavior = archiveOpenSettings[archFmt] ?? "open-as-folder";
            if (behavior === "treat-as-file") {
              onOpen(
                createSession(inputs, {
                  view: "hex",
                  formatId: "hex.binary",
                  readOnly: singleSided ? true : undefined,
                  sample,
                })
              );
              return;
            }
            if (behavior === "ask") {
              setAskArchivePrompt({ entry, format: archFmt, inputs, sample });
              return;
            }
          }
        }
        if (singleSided && !explicitView) {
          onOpen(
            createSession(inputs, {
              view: format.view === "text" ? "editor" : undefined,
              formatId: format.id,
              readOnly: true,
              sample,
            })
          );
          return;
        }

        onOpen(
          createSession(inputs, {
            view: explicitView,
            formatId: format.id,
            sample,
          })
        );
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [leftPath, rightPath, onOpen, onUpdateSession, archiveOpenSettings]
  );

  const handleCompareSubfolder = useCallback(
    (entry: FolderEntry) => {
      if (!entry.is_directory || !leftPath || !rightPath) return;
      const leftSub = joinFsPath(leftPath, entry.relative_path);
      const rightSub = joinFsPath(rightPath, entry.relative_path);
      const curScroll = treeRef.current?.getScrollTop();
      if (typeof curScroll === "number") {
        patchSessionOptions({ scrollTop: curScroll });
      }
      setContextMenu(null);
      onOpen(
        createSession(
          {
            left: makeSessionInput("left", leftSub, entry.name, "folder"),
            right: makeSessionInput("right", rightSub, entry.name, "folder"),
          },
          { view: "folder", title: entry.relative_path }
        )
      );
    },
    [leftPath, rightPath, onOpen, onUpdateSession]
  );

  const handleCompareLinkTargets = useCallback(
    async (entry: FolderEntry) => {
      setContextMenu(null);
      const leftTarget = entry.left?.linkTarget;
      const rightTarget = entry.right?.linkTarget;
      if (!leftTarget && !rightTarget) {
        setError("Symlink target is unavailable or outside the authorized root.");
        return;
      }
      const inputs: Partial<Record<InputSlot, SessionInput>> = {};
      if (leftTarget) inputs.left = makeSessionInput("left", leftTarget, entry.name, "file");
      if (rightTarget) inputs.right = makeSessionInput("right", rightTarget, entry.name, "file");
      try {
        const primary = leftTarget ?? rightTarget!;
        const sample = await readEntrySample(primary);
        const format = resolveFormat({ path: entry.name, sample });
        onOpen(
          createSession(inputs, {
            formatId: format.id,
            sample,
            title: `${entry.name} (targets)`,
          })
        );
      } catch (e) {
        setError(formatFsError(e));
      }
    },
    [onOpen]
  );

  const toggleExpand = (path: string) => {
    const next = new Set(useAppStore.getState().folderExpanded);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    setExpanded(next);
  };

  const handleExclude = useCallback(
    (entry: FolderEntry) => {
      const path = entry.relative_path;
      // View-level exclusion (immediate) — hides folder and all descendants
      const next = new Set(useAppStore.getState().folderExcluded);
      next.add(path);
      useAppStore.getState().setFolderExcluded(next);
      // Also persist into the engine's exclude filter so the next re-compare keeps it
      updateOptions((o) => {
        const parts = o.exclude_filter
          .split(/[;|]/)
          .map((s) => s.trim())
          .filter(Boolean);
        const toAdd = [path, `${path}/**`];
        for (const p of toAdd) if (!parts.includes(p)) parts.push(p);
        return { ...o, exclude_filter: parts.join("; ") };
      });
      setContextMenu(null);
    },
    [updateOptions]
  );

  const clearExcluded = useCallback(() => {
    useAppStore.getState().setFolderExcluded(new Set());
    updateOptions((o) => ({ ...o, exclude_filter: "" }));
  }, [updateOptions]);

  const handleCopy = useCallback(
    async (entry: FolderEntry, dir: "left-to-right" | "right-to-left") => {
      try {
        await copyToSide(dir, leftPath, rightPath, entry.relative_path, {
          locked: Boolean(session.readOnly),
        });
        pushLog({
          level: "info",
          scope: "copy",
          message: `Copied ${dir === "left-to-right" ? "left to right" : "right to left"}`,
          path: entry.relative_path,
        });
        await runCompare(true);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setError(msg);
        pushLog({
          level: "error",
          scope: "copy",
          message: isFsError(e) ? `${e.code}: ${e.message}` : msg,
          path: entry.relative_path,
        });
      }
    },
    [leftPath, rightPath, runCompare, session.readOnly, pushLog]
  );

  const performDelete = useCallback(
    async (side: "left" | "right", entry: FolderEntry) => {
      try {
        await deleteEntry(side, leftPath, rightPath, entry.relative_path, {
          locked: Boolean(session.readOnly),
        });
        pushLog({
          level: "info",
          scope: "delete",
          message: `Deleted from ${side} side`,
          path: entry.relative_path,
        });
        await runCompare(true);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setError(msg);
        pushLog({
          level: "error",
          scope: "delete",
          message: isFsError(e) ? `${e.code}: ${e.message}` : msg,
          path: entry.relative_path,
        });
      }
    },
    [leftPath, rightPath, runCompare, session.readOnly, pushLog]
  );

  const handleRequestDelete = useCallback(
    (side: "left" | "right", entry: FolderEntry) => {
      const sessionSettings =
        session.options && typeof session.options.settings === "object" && session.options.settings !== null
          ? (session.options.settings as Record<string, unknown>)
          : undefined;
      const shouldConfirm = useSettingsStore
        .getState()
        .get<boolean>("fileOps.confirmDelete", "folder", sessionSettings);
      if (!shouldConfirm) {
        void performDelete(side, entry);
        return;
      }
      setConfirmDelete({ side, entry });
    },
    [performDelete, session.options]
  );

  const handleDeleteConfirmed = useCallback(async () => {
    if (!confirmDelete) return;
    const { side, entry } = confirmDelete;
    setConfirmDelete(null);
    await performDelete(side, entry);
  }, [confirmDelete, performDelete]);

  const runExtractFromArchive = useCallback(
    async (
      archiveRoot: FsPath,
      destinationDir: FsPath,
      entryPaths: string[] | undefined,
      onConflict: ExtractConflictPolicy
    ) => {
      setBusyOp(true);
      setError(null);
      try {
        const res = await extractArchiveEntries({
          archiveRoot,
          destinationDir,
          ...(entryPaths ? { entryPaths } : {}),
          onConflict,
          locked: Boolean(session.readOnly),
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
        setBusyOp(false);
      }
    },
    [session.readOnly]
  );

  const handleExtractFromArchive = useCallback(async () => {
    const archiveSide = isArchivePath(leftPath)
      ? leftPath
      : isArchivePath(rightPath)
        ? rightPath
        : null;
    if (!archiveSide) return;
    try {
      assertSessionUnlocked(session.readOnly);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return;
    }
    const dest = await pickFolder("Select destination folder for extraction");
    if (!dest) return;
    await runExtractFromArchive(archiveSide, dest, selected ? [selected] : undefined, "fail");
  }, [leftPath, rightPath, selected, session.readOnly, runExtractFromArchive]);

  const runCompressEntryToZip = useCallback(
    async (entry: FolderEntry, srcPath: FsPath, destZip: FsPath, overwrite: boolean) => {
      setBusyOp(true);
      setError(null);
      try {
        const res = await compressToZip({
          sources: [{ path: srcPath, archiveName: entry.name }],
          destinationZipPath: destZip,
          overwrite,
          locked: Boolean(session.readOnly),
        });
        setStatusMsg(`Created ${entry.name}.zip (${formatBytes(res.zipBytes)})`);
        await runCompare(true);
      } catch (err) {
        if (isArchiveConflictError(err)) {
          setCompressConflict({ entry, srcPath, destZip });
          return;
        }
        setError(formatFsError(err));
      } finally {
        setBusyOp(false);
      }
    },
    [runCompare, session.readOnly]
  );

  const handleCompressEntryToZip = useCallback(
    async (entry: FolderEntry) => {
      setContextMenu(null);
      const hasLeft = entry.status !== "right_only" && entry.status !== "folder_right_only";
      const srcBase = hasLeft && leftPath ? leftPath : rightPath;
      if (!srcBase) return;
      const srcPath = joinFsPath(srcBase, entry.relative_path);
      const destZip = joinFsPath(srcBase, `${entry.name}.zip`);
      await runCompressEntryToZip(entry, srcPath, destZip, false);
    },
    [leftPath, rightPath, runCompressEntryToZip]
  );

  const handleRefresh = useCallback(async () => {
    // Re-read both folders through their handles so on-disk changes show up;
    // without handles (read-only picks) this is a recompare of the snapshot.
    setBusyOp(true);
    try {
      await Promise.all([reloadFromDisk(leftPath), reloadFromDisk(rightPath)]);
    } finally {
      setBusyOp(false);
    }
    await runCompare(true);
  }, [leftPath, rightPath, runCompare]);

  const requestSync = useCallback(
    (direction: SyncDirection) => {
      if (!result) return;
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      setConfirmSync({ direction, plan: planSync(result, direction) });
    },
    [result, session.readOnly]
  );

  const handleSync = useCallback(
    async (direction: SyncDirection) => {
      setConfirmSync(null);
      if (!result) return;
      setBusyOp(true);
      setError(null);
      try {
        const outcome: SyncOutcome = await syncFolders(
          result,
          leftPath,
          rightPath,
          direction,
          { locked: Boolean(session.readOnly) }
        );
        const parts = [`copied ${outcome.copied}`, `deleted ${outcome.deleted}`];
        if (outcome.skipped_conflicts > 0) parts.push(`skipped ${outcome.skipped_conflicts}`);
        if (outcome.errors.length > 0) parts.push(`failed ${outcome.errors.length}`);
        setStatusMsg(`Sync complete: ${parts.join(", ")}`);
        pushLog({
          level: outcome.errors.length > 0 ? "warn" : "info",
          scope: "sync",
          message: `Sync (${direction}) complete: ${parts.join(", ")}`,
        });
        if (outcome.errors.length > 0) {
          setError(outcome.errors.slice(0, 3).join("; "));
          pushLog(
            outcome.errors.map((errText) => {
              const colon = errText.indexOf(": ");
              return {
                level: "error" as const,
                scope: "sync" as const,
                path: colon > 0 ? errText.slice(0, colon) : undefined,
                message: colon > 0 ? errText.slice(colon + 2) : errText,
              };
            })
          );
        }
        await runCompare(true);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setError(msg);
        pushLog({
          level: "error",
          scope: "sync",
          message: isFsError(e) ? `${e.code}: ${e.message}` : msg,
        });
      } finally {
        setBusyOp(false);
      }
    },
    [result, leftPath, rightPath, runCompare, session.readOnly, pushLog]
  );

  // Detect which optional columns (CRC-32, version, attrs, mode, owner, group) actually have data.
  const supportedColumnReqs = useMemo(
    () => (result ? detectSupportedColumnRequirements(result.entries) : new Set<never>()),
    [result]
  );
  const visibleColumns = useMemo(
    () => resolveVisibleColumns(columnStates, supportedColumnReqs),
    [columnStates, supportedColumnReqs]
  );

  // Build lazy tree index + O(children) incremental expansion delta.
  const treeIndex = useMemo(
    () =>
      result
        ? buildFolderTreeIndex(
            result.entries,
            { displayFilter, statusFilter, excludedPaths },
            sortState
          )
        : null,
    [result, displayFilter, statusFilter, excludedPaths, sortState]
  );

  const [flatRows, setFlatRows] = useState<FolderFlatRow[]>([]);
  const lastIndexRef = useRef<typeof treeIndex>(null);
  const lastExpandedRef = useRef<ReadonlySet<string>>(expanded);

  useEffect(() => {
    if (!treeIndex) {
      setFlatRows([]);
      lastIndexRef.current = null;
      lastExpandedRef.current = expanded;
      return;
    }
    // Check if only `expanded` changed by a single folder toggle -> O(children) delta update!
    if (lastIndexRef.current === treeIndex) {
      const prevExp = lastExpandedRef.current;
      let added: string | null = null;
      let removed: string | null = null;
      let diffCount = 0;
      for (const p of expanded) {
        if (!prevExp.has(p)) {
          added = p;
          diffCount++;
          if (diffCount > 1) break;
        }
      }
      if (diffCount <= 1) {
        for (const p of prevExp) {
          if (!expanded.has(p)) {
            removed = p;
            diffCount++;
            if (diffCount > 1) break;
          }
        }
      }
      lastExpandedRef.current = expanded;
      if (diffCount === 1 && (added !== null || removed !== null)) {
        const targetPath = (added ?? removed)!;
        const expanding = added !== null;
        setFlatRows((prev) =>
          applyExpansionDelta(prev, treeIndex, targetPath, expanding, expanded)
        );
        return;
      }
    }
    lastIndexRef.current = treeIndex;
    lastExpandedRef.current = expanded;
    setFlatRows(flattenVisibleRows(treeIndex, expanded));
  }, [treeIndex, expanded]);

  const statusCounts = useMemo(
    () => countEntryStatuses(result?.entries ?? []),
    [result]
  );

  const changeSummary = useMemo(
    () => (result ? summarizeFolderChanges(result.entries) : null),
    [result]
  );

  const handleSortClick = useCallback(
    (columnId: ColumnId, side: "left" | "right", shiftKey: boolean) => {
      updateSortState(cycleSortState(sortState, columnId, side, shiftKey));
    },
    [sortState, updateSortState]
  );

  const handleResizeColumn = useCallback(
    (columnId: ColumnId, nextWidth: number) => {
      updateColumnStates(resizeColumn(columnStates, columnId, nextWidth));
    },
    [columnStates, updateColumnStates]
  );

  const handleAutoFitColumn = useCallback(
    (columnId: ColumnId, side: "left" | "right", visibleSlice: readonly FolderFlatRow[]) => {
      const best = computeAutoFitColumnWidth(columnId, visibleSlice, side);
      updateColumnStates(resizeColumn(columnStates, columnId, best));
    },
    [columnStates, updateColumnStates]
  );

  const handleToggleReviewed = useCallback((path: string) => {
    setReviewed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const handleSelectLogPath = useCallback(
    (relPath: string) => {
      const ancestors = collectAncestorPaths(relPath);
      if (ancestors.length > 0) {
        const next = new Set(useAppStore.getState().folderExpanded);
        let changed = false;
        for (const a of ancestors) {
          if (!next.has(a)) {
            next.add(a);
            changed = true;
          }
        }
        if (changed) setExpanded(next);
      }
      setSelected(relPath);
      requestAnimationFrame(() => {
        treeRef.current?.scrollToPath(relPath, "center");
      });
    },
    [setExpanded]
  );

  const findSelectedEntry = useCallback((): FolderEntry | null => {
    if (!result || !selected) return null;
    if (treeIndex?.entryByPath.has(selected)) {
      return treeIndex.entryByPath.get(selected) ?? null;
    }
    const stack = [...result.entries];
    while (stack.length) {
      const e = stack.pop()!;
      if (e.relative_path === selected) return e;
      stack.push(...e.children);
    }
    return null;
  }, [result, selected, treeIndex]);

  const stats = result?.stats;
  const unsupportedMetadataFields = useMemo(() => {
    if (!result) return [];
    const fields = new Set<string>();
    const walk = (entries: FolderEntry[]) => {
      for (const e of entries) {
        if (e.detail?.metadata?.result === "unsupported") {
          for (const f of e.detail.metadata.fields) fields.add(f);
        }
        if (e.children.length > 0) walk(e.children);
      }
    };
    walk(result.entries);
    return [...fields];
  }, [result]);
  // Copying a whole directory isn't supported by copyToSide (it looks up a
  // single file), so directories are excluded here — row buttons already
  // hide copy actions for them. Without this the toolbar buttons were
  // enabled for folders and failed with "not found on source side".
  const selectedEntry = findSelectedEntry();
  const hasSelectionWithBothSides =
    !!selectedEntry &&
    !selectedEntry.is_directory &&
    selectedEntry.status !== "left_only" &&
    selectedEntry.status !== "right_only";

  const gitToggleTitle = options.respect_gitignore
    ? "Respect .gitignore (grey out ignored, collapsed by default)"
    : "Ignore .gitignore";

  const folderWrapRef = useRef<HTMLDivElement>(null);
  const folderSize = useElementSize(folderWrapRef, result !== null);
  const folderLayout = useViewLayout("folder", session.id, folderSize);
  const setFolderSplitRatio = useLayoutStore((s) => s.setSplitRatio);
  const setFolderPreset = useLayoutStore((s) => s.setPreset);
  const setRegionState = useLayoutStore((s) => s.setRegionState);
  const setBottomTab = useLayoutStore((s) => s.setBottomTab);
  const folderEffectivePreset = getEffectivePreset(folderLayout, folderSize.width);
  const folderSplitRatio = getEffectiveSplitRatio(folderLayout);
  const isFolderOverUnder = folderEffectivePreset.preset === "over-under";
  const isLogPanelOpen = folderLayout.regions.bottomPanel.visible;

  const logEntries = useMemo(() => {
    void logVersion;
    return logBufferRef.current.toArray();
  }, [logVersion]);
  const logErrorCount = useMemo(
    () => logEntries.filter((e) => e.level === "error").length,
    [logEntries]
  );

  const toggleLogPanel = useCallback(() => {
    const nextOpen = !isLogPanelOpen;
    if (nextOpen) {
      setBottomTab("folder", "log", session.id);
    }
    setRegionState("folder", "bottomPanel", { visible: nextOpen }, session.id);
  }, [isLogPanelOpen, session.id, setBottomTab, setRegionState]);

  const bottomPanelConfig = useMemo<PanelSlotConfig>(
    () => ({
      title: "Comparison Log",
      ariaLabel: "Folder comparison log panel",
      activeTabId: "log",
      tabs: [
        {
          id: "log",
          label: "Log",
          badge: logEntries.length > 0 ? logEntries.length : undefined,
          content: (
            <FolderLogPanel
              entries={logEntries}
              droppedCount={logBufferRef.current.dropped}
              onClear={clearLog}
              onSelectPath={handleSelectLogPath}
            />
          ),
        },
      ],
    }),
    [logEntries, clearLog, handleSelectLogPath]
  );

  // Wire Folder Compare commands through the shared CommandRegistry
  useCommandHandlers(
    {
      "folder.compareSubfolder": {
        run: (ctx) => {
          const entry = (ctx.args?.entry as FolderEntry | undefined) ?? findSelectedEntry();
          if (entry && entry.is_directory) handleCompareSubfolder(entry);
        },
      },
      "folder.compressToZip": {
        enabled: () => (!writable ? "commands.reason.notWritable" : true),
        run: (ctx) => {
          const entry = (ctx.args?.entry as FolderEntry | undefined) ?? findSelectedEntry();
          if (entry) void handleCompressEntryToZip(entry);
        },
      },
      "folder.excludeEntry": {
        run: (ctx) => {
          const entry = (ctx.args?.entry as FolderEntry | undefined) ?? findSelectedEntry();
          if (entry) handleExclude(entry);
        },
      },
      "folder.copyLeftToRight": {
        enabled: () => {
          if (session.readOnly) return "commands.reason.readOnly";
          if (!writable) return "commands.reason.notWritable";
          if (!selected) return "commands.reason.noSelection";
          return true;
        },
        run: () => {
          const e = findSelectedEntry();
          if (e && e.status !== "left_only") void handleCopy(e, "left-to-right");
        },
      },
      "folder.copyRightToLeft": {
        enabled: () => {
          if (session.readOnly) return "commands.reason.readOnly";
          if (!writable) return "commands.reason.notWritable";
          if (!selected) return "commands.reason.noSelection";
          return true;
        },
        run: () => {
          const e = findSelectedEntry();
          if (e && e.status !== "right_only") void handleCopy(e, "right-to-left");
        },
      },
      "folder.mirrorLeftToRight": {
        enabled: () => {
          if (session.readOnly) return "commands.reason.readOnly";
          if (!writable) return "commands.reason.notWritable";
          if (!result || loading) return "commands.reason.jobRunning";
          return true;
        },
        run: () => requestSync("mirror"),
      },
      "folder.expandAll": {
        run: () => {
          if (!result) return;
          const all = new Set<string>();
          const walk = (es: FolderEntry[]) => {
            for (const e of es) {
              if (e.is_directory) {
                all.add(e.relative_path);
                walk(e.children);
              }
            }
          };
          walk(result.entries);
          setExpanded(all);
        },
      },
      "folder.collapseAll": {
        run: () => setExpanded(new Set()),
      },
    },
    { view: "folder" }
  );

  // Open context menu via keyboard (ContextMenu key or Shift+F10) for the selected row
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
        const entry = findSelectedEntry();
        if (!entry) return;
        e.preventDefault();
        const rowEl = document.querySelector<HTMLElement>(
          `[data-row="${CSS.escape(entry.relative_path)}"]`
        );
        const rect = rowEl?.getBoundingClientRect();
        openContextMenuFor(rect ? rect.left + 40 : 120, rect ? rect.bottom : 120, entry);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [findSelectedEntry, openContextMenuFor]);

  return (
    <ComparisonShell
      type="folder"
      sessionId={session.id}
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={updateLeftPath}
      onRightPathChange={updateRightPath}
      onRefresh={handleRefresh}
      loading={loading}
      readOnly={session.readOnly}
      progress={job.visibleProgress}
      onCancel={job.cancel}
      stale={job.stale}
      bottomPanel={bottomPanelConfig}
      toolbar={
        <>
          <ToolButton
            title="Compare file contents byte-by-byte (off: size + modified time)"
            active={effectiveCriteria.content !== "none"}
            onClick={() => {
              const turningOn = effectiveCriteria.content === "none";
              const nextContent = turningOn
                ? effectiveCriteria.content === "rules"
                  ? "rules"
                  : "binary"
                : "none";
              if (sessionCriteria) {
                applyCriteria({
                  ...effectiveCriteria,
                  content: nextContent,
                  contentWhen: turningOn ? "always" : "if-quick-same",
                  overrideQuick: turningOn,
                });
              } else {
                updateOptions((o) => ({
                  ...o,
                  compare_contents: turningOn,
                  content: nextContent,
                }));
              }
            }}
          >
            <Hash size={16} /> Contents
          </ToolButton>
          {(() => {
            const contentMode = resolveFolderContentMode(effectiveOptions);
            const isRulesMode = contentMode === "rules";
            const effRules = mergeRules(DEFAULT_RULES, effectiveOptions.rules);
            const commentsIgnored = resolveImportanceRules(effRules).comments === "ignore";
            return (
              <>
                <button
                  type="button"
                  title="Rules-based content comparison (uses language grammar and importance rules)"
                  aria-label="Rules-based content comparison"
                  aria-pressed={isRulesMode}
                  data-testid="folder-rules-mode-toggle"
                  onClick={() => {
                    const nextRules = !isRulesMode;
                    const nextContent = nextRules
                      ? "rules"
                      : effectiveOptions.compare_contents
                        ? "binary"
                        : "none";
                    if (sessionCriteria) {
                      applyCriteria({
                        ...effectiveCriteria,
                        content: nextContent,
                        contentWhen: nextRules ? "always" : effectiveCriteria.contentWhen,
                        overrideQuick: nextRules ? true : effectiveCriteria.overrideQuick,
                      });
                    } else {
                      updateOptions((o) => ({
                        ...o,
                        compare_contents: nextRules ? true : o.compare_contents,
                        content: nextContent,
                      }));
                    }
                  }}
                  className={clsx(
                    "toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
                    isRulesMode
                      ? "bg-bc-blue/10 text-bc-blue ring-1 ring-bc-blue/20"
                      : "text-bc-text-muted hover:text-bc-text"
                  )}
                >
                  <Sparkles size={14} /> Rules
                </button>
                {isRulesMode && (
                  <button
                    type="button"
                    title="Ignore comments in rules-based folder comparison"
                    aria-label="Ignore comments in folder comparison"
                    aria-pressed={commentsIgnored}
                    data-testid="folder-ignore-comments-toggle"
                    onClick={() =>
                      updateOptions((o) => {
                        const base = mergeRules(DEFAULT_RULES, o.rules);
                        const prevImp = resolveImportanceRules(base);
                        const nextIgnore = prevImp.comments !== "ignore";
                        return {
                          ...o,
                          rules: {
                            ...(o.rules ?? {}),
                            comments: nextIgnore ? "ignore" : "compare",
                            importance: {
                              ...prevImp,
                              comments: nextIgnore ? "ignore" : "unimportant",
                            },
                          },
                        };
                      })
                    }
                    className={clsx(
                      "toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
                      commentsIgnored
                        ? "bg-bc-blue/10 text-bc-blue ring-1 ring-bc-blue/20"
                        : "text-bc-text-muted hover:text-bc-text"
                    )}
                  >
                    <MessageSquareOff size={14} /> Ignore comments
                  </button>
                )}
              </>
            );
          })()}
          <button
            type="button"
            title="Configure folder comparison criteria (CRC-32, binary, rules, version, timestamps, attributes, symlinks)"
            aria-label="Comparison criteria"
            data-testid="folder-criteria-button"
            onClick={() => setShowCriteriaModal(true)}
            className={clsx(
              "toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
              sessionCriteria
                ? "bg-bc-blue/10 text-bc-blue ring-1 ring-bc-blue/20"
                : "text-bc-text-muted hover:text-bc-text"
            )}
          >
            <SlidersHorizontal size={14} /> Criteria
          </button>
          <ToolButton
            title={options.include_hidden ? "Hide hidden files" : "Show hidden files"}
            active={options.include_hidden}
            onClick={() => updateOptions((o) => ({ ...o, include_hidden: !o.include_hidden }))}
          >
            {options.include_hidden ? <Eye size={16} /> : <EyeOff size={16} />}
          </ToolButton>
          <ToolButton
            title={gitToggleTitle}
            active={!!options.respect_gitignore}
            onClick={() => updateOptions((o) => ({ ...o, respect_gitignore: !o.respect_gitignore }))}
          >
            <GitBranch size={16} /> Git
          </ToolButton>
          <ToolButton title="Filename filters" active={showFilters} onClick={() => setShowFilters((s) => !s)}>
            <Filter size={16} />
          </ToolButton>
          {excludedPaths.size > 0 && (
            <ToolButton title={`Clear ${excludedPaths.size} excluded folder(s)`} onClick={clearExcluded}>
              <XCircle size={16} /> Clear excludes
            </ToolButton>
          )}
          <ToolSeparator />
          <ToolButton
            title="Copy selected to right"
            onClick={() => {
              const e = findSelectedEntry();
              if (e && e.status !== "left_only") handleCopy(e, "left-to-right");
            }}
            disabled={!selected || !hasSelectionWithBothSides || !writable}
          >
            <ArrowRight size={16} />
          </ToolButton>
          <ToolButton
            title="Copy selected to left"
            onClick={() => {
              const e = findSelectedEntry();
              if (e && e.status !== "right_only") handleCopy(e, "right-to-left");
            }}
            disabled={!selected || !hasSelectionWithBothSides || !writable}
          >
            <ArrowLeft size={16} />
          </ToolButton>
          <ToolSeparator />
          <span className="text-xs text-bc-text-muted px-1">Sync:</span>
          <ToolButton
            title="Mirror: make right identical to left"
            onClick={() => requestSync("mirror")}
            disabled={!result || loading || !writable}
          >
            <Play size={14} /> Mirror →
          </ToolButton>
          <ToolSeparator />
          <div className="segmented">
            <ToolButton title="Show all" active={displayFilter === "all"} onClick={() => setDisplayFilter("all")}>
              All
            </ToolButton>
            <ToolButton title="Show differences only" active={displayFilter === "diffs"} onClick={() => setDisplayFilter("diffs")}>
              Diffs
            </ToolButton>
            <ToolButton title="Show left-only files" active={displayFilter === "left"} onClick={() => setDisplayFilter("left")}>
              <ArrowLeft size={16} /> Left
            </ToolButton>
            <ToolButton title="Show right-only files" active={displayFilter === "right"} onClick={() => setDisplayFilter("right")}>
              <ArrowRight size={16} /> Right
            </ToolButton>
          </div>
          <ToolSeparator />
          <ToolButton
            title="Expand all"
            onClick={() => {
              if (!result) return;
              const all = new Set<string>();
              const walk = (es: FolderEntry[]) => {
                for (const e of es) {
                  if (e.is_directory) {
                    all.add(e.relative_path);
                    walk(e.children);
                  }
                }
              };
              walk(result.entries);
              setExpanded(all);
            }}
          >
            <ChevronDown size={16} />
          </ToolButton>
          <ToolButton title="Collapse all" onClick={() => setExpanded(new Set())}>
            <ChevronUp size={16} />
          </ToolButton>
          <ToolSeparator />
          <button
            type="button"
            title="Configure visible columns, order, and display options"
            aria-label="Configure columns"
            data-testid="folder-columns-button"
            onClick={() => setShowColumnsModal(true)}
            className="toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-bc-text-muted hover:text-bc-text"
          >
            <Columns3 size={14} /> Columns
          </button>
          <button
            type="button"
            title="Open status legend and filter by status"
            aria-label="Status legend"
            data-testid="folder-legend-button"
            onClick={() => setShowLegendModal(true)}
            className={clsx(
              "toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
              statusFilter
                ? "bg-bc-blue/10 text-bc-blue ring-1 ring-bc-blue/20"
                : "text-bc-text-muted hover:text-bc-text"
            )}
          >
            <BookOpen size={14} /> Legend
          </button>
          <button
            type="button"
            title="Toggle comparison log panel"
            aria-label="Comparison log"
            aria-pressed={isLogPanelOpen}
            data-testid="folder-log-button"
            onClick={toggleLogPanel}
            className={clsx(
              "toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
              isLogPanelOpen
                ? "bg-bc-blue/10 text-bc-blue ring-1 ring-bc-blue/20"
                : "text-bc-text-muted hover:text-bc-text"
            )}
          >
            <ScrollText size={14} /> Log
            {logErrorCount > 0 && (
              <span
                data-testid="folder-log-error-badge"
                className="rounded-full bg-bc-error/15 px-1.5 py-px font-mono text-[10px] font-semibold text-bc-error tabular-nums"
              >
                {logErrorCount}
              </span>
            )}
          </button>
          {statusFilter && (
            <button
              type="button"
              data-testid="folder-clear-status-filter"
              onClick={() => setStatusFilter(null)}
              title="Clear status filter"
              className="toolbar-btn inline-flex items-center gap-1 rounded-md border border-bc-blue/30 bg-bc-blue/10 px-2 py-0.5 text-xs font-medium text-bc-blue"
            >
              <FilterX size={12} /> {getStatusDefinition(statusFilter).label}
            </button>
          )}
          {!hasSnapshotSide && (leftPath || rightPath) && (
            <>
              <ToolSeparator />
              <ToolButton
                title="Capture a read-only folder snapshot"
                onClick={() => setShowCaptureSnapshot(true)}
                disabled={loading}
              >
                <Camera size={14} /> Snapshot
              </ToolButton>
            </>
          )}
          {hasSnapshotSide && (
            <>
              <ToolSeparator />
              <span
                data-testid="folder-snapshot-badge"
                className="inline-flex items-center gap-1 rounded border border-bc-blue/30 bg-bc-blue/10 px-2 py-0.5 text-xs font-medium text-bc-blue"
                title={
                  snapshotHeaders.left?.createdAt || snapshotHeaders.right?.createdAt
                    ? `Snapshot captured ${formatTimestamp(Date.parse(snapshotHeaders.left?.createdAt ?? snapshotHeaders.right?.createdAt ?? "") || 0)} (read-only)`
                    : "Snapshot side is read-only"
                }
              >
                <Lock size={12} /> Snapshot
              </span>
              {leftIsSnapshot !== rightIsSnapshot && leftPath && rightPath && (
                <ToolButton
                  title="Verify live folder against snapshot"
                  onClick={() => setShowVerifySnapshot(true)}
                  disabled={loading}
                >
                  <ShieldCheck size={14} /> Verify
                </ToolButton>
              )}
            </>
          )}
          {hasArchiveSide && (
            <>
              <ToolSeparator />
              <span
                data-testid="folder-archive-lock-badge"
                className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300"
                title="Archive side is read-only"
              >
                <Lock size={12} /> Archive (read-only)
              </span>
              <ToolButton
                title={selected ? `Extract "${selected}"…` : "Extract archive…"}
                onClick={() => void handleExtractFromArchive()}
                disabled={loading || Boolean(session.readOnly)}
              >
                <Download size={14} /> Extract…
              </ToolButton>
            </>
          )}
        </>
      }
      footer={
        <div className="flex items-center gap-4 flex-wrap">
          {stats && (
            <>
              <span>Equal: {stats.equal}</span>
              <span className="text-bc-diff">Different: {stats.different}</span>
              <span className="text-bc-left">Left only: {stats.left_only}</span>
              <span className="text-bc-right">Right only: {stats.right_only}</span>
              <span>Folders: {stats.folders_compared}</span>
              {(stats.errors ?? 0) > 0 && <span className="text-bc-error">Errors: {stats.errors}</span>}
              {(stats.unknown ?? 0) > 0 && <span className="text-bc-unknown">Unknown: {stats.unknown}</span>}
              {(stats.links ?? 0) > 0 && <span className="text-bc-link">Links: {stats.links}</span>}
              {excludedPaths.size > 0 && <span className="text-bc-text-muted">Excluded: {excludedPaths.size}</span>}
            </>
          )}
          {selectedEntry?.detail && (
            <span
              data-testid="folder-selected-detail"
              className="text-xs text-bc-text-muted"
              title={selectedEntry.detail.quick.reasons.join("; ") || undefined}
            >
              Method: {selectedEntry.detail.method}
              {selectedEntry.detail.method === "crc32"
                ? ` (L: ${formatCrc32(selectedEntry.left?.crc32)} / R: ${formatCrc32(selectedEntry.right?.crc32)})`
                : ""}
              {selectedEntry.detail.overridden ? " [overridden]" : ""}
              {selectedEntry.detail.verdictSummary ? ` — ${selectedEntry.detail.verdictSummary}` : ""}
              {selectedEntry.detail.error ? ` — ${selectedEntry.detail.error.code}: ${selectedEntry.detail.error.message}` : ""}
            </span>
          )}
          {!writable && result && (
            <span className="italic">
              {hasSnapshotSide
                ? "Snapshot side is read-only — copy and sync writes are disabled"
                : "read-only — pick folders via Browse in a Chromium browser to enable copying"}
            </span>
          )}
          {statusMsg && <span className="text-bc-equal">{statusMsg}</span>}
          {error && <span className="text-bc-diff">Error: {error}</span>}
        </div>
      }
    >
      {showFilters && (
        <div className="absolute top-0 left-0 right-0 z-20 flex items-center gap-3 px-4 py-2 bg-bc-panel border-b border-bc-border shadow">
          <label className="text-xs text-bc-text-muted flex items-center gap-1.5 flex-1">
            Include:
            <input
              type="text"
              value={options.file_filter}
              onChange={(e) => updateOptions((o) => ({ ...o, file_filter: e.target.value }))}
              placeholder="*.txt; *.md"
              className="flex-1 rounded border border-bc-border bg-bc-bg px-2 py-0.5 text-sm outline-none focus:border-bc-blue"
              spellCheck={false}
            />
          </label>
          <label className="text-xs text-bc-text-muted flex items-center gap-1.5 flex-1">
            Exclude:
            <input
              type="text"
              value={options.exclude_filter}
              onChange={(e) => updateOptions((o) => ({ ...o, exclude_filter: e.target.value }))}
              placeholder="*.log; node_modules/**"
              className="flex-1 rounded border border-bc-border bg-bc-bg px-2 py-0.5 text-sm outline-none focus:border-bc-blue"
              spellCheck={false}
            />
          </label>
          <ToolButton title="Apply filters" onClick={() => runCompare(true)} disabled={loading}>
            <RefreshCw size={14} /> Apply
          </ToolButton>
        </div>
      )}
      <div className="flex h-full flex-col">
        <RestoreBanner names={unrestorable} />
        {unsupportedMetadataFields.length > 0 && (
          <div
            role="status"
            data-testid="folder-metadata-unsupported-banner"
            className="flex items-center gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-200"
          >
            <Info size={14} className="shrink-0" />
            <span>
              Requested metadata ({unsupportedMetadataFields.join(", ")}) is not supported by this
              provider and was skipped without marking differences.
            </span>
          </div>
        )}
        {changeSummary && (
          <div
            data-testid="folder-change-summary"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-bc-border/60 bg-bc-panel/50 px-3 py-1 text-[11px] text-bc-text-muted"
          >
            <div className="flex flex-wrap items-center gap-2">
              {changeSummary.different > 0 && (
                <button
                  type="button"
                  onClick={() => setStatusFilter((cur) => (cur === "different" ? null : "different"))}
                  className="hover:underline font-medium text-bc-diff"
                >
                  {changeSummary.different} different
                </button>
              )}
              {changeSummary.leftOnly > 0 && (
                <button
                  type="button"
                  onClick={() => setStatusFilter((cur) => (cur === "left_only" ? null : "left_only"))}
                  className="hover:underline font-medium text-bc-left"
                >
                  {changeSummary.leftOnly} left-only
                </button>
              )}
              {changeSummary.rightOnly > 0 && (
                <button
                  type="button"
                  onClick={() => setStatusFilter((cur) => (cur === "right_only" ? null : "right_only"))}
                  className="hover:underline font-medium text-bc-right"
                >
                  {changeSummary.rightOnly} right-only
                </button>
              )}
              {changeSummary.errors > 0 && (
                <button
                  type="button"
                  onClick={() => setStatusFilter((cur) => (cur === "error" ? null : "error"))}
                  className="hover:underline font-medium text-bc-error"
                >
                  {changeSummary.errors} error{changeSummary.errors === 1 ? "" : "s"}
                </button>
              )}
              {changeSummary.unknown > 0 && (
                <button
                  type="button"
                  onClick={() => setStatusFilter((cur) => (cur === "unknown" ? null : "unknown"))}
                  className="hover:underline font-medium text-bc-unknown"
                >
                  {changeSummary.unknown} unknown
                </button>
              )}
              {changeSummary.links > 0 && (
                <button
                  type="button"
                  onClick={() => setStatusFilter((cur) => (cur === "link" ? null : "link"))}
                  className="hover:underline font-medium text-bc-link"
                >
                  {changeSummary.links} link{changeSummary.links === 1 ? "" : "s"}
                </button>
              )}
              {changeSummary.different === 0 &&
                changeSummary.leftOnly === 0 &&
                changeSummary.rightOnly === 0 &&
                changeSummary.errors === 0 &&
                changeSummary.unknown === 0 && (
                  <span className="font-medium text-bc-equal">All {changeSummary.equal} file(s) equal</span>
                )}
            </div>
            {reviewed.size > 0 && (
              <span data-testid="folder-reviewed-count" className="font-mono tabular-nums text-bc-equal">
                Reviewed: {reviewed.size}
              </span>
            )}
          </div>
        )}
        <div ref={folderWrapRef} className="flex-1 overflow-hidden">
      {error && !result ? (
        <div className="flex items-center justify-center h-full text-bc-diff p-4 text-center">{error}</div>
      ) : !result ? (
        <div className="flex items-center justify-center h-full text-bc-text-muted">
          {loading ? "Comparing folders..." : "Select folders to compare"}
        </div>
      ) : (
        <FolderVirtualTree
          ref={treeRef}
          rows={flatRows}
          columns={visibleColumns}
          sortState={sortState}
          expanded={expanded}
          selected={selected}
          reviewed={reviewed}
          writable={writable}
          statusLabelMode={statusLabelMode}
          isOverUnder={isFolderOverUnder}
          splitRatio={folderSplitRatio}
          layoutPreset={folderEffectivePreset.preset}
          snapshotCaptureTime={
            hasSnapshotSide
              ? {
                  left: leftIsSnapshot
                    ? (snapshotHeaders.left ? Date.parse(snapshotHeaders.left.createdAt) || null : null)
                    : undefined,
                  right: rightIsSnapshot
                    ? (snapshotHeaders.right ? Date.parse(snapshotHeaders.right.createdAt) || null : null)
                    : undefined,
                }
              : undefined
          }
          onSelect={setSelected}
          onToggleExpand={toggleExpand}
          onOpen={(entry) => void handleOpenInDiff(entry)}
          onCopy={(entry, dir) => void handleCopy(entry, dir)}
          onDelete={handleRequestDelete}
          onContextMenu={openContextMenuFor}
          onToggleReviewed={handleToggleReviewed}
          onSortClick={handleSortClick}
          onResizeColumn={handleResizeColumn}
          onAutoFitColumn={handleAutoFitColumn}
          onScrollTopChange={handleTreeScrollTop}
          onSplitChange={() => {}}
          onSplitCommit={(finalRatio) => {
            if (
              !isFolderOverUnder &&
              (folderLayout.preset === "focus-left" || folderLayout.preset === "focus-right")
            ) {
              setFolderPreset("folder", "side-by-side", session.id);
            }
            setFolderSplitRatio("folder", finalRatio, session.id);
          }}
          onSplitReset={() => {
            if (!isFolderOverUnder) {
              setFolderPreset("folder", "side-by-side", session.id);
            }
            setFolderSplitRatio("folder", SPLIT_RATIO_DEFAULT, session.id);
          }}
        />
      )}
        </div>
      </div>
      {contextMenu && (() => {
        const entry = contextMenu.entry;
        const extraItems: ContextMenuExtraItem[] = [];
        if (!entry.is_directory) {
          const ctxInputs: Partial<Record<InputSlot, SessionInput>> = {};
          const hasLeft =
            entry.status !== "right_only" && entry.status !== "folder_right_only";
          const hasRight =
            entry.status !== "left_only" && entry.status !== "folder_left_only";
          if (hasLeft) {
            ctxInputs.left = makeSessionInput("left", entry.name, entry.name, "file");
          }
          if (hasRight) {
            ctxInputs.right = makeSessionInput("right", entry.name, entry.name, "file");
          }
          const fmt = contextMenu.format;
          const compatible = listCompatibleViews(
            {
              inputs: ctxInputs,
              formats: fmt
                ? {
                    ...(hasLeft ? { left: fmt } : {}),
                    ...(hasRight ? { right: fmt } : {}),
                  }
                : {},
              sample: contextMenu.sample,
            },
            OPEN_IN_CANDIDATES
          );
          for (const v of compatible) {
            extraItems.push({
              id: `open-in:${v.kind}`,
              label: v.label,
              sectionTitle: "Open in",
              iconNode: <ViewIcon name={v.icon} size={13} className={v.color} />,
              onSelect: () => {
                void handleOpenInDiff(entry, v.kind);
              },
            });
          }
        }
        if (entry.left?.kind === "symlink" || entry.right?.kind === "symlink") {
          extraItems.push({
            id: "folder:compare-link-targets",
            label: "Compare targets",
            iconNode: <Link2 size={14} />,
            onSelect: () => {
              void handleCompareLinkTargets(entry);
            },
          });
        }
        extraItems.push({
          id: "folder:compare-with",
          label: "Compare with…",
          iconNode: <ArrowLeftRight size={14} />,
          onSelect: () => {
            const hasLeft =
              entry.status !== "right_only" && entry.status !== "folder_right_only";
            const targetPath = hasLeft
              ? joinFsPath(leftPath, entry.relative_path)
              : joinFsPath(rightPath, entry.relative_path);
            useLauncherStore.getState().openCompareDialog({
              mode: entry.is_directory ? "folders" : "files",
              left: pathToInputRef(targetPath, entry.name),
              right: null,
            });
          },
        });
        extraItems.push({
          id: "folder:file-info",
          label: "File Info…",
          iconNode: <Info size={14} />,
          onSelect: () => {
            const hasLeft =
              entry.status !== "right_only" && entry.status !== "folder_right_only";
            const hasRight =
              entry.status !== "left_only" && entry.status !== "folder_left_only";
            const l = hasLeft && leftPath ? joinFsPath(leftPath, entry.relative_path) : null;
            const r = hasRight && rightPath ? joinFsPath(rightPath, entry.relative_path) : null;
            useLauncherStore.getState().openFileInfo(l, r);
          },
        });
        const canCompareSubfolder =
          entry.is_directory &&
          entry.status !== "folder_left_only" &&
          entry.status !== "folder_right_only";

        return (
          <CommandContextMenu
            surface="folder"
            x={contextMenu.x}
            y={contextMenu.y}
            header={`${entry.is_directory ? "Folder" : "File"}: ${entry.name}`}
            contextPatch={{
              hasTargetEntry: true,
              targetEntryIsDirectory: canCompareSubfolder,
              readOnly: !writable || Boolean(session.readOnly),
            }}
            commandArgs={{ entry }}
            extraItems={extraItems}
            onClose={() => setContextMenu(null)}
          />
        );
      })()}
      {confirmSync && (
        <div className="absolute inset-0 bg-black/40 flex items-center justify-center z-30">
          <div role="dialog" aria-modal="true" className="bg-bc-panel border border-bc-border rounded-lg p-4 max-w-md shadow-xl">
            <h3 className="font-semibold mb-2">Confirm mirror</h3>
            <p className="text-sm text-bc-text-muted mb-2">Make the RIGHT folder identical to the LEFT folder:</p>
            <ul className="text-sm mb-4 list-disc pl-5 space-y-0.5">
              <li>
                Copy <span className="font-mono text-bc-text">{confirmSync.plan.copy}</span> file(s) to the right,
                overwriting existing ones
              </li>
              <li className={confirmSync.plan.delete > 0 ? "text-bc-diff" : undefined}>
                Permanently delete <span className="font-mono">{confirmSync.plan.delete}</span> right-only file(s)
              </li>
            </ul>
            <div className="flex justify-end gap-2">
              <button onClick={() => setConfirmSync(null)} className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-sm">
                Cancel
              </button>
              <button
                onClick={() => handleSync(confirmSync.direction)}
                disabled={confirmSync.plan.copy + confirmSync.plan.delete === 0}
                className="rounded-md bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white px-3 py-1.5 text-sm font-medium"
              >
                Mirror
              </button>
            </div>
          </div>
        </div>
      )}
      {extractConflict && (
        <div className="absolute inset-0 bg-black/40 flex items-center justify-center z-30">
          <div
            role="dialog"
            aria-modal="true"
            data-testid="folder-extract-conflict-dialog"
            className="bg-bc-panel border border-bc-border rounded-lg p-4 max-w-md shadow-xl"
          >
            <h3 className="font-semibold mb-2">Overwrite existing files?</h3>
            <p className="text-sm text-bc-text-muted mb-2">
              <span className="font-mono text-bc-text">{extractConflict.conflicts.length}</span>{" "}
              conflicting file(s) already exist in{" "}
              <span className="font-mono text-bc-text">
                {displayName(extractConflict.destinationDir)}
              </span>
              :
            </p>
            <ul className="mb-4 max-h-32 list-disc overflow-auto pl-5 font-mono text-xs text-bc-text-muted">
              {extractConflict.conflicts.slice(0, 5).map((p) => (
                <li key={p}>{p}</li>
              ))}
              {extractConflict.conflicts.length > 5 && (
                <li className="italic">…and {extractConflict.conflicts.length - 5} more</li>
              )}
            </ul>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setExtractConflict(null)}
                className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-sm"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const c = extractConflict;
                  setExtractConflict(null);
                  void runExtractFromArchive(c.archiveRoot, c.destinationDir, c.entryPaths, "skip");
                }}
                className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-sm"
              >
                Skip
              </button>
              <button
                type="button"
                onClick={() => {
                  const c = extractConflict;
                  setExtractConflict(null);
                  void runExtractFromArchive(c.archiveRoot, c.destinationDir, c.entryPaths, "overwrite");
                }}
                className="rounded-md bg-red-600 hover:bg-red-700 text-white px-3 py-1.5 text-sm font-medium"
              >
                Overwrite
              </button>
            </div>
          </div>
        </div>
      )}
      {compressConflict && (
        <div className="absolute inset-0 bg-black/40 flex items-center justify-center z-30">
          <div
            role="dialog"
            aria-modal="true"
            data-testid="compress-conflict-dialog"
            className="bg-bc-panel border border-bc-border rounded-lg p-4 max-w-md shadow-xl"
          >
            <h3 className="font-semibold mb-2">Overwrite existing archive?</h3>
            <p className="text-sm text-bc-text-muted mb-4">
              <span className="font-mono text-bc-text">{compressConflict.entry.name}.zip</span>{" "}
              already exists. Overwrite it with a new ZIP archive?
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCompressConflict(null)}
                className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-sm"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const c = compressConflict;
                  setCompressConflict(null);
                  void runCompressEntryToZip(c.entry, c.srcPath, c.destZip, true);
                }}
                className="rounded-md bg-red-600 hover:bg-red-700 text-white px-3 py-1.5 text-sm font-medium"
              >
                Overwrite
              </button>
            </div>
          </div>
        </div>
      )}
      {askArchivePrompt && (
        <div className="absolute inset-0 bg-black/40 flex items-center justify-center z-30">
          <div
            role="dialog"
            aria-modal="true"
            data-testid="archive-ask-dialog"
            className="bg-bc-panel border border-bc-border rounded-lg p-4 max-w-md shadow-xl"
          >
            <h3 className="font-semibold mb-2">Open archive &ldquo;{askArchivePrompt.entry.name}&rdquo;</h3>
            <p className="text-sm text-bc-text-muted mb-4">
              Browse this {askArchivePrompt.format.toUpperCase()} archive as a folder or inspect it as a binary file?
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => setAskArchivePrompt(null)}
                className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-sm"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const p = askArchivePrompt;
                  setAskArchivePrompt(null);
                  setArchiveOpenBehavior(p.format, "treat-as-file");
                  onOpen(createSession(p.inputs, { view: "hex", formatId: "hex.binary", sample: p.sample }));
                }}
                className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-sm"
              >
                Always as file
              </button>
              <button
                type="button"
                onClick={() => {
                  const p = askArchivePrompt;
                  setAskArchivePrompt(null);
                  onOpen(createSession(p.inputs, { view: "hex", formatId: "hex.binary", sample: p.sample }));
                }}
                className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-sm"
              >
                Treat as file
              </button>
              <button
                type="button"
                onClick={() => {
                  const p = askArchivePrompt;
                  setAskArchivePrompt(null);
                  onOpen(
                    createSession(p.inputs, {
                      view: "archive",
                      formatId: "archive.bundle",
                      readOnly: true,
                      sample: p.sample,
                    })
                  );
                }}
                className="btn-primary rounded-md px-3 py-1.5 text-sm font-medium text-white"
              >
                Open as folder
              </button>
            </div>
          </div>
        </div>
      )}
      {showCriteriaModal && (
        <FolderCriteriaModal
          criteria={effectiveCriteria}
          onApply={applyCriteria}
          onClose={() => setShowCriteriaModal(false)}
        />
      )}
      {showColumnsModal && (
        <FolderColumnChooser
          columns={columnStates}
          supportedRequirements={supportedColumnReqs}
          directoriesFirst={sortState.directoriesFirst}
          statusLabelMode={statusLabelMode}
          onChangeColumns={updateColumnStates}
          onResetColumns={() => {
            updateColumnStates(createDefaultColumnStates());
            pushLog({
              level: "info",
              scope: "settings",
              message: "Reset folder columns to defaults",
            });
          }}
          onSaveAsDefault={() => {
            setAppDefaultColumns(columnStates);
            pushLog({
              level: "info",
              scope: "settings",
              message: "Saved current folder columns as app default",
            });
          }}
          onToggleDirectoriesFirst={(next) => {
            setAppDirectoriesFirst(next);
            updateSortState({ ...sortState, directoriesFirst: next });
          }}
          onChangeStatusLabelMode={handleChangeStatusLabelMode}
          onClose={() => setShowColumnsModal(false)}
        />
      )}
      {showLegendModal && (
        <FolderLegendModal
          counts={statusCounts}
          activeStatusFilter={statusFilter}
          onSelectStatusFilter={(next) => setStatusFilter(next)}
          onClose={() => setShowLegendModal(false)}
        />
      )}
      {showCaptureSnapshot && (
        <CaptureSnapshotModal
          initialRoot={!leftIsSnapshot ? leftPath : rightPath}
          onClose={() => setShowCaptureSnapshot(false)}
        />
      )}
      {showVerifySnapshot && hasSnapshotSide && (
        <CompareSnapshotModal
          initialSnapshotPath={leftIsSnapshot ? leftPath : rightPath}
          initialLivePath={leftIsSnapshot ? rightPath : leftPath}
          autoVerify
          onClose={() => setShowVerifySnapshot(false)}
        />
      )}
      {confirmDelete && (
        <div className="absolute inset-0 bg-black/40 flex items-center justify-center z-30">
          <div className="bg-bc-panel border border-bc-border rounded-lg p-4 max-w-md shadow-xl">
            <h3 className="font-semibold mb-2">Confirm delete</h3>
            <p className="text-sm text-bc-text-muted mb-4">
              Permanently delete <span className="text-bc-text font-mono">{confirmDelete.side === "left" ? "LEFT" : "RIGHT"}</span>{" "}
              <span className="text-bc-text font-mono">{confirmDelete.entry.relative_path}</span>
              {confirmDelete.entry.is_directory ? " and everything inside it?" : "?"}
            </p>
            <div className="flex justify-end gap-2">
              <button onClick={() => setConfirmDelete(null)} className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-sm">
                Cancel
              </button>
              <button onClick={handleDeleteConfirmed} className="rounded-md bg-red-600 hover:bg-red-700 text-white px-3 py-1.5 text-sm font-medium">
                Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </ComparisonShell>
  );
}

export default FolderCompareView;
