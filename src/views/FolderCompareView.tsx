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
import { FolderAlignmentModal } from "@/components/folder/FolderAlignmentModal";
import { FolderColumnChooser, type StatusLabelMode } from "@/components/folder/FolderColumnChooser";
import {
  FolderConflictDialog,
  type BatchConflictResolution,
} from "@/components/folder/FolderConflictDialog";
import {
  FolderDeleteDialog,
  type DeleteTargetSummary,
} from "@/components/folder/FolderDeleteDialog";
import { FolderFilterBar } from "@/components/folder/FolderFilterBar";
import { FolderFilterDialog, type FilterDialogTab } from "@/components/folder/FolderFilterDialog";
import { FolderLegendModal } from "@/components/folder/FolderLegendModal";
import { FolderDuplicatesDialog } from "@/components/folder/FolderDuplicatesDialog";
import type { DuplicateFile } from "@/lib/folder/duplicates";
import { FolderLogPanel } from "@/components/folder/FolderLogPanel";
import { FolderProgressPanel } from "@/components/folder/FolderProgressPanel";
import { FolderPropertiesDialog } from "@/components/folder/FolderPropertiesDialog";
import { FolderUndoHistoryPanel } from "@/components/folder/FolderUndoHistoryPanel";
import { PathBar } from "@/components/folder/PathBar";
import { GoToFolderDialog } from "@/components/folder/GoToFolderDialog";
import {
  FolderBatchConfirmDialog,
  type BatchConfirmSummary,
} from "@/components/folder/FolderBatchConfirmDialog";
import {
  CompareQueuePanel,
  type CompareQueueItem,
} from "@/components/folder/CompareQueuePanel";
import {
  FolderVirtualTree,
  type FolderDropPayload,
  type FolderFocusedPane,
  type FolderVirtualTreeHandle,
  type InlineTreeEdit,
} from "@/components/folder/FolderVirtualTree";
import { CaptureSnapshotModal } from "@/components/snapshot/CaptureSnapshotModal";
import { CompareSnapshotModal } from "@/components/snapshot/CompareSnapshotModal";
import { isSnapshotPath, snapshotFsProvider, type SnapshotHeader } from "@/lib/snapshot";
import { RestoreBanner } from "@/components/RestoreBanner";
import { SyncConfirmDialog } from "@/components/sync";
import { useReportSource } from "@/components/report";
import { EmptyState, NoInputState, useSessionFeedback } from "@/components/feedback";
import {
  pickFolder,
  canWrite,
  reloadFromDisk,
} from "@/lib/api";
import {
  buildSyncPlan,
  executeSyncPlan,
  type SyncPlan,
  type SyncPreset,
} from "@/lib/sync";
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
  readPathBytes,
  readPathSample,
  statPath,
  type ExtractConflictPolicy,
  type FsPath,
  type SupportedArchiveFormat,
} from "@/lib/fs";
import {
  FolderLogBuffer,
  FolderWatchTracker,
  UndoJournal,
  LARGE_FILTER_TREE_THRESHOLD,
  applyExpansionDelta,
  buildFilesOnlyEntries,
  buildFlattenedEntries,
  buildFolderTreeIndex,
  buildScanLogEntries,
  collectAffectedRelativePaths,
  collectAncestorPaths,
  computeAutoFitColumnWidth,
  countEntryStatuses,
  createDefaultColumnStates,
  createDefaultFilterState,
  cycleSortState,
  defaultFolderCriteriaCache,
  detectSupportedColumnRequirements,
  executeOperations,
  evaluateFolderFilters,
  flattenVisibleRows,
  formatCrc32,
  fromLegacyDisplayFilter,
  getStatusDefinition,
  planOperations,
  hasPotentiallyBacktrackingFilter,
  pairByPathSuffix,
  pruneExpandedPaths,
  refreshRelativePathInResult,
  resizeColumn,
  resolveFolderCriteria,
  resolveVisibleColumns,
  createAlignmentOverrideId,
  sanitizeAlignmentOverrides,
  sanitizeColumnStates,
  sanitizeFilterPresets,
  sanitizeFilterState,
  sanitizeFolderCriteria,
  sanitizeFolderDisplayMode,
  sanitizeFolderSortState,
  summarizeFolderChanges,
  undoJournalBatch,
  validateEntryName,
  canGoBackPane,
  canGoForwardPane,
  clearSelection,
  collapseNestedEntries,
  computeSelectionStats,
  computeSyncedCounterpartPath,
  createEmptySelection,
  createPaneHistory,
  formatLogicalDisplayPath,
  getPaneRootPath,
  getParentFolderPath,
  goBackPane,
  goForwardPane,
  invertVisibleSelection,
  pruneSelection,
  pushPaneHistory,
  resolveSelectedEntries,
  sanitizePaneHistory,
  selectAllVisible,
  selectByPredicate,
  type BatchExecutionResult,
  type BatchProgress,
  type FolderSelection,
  type PaneNavHistory,
  toLegacyDisplayFilter,
  type AlignmentOverride,
  type ColumnId,
  type ColumnState,
  type FilterEvaluationResult,
  type FilterPreset,
  type FilterState,
  type FolderCriteria,
  type FolderDisplayMode,
  type FolderFlatRow,
  type FolderOperation,
  type FolderSortState,
  type OperationConflict,
  type OverwritePolicy,
} from "@/lib/folder";
import { useAppStore } from "@/stores/appStore";
import { useLauncherStore } from "@/stores/launcherStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useLocale, useT } from "@/lib/i18n";
import { assertSessionUnlocked } from "@/lib/sessions";
import { DEFAULT_RULES, mergeRules, pathToInputRef, resolveImportanceRules, resultCacheKey } from "@/lib/compare";
import { resolveFolderContentMode } from "@/lib/folderScanCore";
import { useCompareMarkStore } from "@/stores/compareMarkStore";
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
import { isWorkerCrashedError, startFolderFilterJob, startFolderScanJob, useJobRunner } from "@/lib/jobs";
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
  Braces,
  MessageSquareOff,
  Lock,
  Download,
  SlidersHorizontal,
  Link2,
  Info,
  Columns3,
  BookOpen,
  CopyCheck,
  ScrollText,
  FilterX,
  Camera,
  ShieldCheck,
  FolderPlus,
  RotateCcw,
  Copy,
  Scissors,
  Pencil,
  Files,
  Trash2,
  Clock,
  ClipboardCopy,
  Ban,
  FolderSearch,
  CheckSquare,
  FileDiff,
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

/** Entry path relative to one side's root (aligned/flattened rows may differ per side). */
function sideRel(entry: FolderEntry, side: "left" | "right"): string {
  return (side === "left" ? entry.left_path : entry.right_path) ?? entry.relative_path;
}

/** Destination path on the opposite side: its aligned counterpart, else the source-relative path. */
function counterpartRel(entry: FolderEntry, dir: "left-to-right" | "right-to-left"): string {
  const src = dir === "left-to-right" ? "left" : "right";
  const dst = dir === "left-to-right" ? "right" : "left";
  return (dst === "left" ? entry.left_path : entry.right_path) ?? sideRel(entry, src);
}

/** Take up to `limit` items from a Set without allocating a full array for 100k-item selections. */
function takeUpToFromSet(set: ReadonlySet<string>, limit: number): string[] {
  const out: string[] = [];
  for (const v of set) {
    out.push(v);
    if (out.length >= limit) break;
  }
  return out;
}

function hydrateInitialSelection(
  sessionId: string,
  options: Record<string, unknown> | undefined
): FolderSelection {
  const runtime = useAppStore.getState().folderSelections[sessionId];
  if (runtime) return runtime;
  const rawSelected = Array.isArray(options?.selectedPaths)
    ? options.selectedPaths.filter((p): p is string => typeof p === "string")
    : [];
  const cursor = typeof options?.selectionCursor === "string" ? options.selectionCursor : null;
  const anchor = typeof options?.selectionAnchor === "string" ? options.selectionAnchor : null;
  return {
    anchor: anchor ?? rawSelected[0] ?? null,
    cursor: cursor ?? rawSelected[0] ?? null,
    selected: new Set(rawSelected),
    mode: "replace",
  };
}

export function FolderCompareView({ session, onUpdateSession, onOpen }: ViewProps) {
  const tr = useT();
  const { locale } = useLocale();
  const initialLeft = session.inputs.left?.path;
  const initialRight = session.inputs.right?.path;
  // See TextCompareView: dead keys from a previous session reset to "" with
  // a recovery banner instead of a dead error.
  const [leftPath, setLeftPath] = useState(() => aliveOrEmpty(initialLeft));
  const [rightPath, setRightPath] = useState(() => aliveOrEmpty(initialRight));
  const [unrestorable, setUnrestorable] = useState(() => deadDisplayNames([initialLeft, initialRight]));
  const sessionKey = useId();
  const job = useJobRunner();
  const [result, setResult] = useState<FolderCompareResult | null>(null);
  const resultRef = useRef<FolderCompareResult | null>(null);
  resultRef.current = result;

  useReportSource(session.id, () => {
    const res = resultRef.current;
    if (!res) return null;
    return {
      kind: "folder",
      input: {
        result: res,
        leftPath: leftPath || undefined,
        rightPath: rightPath || undefined,
        leftName: leftPath ? displayName(leftPath) : undefined,
        rightName: rightPath ? displayName(rightPath) : undefined,
        options: effectiveOptions,
        visibleColumns: visibleColumns.map((c) => c.def.id),
        displayMode: displayMode === "flatten" ? "flat" : "tree",
        sessionName: session.title,
      },
    };
  });
  const [busyOp, setBusyOp] = useState(false);
  const loading = job.running || busyOp;
  const recoveryRef = useRef<{
    retry?: () => void | Promise<void>;
    reload?: () => void | Promise<void>;
    repick?: () => void | Promise<void>;
    resetView?: () => void;
  }>({});
  const { error, statusMsg, setError, setStatusMsg, reportSyncOutcome, openErrorDetails } =
    useSessionFeedback({
      sessionId: session.id,
      category: "scan",
      operation: "folder.compare",
      onRetry: () => recoveryRef.current.retry?.(),
      onReload: () => recoveryRef.current.reload?.(),
      onRepick: () => recoveryRef.current.repick?.(),
      onResetView: () => recoveryRef.current.resetView?.(),
    });
  const [selection, setSelectionState] = useState<FolderSelection>(() =>
    hydrateInitialSelection(session.id, session.options)
  );
  const selectionRef = useRef<FolderSelection>(selection);
  selectionRef.current = selection;
  const [focusedPane, setFocusedPane] = useState<FolderFocusedPane>("left");
  const [selectionLiveMsg, setSelectionLiveMsg] = useState("");
  const [addressEditTrigger, setAddressEditTrigger] = useState<{ left: number; right: number }>({
    left: 0,
    right: 0,
  });
  const [showGoToFolder, setShowGoToFolder] = useState(false);
  const [pendingBatchConfirm, setPendingBatchConfirm] = useState<{
    summary: BatchConfirmSummary;
    ops: FolderOperation[];
    label: string;
  } | null>(null);
  const [compareQueue, setCompareQueue] = useState<CompareQueueItem[]>([]);
  const [confirmSync, setConfirmSync] = useState<{ plan: SyncPlan } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{
    summary: DeleteTargetSummary;
    ops: FolderOperation[];
    label: string;
  } | null>(null);
  const [pendingConflict, setPendingConflict] = useState<{
    ops: FolderOperation[];
    conflicts: OperationConflict[];
    label: string;
    extraRoots?: FsPath[];
    onAfter?: (res: BatchExecutionResult) => void;
  } | null>(null);
  const [propertiesEntry, setPropertiesEntry] = useState<FolderEntry | null>(null);
  const [inlineEdit, setInlineEdit] = useState<InlineTreeEdit | null>(null);
  const [showIgnored, setShowIgnored] = useState(false);
  const [clipboardBuffer, setClipboardBuffer] = useState<{
    mode: "copy" | "cut";
    side: "left" | "right";
    paths: string[];
  } | null>(null);

  // Bounded in-memory undo journal (max 20 batches, never stores file contents).
  const undoJournalRef = useRef<UndoJournal>(new UndoJournal());
  const [journalVersion, setJournalVersion] = useState(0);
  const [runningOpLabel, setRunningOpLabel] = useState<string | null>(null);
  const [opProgress, setOpProgress] = useState<BatchProgress | null>(null);
  const opAbortRef = useRef<AbortController | null>(null);
  const [lastOpResult, setLastOpResult] = useState<BatchExecutionResult | null>(null);
  const [lastOpLabel, setLastOpLabel] = useState<string | null>(null);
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
  const [filterDialogTab, setFilterDialogTab] = useState<FilterDialogTab | null>(null);
  const [alignmentModal, setAlignmentModal] = useState<{
    leftPath?: string;
    rightPath?: string;
  } | null>(null);
  const [allowSelectSuppressed, setAllowSelectSuppressed] = useState(false);
  const [showCriteriaModal, setShowCriteriaModal] = useState(false);
  const [showColumnsModal, setShowColumnsModal] = useState(false);
  const [showLegendModal, setShowLegendModal] = useState(false);
  const [showDuplicates, setShowDuplicates] = useState(false);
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

  // Latest session.options / session.inputs refs so rapid patches never clobber sibling keys.
  const sessionOptionsRef = useRef<Record<string, unknown> | undefined>(session.options);
  sessionOptionsRef.current = session.options;
  const sessionInputsRef = useRef(session.inputs);
  sessionInputsRef.current = session.inputs;
  const patchSessionOptions = useCallback(
    (patch: Record<string, unknown>) => {
      const merged = { ...(sessionOptionsRef.current ?? {}), ...patch };
      sessionOptionsRef.current = merged;
      onUpdateSession({ options: merged });
    },
    [onUpdateSession]
  );

  const updateSelection = useCallback(
    (next: FolderSelection) => {
      selectionRef.current = next;
      setSelectionState(next);
      useAppStore.getState().setFolderSelection(session.id, next);
      patchSessionOptions({
        selectedPaths: takeUpToFromSet(next.selected, 200),
        selectionCursor: next.cursor,
        selectionAnchor: next.anchor,
      });
      setSelectionLiveMsg(
        next.selected.size === 0
          ? tr("folder.selection.cleared")
          : tr("folder.selection.count", { count: next.selected.size })
      );
    },
    [session.id, patchSessionOptions, tr]
  );

  const setSingleSelectedPath = useCallback(
    (path: string | null) => {
      if (!path) {
        updateSelection(clearSelection(selectionRef.current));
      } else {
        updateSelection({
          anchor: path,
          cursor: path,
          selected: new Set([path]),
          mode: "replace",
        });
      }
    },
    [updateSelection]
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

  const [leftBaseRoot, setLeftBaseRoot] = useState<string>(() =>
    typeof session.options?.leftBaseRoot === "string"
      ? session.options.leftBaseRoot
      : getPaneRootPath(aliveOrEmpty(initialLeft))
  );
  const [rightBaseRoot, setRightBaseRoot] = useState<string>(() =>
    typeof session.options?.rightBaseRoot === "string"
      ? session.options.rightBaseRoot
      : getPaneRootPath(aliveOrEmpty(initialRight))
  );

  const [navHistory, setNavHistory] = useState<{ left: PaneNavHistory; right: PaneNavHistory }>(() => {
    const raw = session.options?.folderNavHistory as
      | { left?: unknown; right?: unknown }
      | undefined;
    const lHist = raw?.left ? sanitizePaneHistory(raw.left) : createPaneHistory(aliveOrEmpty(initialLeft));
    const rHist = raw?.right ? sanitizePaneHistory(raw.right) : createPaneHistory(aliveOrEmpty(initialRight));
    return {
      left: lHist.entries.length > 0 ? lHist : createPaneHistory(aliveOrEmpty(initialLeft)),
      right: rHist.entries.length > 0 ? rHist : createPaneHistory(aliveOrEmpty(initialRight)),
    };
  });
  const navHistoryRef = useRef(navHistory);
  navHistoryRef.current = navHistory;

  const [syncNavigation, setSyncNavigation] = useState<boolean>(() => {
    if (typeof session.options?.syncNavigation === "boolean") {
      return session.options.syncNavigation;
    }
    const sessionSettings =
      session.options &&
      typeof session.options.settings === "object" &&
      session.options.settings !== null
        ? (session.options.settings as Record<string, unknown>)
        : undefined;
    return useSettingsStore.getState().get<boolean>("folder.syncNavigation", "folder", sessionSettings);
  });

  const toggleSyncNavigation = useCallback(() => {
    setSyncNavigation((prev) => {
      const next = !prev;
      patchSessionOptions({ syncNavigation: next });
      return next;
    });
  }, [patchSessionOptions]);

  const updateLeftPath = useCallback(
    (p: string) => {
      const nextRoot = getPaneRootPath(p);
      const nextHist = {
        ...navHistoryRef.current,
        left: createPaneHistory(p),
      };
      navHistoryRef.current = nextHist;
      setNavHistory(nextHist);
      setLeftPath(p);
      setLeftBaseRoot(nextRoot);
      const mergedInputs = {
        ...sessionInputsRef.current,
        ...(p ? { left: makeSessionInput("left", p, undefined, "folder") } : { left: undefined }),
      };
      sessionInputsRef.current = mergedInputs;
      const mergedOptions = {
        ...(sessionOptionsRef.current ?? {}),
        leftBaseRoot: nextRoot,
        folderNavHistory: nextHist,
      };
      sessionOptionsRef.current = mergedOptions;
      onUpdateSession({ inputs: mergedInputs, options: mergedOptions });
    },
    [onUpdateSession]
  );

  const updateRightPath = useCallback(
    (p: string) => {
      const nextRoot = getPaneRootPath(p);
      const nextHist = {
        ...navHistoryRef.current,
        right: createPaneHistory(p),
      };
      navHistoryRef.current = nextHist;
      setNavHistory(nextHist);
      setRightPath(p);
      setRightBaseRoot(nextRoot);
      const mergedInputs = {
        ...sessionInputsRef.current,
        ...(p ? { right: makeSessionInput("right", p, undefined, "folder") } : { right: undefined }),
      };
      sessionInputsRef.current = mergedInputs;
      const mergedOptions = {
        ...(sessionOptionsRef.current ?? {}),
        rightBaseRoot: nextRoot,
        folderNavHistory: nextHist,
      };
      sessionOptionsRef.current = mergedOptions;
      onUpdateSession({ inputs: mergedInputs, options: mergedOptions });
    },
    [onUpdateSession]
  );

  const navigatePane = useCallback(
    async (
      side: "left" | "right",
      nextPath: FsPath,
      opts?: { recordHistory?: boolean; skipSync?: boolean }
    ): Promise<boolean> => {
      if (!nextPath) return false;
      const curPath = side === "left" ? leftPath : rightPath;
      const otherSide: "left" | "right" = side === "left" ? "right" : "left";
      const sideBase = side === "left" ? leftBaseRoot : rightBaseRoot;
      const otherBase = side === "left" ? rightBaseRoot : leftBaseRoot;

      let nextHist = navHistoryRef.current;
      if (opts?.recordHistory !== false && nextPath !== curPath) {
        nextHist = {
          ...nextHist,
          [side]: pushPaneHistory(nextHist[side], nextPath),
        };
      }

      let syncedPath: FsPath | null = null;
      let syncNotice: string | null = null;

      if (syncNavigation && !opts?.skipSync && sideBase && otherBase) {
        const candidate = computeSyncedCounterpartPath(nextPath, sideBase, otherBase);
        if (candidate) {
          try {
            const st = await statPath(candidate);
            if (st.kind === "dir") {
              syncedPath = candidate;
            } else {
              syncNotice = tr("folder.nav.syncMissing", {
                path: formatLogicalDisplayPath(nextPath),
                side: otherSide,
              });
            }
          } catch {
            syncNotice = tr("folder.nav.syncMissing", {
              path: formatLogicalDisplayPath(nextPath),
              side: otherSide,
            });
          }
        }
      }

      if (syncedPath && opts?.recordHistory !== false) {
        const otherCur = otherSide === "left" ? leftPath : rightPath;
        if (syncedPath !== otherCur) {
          nextHist = {
            ...nextHist,
            [otherSide]: pushPaneHistory(nextHist[otherSide], syncedPath),
          };
        }
      }

      navHistoryRef.current = nextHist;
      setNavHistory(nextHist);

      const nextInputs = { ...sessionInputsRef.current };
      nextInputs[side] = makeSessionInput(side, nextPath, undefined, "folder");
      if (side === "left") setLeftPath(nextPath);
      else setRightPath(nextPath);

      if (syncedPath) {
        nextInputs[otherSide] = makeSessionInput(otherSide, syncedPath, undefined, "folder");
        if (otherSide === "left") setLeftPath(syncedPath);
        else setRightPath(syncedPath);
      }

      sessionInputsRef.current = nextInputs;
      const mergedOptions = {
        ...(sessionOptionsRef.current ?? {}),
        folderNavHistory: nextHist,
      };
      sessionOptionsRef.current = mergedOptions;
      onUpdateSession({ inputs: nextInputs, options: mergedOptions });

      if (syncNotice) {
        setStatusMsg(syncNotice);
      }
      return true;
    },
    [leftPath, rightPath, leftBaseRoot, rightBaseRoot, syncNavigation, onUpdateSession, tr, setStatusMsg]
  );

  const handlePaneBack = useCallback(
    (side: "left" | "right") => {
      const res = goBackPane(navHistoryRef.current[side]);
      if (!res.path) return;
      const nextHist = { ...navHistoryRef.current, [side]: res.history };
      navHistoryRef.current = nextHist;
      setNavHistory(nextHist);
      void navigatePane(side, res.path, { recordHistory: false });
    },
    [navigatePane]
  );

  const handlePaneForward = useCallback(
    (side: "left" | "right") => {
      const res = goForwardPane(navHistoryRef.current[side]);
      if (!res.path) return;
      const nextHist = { ...navHistoryRef.current, [side]: res.history };
      navHistoryRef.current = nextHist;
      setNavHistory(nextHist);
      void navigatePane(side, res.path, { recordHistory: false });
    },
    [navigatePane]
  );

  const handlePaneUp = useCallback(
    (side: "left" | "right") => {
      const cur = side === "left" ? leftPath : rightPath;
      const minRoot = side === "left" ? leftBaseRoot : rightBaseRoot;
      const parent = getParentFolderPath(cur, minRoot);
      if (parent) {
        void navigatePane(side, parent);
      }
    },
    [leftPath, rightPath, leftBaseRoot, rightBaseRoot, navigatePane]
  );

  // Per-session persisted filter state, display mode, and alignment overrides (issue #21).
  const activeWorkspaceId = useAppStore((s) => s.activeWorkspaceId) ?? "__default__";
  const workspaceFilterPresetsMap = useAppStore((s) => s.workspaceFilterPresets);
  const saveWorkspaceFilterPreset = useAppStore((s) => s.saveWorkspaceFilterPreset);
  const deleteWorkspaceFilterPreset = useAppStore((s) => s.deleteWorkspaceFilterPreset);
  const workspacePresets = useMemo(
    () => sanitizeFilterPresets(workspaceFilterPresetsMap?.[activeWorkspaceId]),
    [workspaceFilterPresetsMap, activeWorkspaceId]
  );

  const [filterState, setFilterState] = useState<FilterState>(() => {
    if (session.options?.folderFilterState) {
      return sanitizeFilterState(session.options.folderFilterState);
    }
    const legacy = useAppStore.getState().folderDisplayFilter;
    return {
      ...createDefaultFilterState(),
      activeId: fromLegacyDisplayFilter(legacy),
    };
  });
  const [displayMode, setDisplayMode] = useState<FolderDisplayMode>(() =>
    sanitizeFolderDisplayMode(session.options?.folderDisplayMode)
  );
  const [alignmentOverrides, setAlignmentOverrides] = useState<AlignmentOverride[]>(() =>
    sanitizeAlignmentOverrides(session.options?.alignmentOverrides)
  );
  const enabledAlignmentOverrides = useMemo(
    () => alignmentOverrides.filter((o) => o.enabled),
    [alignmentOverrides]
  );

  const updateFilterState = useCallback(
    (next: FilterState) => {
      setFilterState(next);
      useAppStore.getState().setFolderDisplayFilter(toLegacyDisplayFilter(next.activeId));
      patchSessionOptions({ folderFilterState: next });
    },
    [patchSessionOptions]
  );

  const updateDisplayMode = useCallback(
    (mode: FolderDisplayMode) => {
      setDisplayMode(mode);
      patchSessionOptions({ folderDisplayMode: mode });
    },
    [patchSessionOptions]
  );

  const updateAlignmentOverrides = useCallback(
    (next: AlignmentOverride[]) => {
      const clean = sanitizeAlignmentOverrides(next);
      setAlignmentOverrides(clean);
      patchSessionOptions({ alignmentOverrides: clean });
      pushLog({
        level: "info",
        scope: "settings",
        message: `Updated alignment overrides (${clean.filter((o) => o.enabled).length} enabled)`,
      });
    },
    [patchSessionOptions, pushLog]
  );

  // Persistent folder UI state — survives navigating into a file and Back.
  const expanded = useAppStore((s) => s.folderExpanded);
  const setStoreExpanded = useAppStore((s) => s.setFolderExpanded);
  const setExpanded = useCallback(
    (next: Set<string>) => {
      setStoreExpanded(next);
      patchSessionOptions({ expandedPaths: takeUpToFromSet(next, 200) });
    },
    [setStoreExpanded, patchSessionOptions]
  );

  // Restore expanded folders from session.options on cold reload if runtime store is empty.
  const hydratedExpandedRef = useRef(false);
  useEffect(() => {
    if (hydratedExpandedRef.current) return;
    hydratedExpandedRef.current = true;
    const cur = useAppStore.getState().folderExpanded;
    if (cur.size === 0 && Array.isArray(session.options?.expandedPaths)) {
      const saved = session.options.expandedPaths.filter((p): p is string => typeof p === "string");
      if (saved.length > 0) setStoreExpanded(new Set(saved));
    }
  }, [session.options?.expandedPaths, setStoreExpanded]);
  const options = useAppStore((s) => s.folderOptions);
  const sessionCriteria = useMemo(
    () => sanitizeFolderCriteria(session.options?.criteria),
    [session.options?.criteria]
  );
  const effectiveOptions = useMemo<FolderCompareOptions>(() => {
    const base = sessionCriteria
      ? {
          ...options,
          criteria: sessionCriteria,
          compare_contents: sessionCriteria.content !== "none",
          content: sessionCriteria.content,
          respect_case: sessionCriteria.quick.caseSensitiveNames,
        }
      : options;
    return enabledAlignmentOverrides.length > 0
      ? { ...base, alignmentOverrides: enabledAlignmentOverrides }
      : base;
  }, [options, sessionCriteria, enabledAlignmentOverrides]);
  const effectiveCriteria = useMemo(
    () => resolveFolderCriteria(effectiveOptions),
    [effectiveOptions]
  );
  const displayFilter = toLegacyDisplayFilter(filterState.activeId);
  const setDisplayFilter = useCallback(
    (legacy: "all" | "diffs" | "left" | "right") => {
      updateFilterState({
        ...filterState,
        activeId: fromLegacyDisplayFilter(legacy),
        activePresetId: null,
        activePresetName: null,
      });
    },
    [filterState, updateFilterState]
  );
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
    async (force = false, preserveFeedback = false) => {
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

      if (!preserveFeedback) {
        setError(null);
        setStatusMsg(null);
      }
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
        if (selectionRef.current.selected.size > 0 || selectionRef.current.cursor) {
          const rMap = new Map<string, FolderEntry>();
          const stack = [...r.entries];
          while (stack.length > 0) {
            const e = stack.pop()!;
            rMap.set(e.relative_path, e);
            for (let i = 0; i < e.children.length; i++) stack.push(e.children[i]);
          }
          const prunedSel = pruneSelection(selectionRef.current, rMap);
          if (prunedSel.selection !== selectionRef.current) {
            updateSelection(prunedSel.selection);
            if (prunedSel.removedCount > 0) {
              setStatusMsg(tr("folder.selection.pruned", { count: prunedSel.removedCount }));
            }
          }
        }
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
    (x: number, y: number, entry: FolderEntry, side?: "left" | "right") => {
      if (!selectionRef.current.selected.has(entry.relative_path)) {
        setSingleSelectedPath(entry.relative_path);
      } else if (selectionRef.current.cursor !== entry.relative_path) {
        updateSelection({ ...selectionRef.current, cursor: entry.relative_path });
      }
      if (side) setFocusedPane(side);
      if (entry.is_directory) {
        setContextMenu({ x, y, entry });
        return;
      }
      const initialFormat = resolveFormat({ path: entry.name });
      setContextMenu({ x, y, entry, format: initialFormat });
      const hasLeft = entry.status !== "right_only" && entry.status !== "folder_right_only";
      const hasRight = entry.status !== "left_only" && entry.status !== "folder_left_only";
      const leftRel = entry.left_path ?? entry.relative_path;
      const rightRel = entry.right_path ?? entry.relative_path;
      const sampleTarget = hasLeft && leftPath
        ? joinFsPath(leftPath, leftRel)
        : hasRight && rightPath
          ? joinFsPath(rightPath, rightRel)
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
    [leftPath, rightPath, setSingleSelectedPath, updateSelection]
  );

  const handleOpenInDiff = useCallback(
    async (entry: FolderEntry, explicitView?: ViewKind) => {
      if (entry.is_directory) return;
      const hasLeft = entry.status !== "right_only" && entry.status !== "folder_right_only";
      const hasRight = entry.status !== "left_only" && entry.status !== "folder_left_only";
      const leftRel = entry.left_path ?? entry.relative_path;
      const rightRel = entry.right_path ?? entry.relative_path;
      const leftFilePath = hasLeft && leftPath ? joinFsPath(leftPath, leftRel) : undefined;
      const rightFilePath = hasRight && rightPath ? joinFsPath(rightPath, rightRel) : undefined;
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

  const clearExcluded = useCallback(() => {
    useAppStore.getState().setFolderExcluded(new Set());
    updateOptions((o) => ({ ...o, exclude_filter: "" }));
  }, [updateOptions]);

  const sessionIgnoredPaths = useMemo<ReadonlySet<string>>(() => {
    const raw = session.options?.ignoredPaths;
    if (!Array.isArray(raw)) return new Set<string>();
    return new Set(raw.filter((v): v is string => typeof v === "string" && v.length > 0));
  }, [session.options?.ignoredPaths]);

  const getFileOpsSetting = useCallback(
    <T,>(id: string): T => {
      const sessionSettings =
        session.options &&
        typeof session.options.settings === "object" &&
        session.options.settings !== null
          ? (session.options.settings as Record<string, unknown>)
          : undefined;
      return useSettingsStore.getState().get<T>(id, "folder", sessionSettings);
    },
    [session.options]
  );

  const activeRoots = useCallback(
    (extra?: FsPath[]): FsPath[] => {
      const roots: FsPath[] = [];
      if (leftPath) roots.push(leftPath);
      if (rightPath) roots.push(rightPath);
      if (extra) {
        for (const r of extra) {
          if (r && !roots.includes(r)) roots.push(r);
        }
      }
      return roots;
    },
    [leftPath, rightPath]
  );

  const patchTreeInPlace = useCallback(
    async (touchedPaths: readonly FsPath[]) => {
      const current = resultRef.current;
      if (!current || !leftPath || !rightPath || touchedPaths.length === 0) return;
      const caseSensitive = effectiveCriteria.quick.caseSensitiveNames;
      const relPaths = collectAffectedRelativePaths(touchedPaths, leftPath, rightPath, caseSensitive);
      if (relPaths.length === 0) return;

      let patched = current;
      for (const rel of relPaths) {
        try {
          patched = await refreshRelativePathInResult(patched, rel, {
            leftRoot: leftPath,
            rightRoot: rightPath,
            options: effectiveOptions,
          });
        } catch {
          // Best-effort incremental patch; user can Refresh if needed.
        }
      }
      setResult(patched);
      const cacheKey = resultCacheKey({
        formatId: "folder",
        rules: mergeRules(DEFAULT_RULES, effectiveOptions.rules),
        extra: [leftPath, rightPath, effectiveOptions],
      });
      useAppStore.getState().setFolderCache({ key: cacheKey, result: patched });
      const pMap = new Map<string, FolderEntry>();
      const stack = [...patched.entries];
      while (stack.length > 0) {
        const e = stack.pop()!;
        pMap.set(e.relative_path, e);
        for (let i = 0; i < e.children.length; i++) stack.push(e.children[i]);
      }
      const prunedSel = pruneSelection(selectionRef.current, pMap);
      if (prunedSel.selection !== selectionRef.current) {
        updateSelection(prunedSel.selection);
      }
    },
    [leftPath, rightPath, effectiveCriteria.quick.caseSensitiveNames, effectiveOptions, updateSelection]
  );

  const executePlannedBatch = useCallback(
    async (
      ops: FolderOperation[],
      meta: {
        label: string;
        extraRoots?: FsPath[];
        confirmPermanentDelete?: boolean;
        onAfter?: (res: BatchExecutionResult) => void;
      }
    ): Promise<BatchExecutionResult | null> => {
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return null;
      }

      const roots = activeRoots(meta.extraRoots);
      const caseSensitive = effectiveCriteria.quick.caseSensitiveNames;
      const preserveTimestamps = getFileOpsSetting<boolean>("fileOps.preserveTimestamps");
      const preservePermissions = getFileOpsSetting<boolean>("fileOps.preservePermissions");
      const ctrl = new AbortController();
      opAbortRef.current = ctrl;
      setRunningOpLabel(meta.label);
      setOpProgress({
        completedOps: 0,
        totalOps: ops.length,
        completedFiles: 0,
        totalFiles: ops.length,
        bytesTransferred: 0,
        totalBytes: 0,
        currentPath: "",
        elapsedMs: 0,
      });
      setBusyOp(true);
      setError(null);

      try {
        const batchRes = await executeOperations(ops, {
          roots,
          caseSensitive,
          locked: Boolean(session.readOnly),
          preserveTimestamps,
          preservePermissions,
          trashMode: "local",
          confirmPermanentDelete: meta.confirmPermanentDelete,
          batchLabel: meta.label,
          journal: undoJournalRef.current,
          signal: ctrl.signal,
          onProgress: (p) => setOpProgress(p),
        });

        setJournalVersion((v) => v + 1);
        setLastOpResult(batchRes);
        setLastOpLabel(meta.label);

        const touched: FsPath[] = [];
        for (const r of batchRes.results) {
          if (r.status === "done") {
            if ("from" in r.operation) touched.push(r.operation.from);
            if ("to" in r.operation) touched.push(r.operation.to);
            if ("path" in r.operation) touched.push(r.operation.path);
            if (r.actualDestination) touched.push(r.actualDestination);
          } else if (r.status === "failed" && r.error) {
            pushLog({
              level: "error",
              scope: "ops",
              message: `${r.error.code}: ${r.error.message}`,
              path: "to" in r.operation ? r.operation.to : r.operation.path,
            });
          }
        }

        await patchTreeInPlace(touched);

        const summaryParts: string[] = [];
        if (batchRes.summary.done > 0) summaryParts.push(`${batchRes.summary.done} completed`);
        if (batchRes.summary.skipped > 0) summaryParts.push(`${batchRes.summary.skipped} skipped`);
        if (batchRes.summary.failed > 0) summaryParts.push(`${batchRes.summary.failed} failed`);
        if (batchRes.summary.cancelled > 0) summaryParts.push(`${batchRes.summary.cancelled} cancelled`);

        pushLog({
          level: batchRes.summary.failed > 0 ? "warn" : "info",
          scope: "ops",
          message: `${meta.label}: ${summaryParts.join(", ") || "no changes"}`,
        });

        if (batchRes.summary.failed > 0) {
          const failed = batchRes.results.filter((r) => r.status === "failed");
          const failedPaths: FsPath[] = [];
          for (const r of failed) {
            if ("from" in r.operation) failedPaths.push(r.operation.from);
            else if ("path" in r.operation) failedPaths.push(r.operation.path);
          }
          if (leftPath && rightPath && failedPaths.length > 0) {
            const failedRels = collectAffectedRelativePaths(
              failedPaths,
              leftPath,
              rightPath,
              caseSensitive
            );
            if (failedRels.length > 0) {
              updateSelection({
                anchor: failedRels[0],
                cursor: failedRels[0],
                selected: new Set(failedRels),
                mode: "replace",
              });
            }
          }
          const firstErr = failed[0]?.error;
          if (firstErr) {
            const failedOps = failed.map((r) => r.operation);
            setError(firstErr, {
              operation: "folder.ops",
              category: "copy",
              items: failed.map(
                (r) =>
                  `${"to" in r.operation ? r.operation.to : r.operation.path}: ${r.error?.message ?? "failed"}`
              ),
              onRetry: () => {
                void executePlannedBatch(failedOps, meta);
              },
            });
          }
        } else if (batchRes.summary.done > 0) {
          setStatusMsg(`${meta.label} (${summaryParts.join(", ")})`);
        }

        meta.onAfter?.(batchRes);
        return batchRes;
      } catch (e) {
        const msg = formatFsError(e);
        setError(msg);
        pushLog({ level: "error", scope: "ops", message: msg });
        return null;
      } finally {
        if (opAbortRef.current === ctrl) opAbortRef.current = null;
        setRunningOpLabel(null);
        setOpProgress(null);
        setBusyOp(false);
      }
    },
    [
      session.readOnly,
      activeRoots,
      effectiveCriteria.quick.caseSensitiveNames,
      getFileOpsSetting,
      patchTreeInPlace,
      pushLog,
      setError,
    ]
  );

  const runOperationBatch = useCallback(
    async (
      ops: FolderOperation[],
      meta: {
        label: string;
        extraRoots?: FsPath[];
        confirmPermanentDelete?: boolean;
        onAfter?: (res: BatchExecutionResult) => void;
      }
    ) => {
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      setError(null);
      const roots = activeRoots(meta.extraRoots);
      const caseSensitive = effectiveCriteria.quick.caseSensitiveNames;
      const plan = await planOperations(ops, {
        roots,
        caseSensitive,
        locked: Boolean(session.readOnly),
        criteria: effectiveCriteria,
      });

      if (plan.errors.length > 0) {
        setError(plan.errors[0]);
        pushLog({ level: "error", scope: "ops", message: plan.errors.join("; ") });
        return;
      }

      const askConflicts = plan.conflicts.filter((c) => {
        const op = ops[c.opIndex];
        return (op.kind === "copy" || op.kind === "move") && op.overwrite === "ask";
      });

      if (askConflicts.length > 0) {
        setPendingConflict({
          ops,
          conflicts: askConflicts,
          label: meta.label,
          extraRoots: meta.extraRoots,
          onAfter: meta.onAfter,
        });
        return;
      }

      await executePlannedBatch(ops, meta);
    },
    [session.readOnly, activeRoots, effectiveCriteria, executePlannedBatch, pushLog]
  );

  const handleResolveBatchConflicts = useCallback(
    async (resolution: BatchConflictResolution) => {
      if (!pendingConflict) return;
      const pending = pendingConflict;
      setPendingConflict(null);
      const updatedOps = pending.ops.map((op, i) => {
        if (op.kind !== "copy" && op.kind !== "move") return op;
        const rowDecision = resolution.decisions.get(i);
        const policy: OverwritePolicy =
          rowDecision ?? resolution.policyForAll ?? op.overwrite;
        return { ...op, overwrite: policy };
      });
      await executePlannedBatch(updatedOps, {
        label: pending.label,
        extraRoots: pending.extraRoots,
        onAfter: pending.onAfter,
      });
    },
    [pendingConflict, executePlannedBatch]
  );

  const handleCopy = useCallback(
    async (entry: FolderEntry, dir: "left-to-right" | "right-to-left") => {
      if (!leftPath || !rightPath) return;
      const from = joinFsPath(
        dir === "left-to-right" ? leftPath : rightPath,
        sideRel(entry, dir === "left-to-right" ? "left" : "right")
      );
      const to = joinFsPath(dir === "left-to-right" ? rightPath : leftPath, counterpartRel(entry, dir));
      const confirmOverwrite = getFileOpsSetting<boolean>("fileOps.confirmOverwrite");
      await runOperationBatch(
        [{ kind: "copy", from, to, overwrite: confirmOverwrite ? "ask" : "replace" }],
        { label: `Copy "${entry.name}" ${dir === "left-to-right" ? "to Right" : "to Left"}` }
      );
    },
    [leftPath, rightPath, getFileOpsSetting, runOperationBatch]
  );

  const fullEntryByPathRef = useRef<Map<string, FolderEntry>>(new Map());
  const visibleKeysRef = useRef<string[]>([]);
  const pathToIndexRef = useRef<Map<string, number>>(new Map());

  const getSelectedEntries = useCallback((): FolderEntry[] => {
    return resolveSelectedEntries(
      selectionRef.current,
      fullEntryByPathRef.current,
      visibleKeysRef.current,
      pathToIndexRef.current
    );
  }, []);

  const handleCopyOrMoveToFolder = useCallback(
    async (entry: FolderEntry, mode: "copy" | "move", side: "left" | "right") => {
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      const srcBase = side === "left" ? leftPath : rightPath;
      if (!srcBase) return;
      const destDir = await pickFolder(
        mode === "copy" ? `Copy "${entry.name}" to folder…` : `Move "${entry.name}" to folder…`
      );
      if (!destDir) return;
      const from = joinFsPath(srcBase, sideRel(entry, side));
      const to = joinFsPath(destDir, entry.name);
      await runOperationBatch(
        [{ kind: mode, from, to, overwrite: "ask" }],
        {
          label: `${mode === "copy" ? "Copy" : "Move"} "${entry.name}" to ${displayName(destDir)}`,
          extraRoots: [destDir],
        }
      );
    },
    [session.readOnly, leftPath, rightPath, runOperationBatch]
  );

  const handleDeleteConfirmed = useCallback(
    async ({ toTrash }: { toTrash: boolean }) => {
      if (!pendingDelete) return;
      const pending = pendingDelete;
      setPendingDelete(null);
      const updatedOps = pending.ops.map((op) =>
        op.kind === "delete" ? { ...op, toTrash } : op
      );
      await executePlannedBatch(updatedOps, {
        label: toTrash ? pending.label.replace(/^Delete/, "Trash") : pending.label,
        confirmPermanentDelete: !toTrash,
      });
    },
    [pendingDelete, executePlannedBatch]
  );

  const resolveEntrySide = useCallback((entry: FolderEntry, preferred?: "left" | "right"): "left" | "right" => {
    const hasLeft = entry.status !== "right_only" && entry.status !== "folder_right_only";
    const hasRight = entry.status !== "left_only" && entry.status !== "folder_left_only";
    if (preferred === "left" && hasLeft) return "left";
    if (preferred === "right" && hasRight) return "right";
    return hasLeft ? "left" : "right";
  }, []);

  const handleStartRename = useCallback(
    (entry: FolderEntry, preferredSide?: "left" | "right") => {
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      if (!writable) return;
      const side = resolveEntrySide(entry, preferredSide);
      setInlineEdit({
        mode: "rename",
        targetPath: sideRel(entry, side),
        side,
        initialName: entry.name,
        error: null,
      });
    },
    [session.readOnly, writable, resolveEntrySide]
  );

  const handleStartNewFolder = useCallback(
    (parentEntry?: FolderEntry | null, preferredSide: "left" | "right" = "left") => {
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      if (!writable) return;
      let parentRel = "";
      let side = preferredSide;
      if (parentEntry) {
        side = resolveEntrySide(parentEntry, preferredSide);
        if (parentEntry.is_directory) {
          parentRel = parentEntry.relative_path;
        } else {
          const idx = parentEntry.relative_path.lastIndexOf("/");
          parentRel = idx > 0 ? parentEntry.relative_path.slice(0, idx) : "";
        }
      }
      setInlineEdit({
        mode: "mkdir",
        targetPath: parentRel,
        side,
        initialName: "",
        error: null,
      });
    },
    [session.readOnly, writable, resolveEntrySide]
  );

  const handleCommitInlineEdit = useCallback(
    async (rawName: string) => {
      if (!inlineEdit) return;
      const trimmed = rawName.trim();
      const validationErr = validateEntryName(trimmed);
      if (validationErr) {
        setInlineEdit((prev) => (prev ? { ...prev, error: validationErr } : null));
        return;
      }

      const root = inlineEdit.side === "left" ? leftPath : rightPath;
      if (!root) {
        setInlineEdit(null);
        return;
      }

      if (inlineEdit.mode === "mkdir") {
        const newRel = inlineEdit.targetPath ? `${inlineEdit.targetPath}/${trimmed}` : trimmed;
        const targetPath = joinFsPath(root, newRel);
        const plan = await planOperations([{ kind: "mkdir", path: targetPath }], {
          roots: activeRoots(),
          caseSensitive: effectiveCriteria.quick.caseSensitiveNames,
          locked: Boolean(session.readOnly),
        });
        if (plan.errors.length > 0) {
          setInlineEdit((prev) => (prev ? { ...prev, error: plan.errors[0] } : null));
          return;
        }
        setInlineEdit(null);
        await executePlannedBatch([{ kind: "mkdir", path: targetPath }], {
          label: `New folder "${trimmed}"`,
          onAfter: (res) => {
            if (res.summary.done > 0) {
              if (inlineEdit.targetPath) {
                const nextExp = new Set(useAppStore.getState().folderExpanded);
                for (const a of collectAncestorPaths(newRel)) nextExp.add(a);
                setExpanded(nextExp);
              }
              setSingleSelectedPath(newRel);
              requestAnimationFrame(() => {
                treeRef.current?.scrollToPath(newRel, "center");
              });
            }
          },
        });
        return;
      }

      // Inline rename
      if (trimmed === inlineEdit.initialName) {
        setInlineEdit(null);
        return;
      }
      const oldRel = inlineEdit.targetPath;
      const slashIdx = oldRel.lastIndexOf("/");
      const newRel = slashIdx > 0 ? `${oldRel.slice(0, slashIdx)}/${trimmed}` : trimmed;
      const fromPath = joinFsPath(root, oldRel);
      const toPath = joinFsPath(root, newRel);
      const caseOnly =
        oldRel !== newRel && oldRel.toLowerCase() === newRel.toLowerCase();
      const op: FolderOperation = { kind: "rename", from: fromPath, to: toPath, caseOnly };
      const plan = await planOperations([op], {
        roots: activeRoots(),
        caseSensitive: effectiveCriteria.quick.caseSensitiveNames,
        locked: Boolean(session.readOnly),
      });
      if (plan.errors.length > 0) {
        setInlineEdit((prev) => (prev ? { ...prev, error: plan.errors[0] } : null));
        return;
      }
      setInlineEdit(null);
      await executePlannedBatch([op], {
        label: `Rename "${inlineEdit.initialName}" to "${trimmed}"`,
        onAfter: (res) => {
          if (res.summary.done > 0) {
            setSingleSelectedPath(newRel);
            requestAnimationFrame(() => {
              treeRef.current?.scrollToPath(newRel, "nearest");
            });
          }
        },
      });
    },
    [
      inlineEdit,
      leftPath,
      rightPath,
      activeRoots,
      effectiveCriteria.quick.caseSensitiveNames,
      session.readOnly,
      executePlannedBatch,
      setExpanded,
      setSingleSelectedPath,
    ]
  );

  const handleTouchEntry = useCallback(
    async (entry: FolderEntry, side: "left" | "right", mtimeMs: number) => {
      const root = side === "left" ? leftPath : rightPath;
      if (!root) return;
      const targetPath = joinFsPath(root, sideRel(entry, side));
      await runOperationBatch([{ kind: "touch", path: targetPath, mtimeMs }], {
        label: `Touch "${entry.name}" (${side})`,
      });
    },
    [leftPath, rightPath, runOperationBatch]
  );

  const handleChmodEntry = useCallback(
    async (entry: FolderEntry, side: "left" | "right", mode: number) => {
      const root = side === "left" ? leftPath : rightPath;
      if (!root) return;
      const targetPath = joinFsPath(root, sideRel(entry, side));
      await runOperationBatch([{ kind: "chmod", path: targetPath, mode }], {
        label: `Chmod "${entry.name}" (${side})`,
      });
    },
    [leftPath, rightPath, runOperationBatch]
  );

  const handleCopyTextToClipboard = useCallback((text: string, label: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(text)
        .then(() => setStatusMsg(`Copied ${label}`))
        .catch(() => setError(`Unable to copy ${label} to clipboard.`));
    } else {
      setStatusMsg(`Copied ${label}: ${text}`);
    }
  }, []);

  const handleToggleIgnored = useCallback(
    (entry: FolderEntry) => {
      const next = new Set(sessionIgnoredPaths);
      const isNowIgnored = !next.has(entry.relative_path);
      if (isNowIgnored) next.add(entry.relative_path);
      else next.delete(entry.relative_path);
      patchSessionOptions({ ignoredPaths: [...next] });
      pushLog({
        level: "info",
        scope: "ops",
        message: isNowIgnored ? "Marked ignored (session)" : "Removed session ignored marker",
        path: entry.relative_path,
      });
    },
    [sessionIgnoredPaths, patchSessionOptions, pushLog]
  );

  const handleDuplicateSelection = useCallback(
    async (side: "left" | "right", explicitEntry?: FolderEntry) => {
      const root = side === "left" ? leftPath : rightPath;
      if (!root) return;
      const entries =
        explicitEntry && !selectionRef.current.selected.has(explicitEntry.relative_path)
          ? [explicitEntry]
          : collapseNestedEntries(getSelectedEntries());
      const ops: FolderOperation[] = [];
      for (const entry of entries) {
        const present =
          side === "left"
            ? entry.status !== "right_only" && entry.status !== "folder_right_only"
            : entry.status !== "left_only" && entry.status !== "folder_left_only";
        if (present) {
          ops.push({ kind: "duplicate", path: joinFsPath(root, sideRel(entry, side)) });
        }
      }
      if (ops.length === 0) return;
      await runOperationBatch(ops, {
        label: ops.length === 1 ? `Duplicate "${entries[0].name}"` : `Duplicate ${ops.length} item(s)`,
      });
    },
    [leftPath, rightPath, getSelectedEntries, runOperationBatch]
  );

  const handleTouchSelection = useCallback(
    async (side: "left" | "right", mtimeMs: number, explicitEntry?: FolderEntry) => {
      const root = side === "left" ? leftPath : rightPath;
      if (!root) return;
      const entries =
        explicitEntry && !selectionRef.current.selected.has(explicitEntry.relative_path)
          ? [explicitEntry]
          : getSelectedEntries();
      const ops: FolderOperation[] = [];
      for (const entry of entries) {
        const present =
          side === "left"
            ? entry.status !== "right_only" && entry.status !== "folder_right_only"
            : entry.status !== "left_only" && entry.status !== "folder_left_only";
        if (present) {
          ops.push({ kind: "touch", path: joinFsPath(root, sideRel(entry, side)), mtimeMs });
        }
      }
      if (ops.length === 0) return;
      await runOperationBatch(ops, {
        label: ops.length === 1 ? `Touch "${entries[0].name}" (${side})` : `Touch ${ops.length} item(s) (${side})`,
      });
    },
    [leftPath, rightPath, getSelectedEntries, runOperationBatch]
  );

  const handleExcludeSelection = useCallback(
    (entries: readonly FolderEntry[]) => {
      const collapsed = collapseNestedEntries(entries);
      if (collapsed.length === 0) return;
      const next = new Set(useAppStore.getState().folderExcluded);
      for (const e of collapsed) next.add(e.relative_path);
      useAppStore.getState().setFolderExcluded(next);
      updateOptions((o) => {
        const parts = o.exclude_filter
          .split(/[;|]/)
          .map((s) => s.trim())
          .filter(Boolean);
        for (const e of collapsed) {
          for (const p of [e.relative_path, `${e.relative_path}/**`]) {
            if (!parts.includes(p)) parts.push(p);
          }
        }
        return { ...o, exclude_filter: parts.join("; ") };
      });
      setContextMenu(null);
    },
    [updateOptions]
  );

  const handleToggleIgnoredSelection = useCallback(
    (entries: readonly FolderEntry[], markIgnored: boolean) => {
      const next = new Set(sessionIgnoredPaths);
      for (const e of entries) {
        if (markIgnored) next.add(e.relative_path);
        else next.delete(e.relative_path);
      }
      patchSessionOptions({ ignoredPaths: [...next] });
      pushLog({
        level: "info",
        scope: "ops",
        message: markIgnored
          ? `Marked ${entries.length} item(s) ignored (session)`
          : `Removed session ignored marker from ${entries.length} item(s)`,
      });
    },
    [sessionIgnoredPaths, patchSessionOptions, pushLog]
  );

  const handleUndo = useCallback(
    async (opts?: { batchId?: string; entryId?: string }) => {
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      setBusyOp(true);
      setError(null);
      try {
        const outcome = await undoJournalBatch(undoJournalRef.current, {
          batchId: opts?.batchId,
          entryId: opts?.entryId,
          locked: Boolean(session.readOnly),
          roots: activeRoots(),
          caseSensitive: effectiveCriteria.quick.caseSensitiveNames,
        });
        setJournalVersion((v) => v + 1);
        if (!outcome) {
          setStatusMsg("Nothing to undo");
          return;
        }
        const touched: FsPath[] = [];
        for (const item of outcome.undone) {
          const op = item.entry.operation;
          if ("from" in op) touched.push(op.from);
          if ("to" in op) touched.push(op.to);
          if ("path" in op) touched.push(op.path);
          if (item.result.actualDestination) touched.push(item.result.actualDestination);
        }
        await patchTreeInPlace(touched);
        if (outcome.completed) {
          setStatusMsg(`Undid ${outcome.undone.length} operation(s)`);
          pushLog({
            level: "info",
            scope: "ops",
            message: `Undo completed (${outcome.undone.length} operation(s) reversed)`,
          });
        } else {
          const errMsg = outcome.failed?.result.error
            ? formatFsError(outcome.failed.result.error)
            : "Undo stopped on error";
          setError(`${errMsg} (${outcome.remaining.length} remaining)`);
          pushLog({
            level: "error",
            scope: "ops",
            message: `Undo partially completed: ${outcome.undone.length} reversed, ${outcome.remaining.length} remaining — ${errMsg}`,
          });
        }
      } catch (e) {
        const msg = formatFsError(e);
        setError(msg);
        pushLog({ level: "error", scope: "ops", message: msg });
      } finally {
        setBusyOp(false);
      }
    },
    [session.readOnly, activeRoots, effectiveCriteria.quick.caseSensitiveNames, patchTreeInPlace, pushLog]
  );

  const handleBatchCopyOrMove = useCallback(
    async (
      action: "copy" | "move",
      dir: "left-to-right" | "right-to-left",
      explicitEntries?: FolderEntry[],
      targetDirRel?: string
    ) => {
      if (!leftPath || !rightPath) return;
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      const rawEntries = explicitEntries ?? getSelectedEntries();
      const collapsed = collapseNestedEntries(rawEntries);
      if (collapsed.length === 0) return;

      const srcSide: "left" | "right" = dir === "left-to-right" ? "left" : "right";
      const dstSide: "left" | "right" = dir === "left-to-right" ? "right" : "left";
      const srcBase = srcSide === "left" ? leftPath : rightPath;
      const dstBase = dstSide === "left" ? leftPath : rightPath;
      const confirmOverwrite = getFileOpsSetting<boolean>("fileOps.confirmOverwrite");
      const defaultPolicy: OverwritePolicy = confirmOverwrite ? "ask" : "replace";

      const ops: FolderOperation[] = [];
      const items: BatchConfirmSummary["items"][number][] = [];
      const skipped: BatchConfirmSummary["skipped"][number][] = [];
      let totalBytes = 0;

      for (const entry of collapsed) {
        const presentOnSrc =
          srcSide === "left"
            ? entry.status !== "right_only" && entry.status !== "folder_right_only"
            : entry.status !== "left_only" && entry.status !== "folder_left_only";
        if (!presentOnSrc) {
          skipped.push({
            relativePath: entry.relative_path,
            reason: `Not present on ${srcSide} side`,
          });
          continue;
        }
        const from = joinFsPath(srcBase, sideRel(entry, srcSide));
        const destRel =
          targetDirRel !== undefined
            ? targetDirRel
              ? `${targetDirRel}/${entry.name}`
              : entry.name
            : counterpartRel(entry, dir);
        const to = joinFsPath(dstBase, destRel);
        ops.push({ kind: action, from, to, overwrite: defaultPolicy });
        const bytes = entry.is_directory
          ? 0
          : ((srcSide === "left" ? entry.left_size : entry.right_size) ?? 0);
        totalBytes += bytes;
        items.push({
          relativePath: entry.relative_path,
          name: entry.name,
          isDir: entry.is_directory,
          bytes,
        });
      }

      if (ops.length === 0) {
        setStatusMsg(`No selected items exist on the ${srcSide} side.`);
        return;
      }

      const verb = action === "move" ? "Move" : "Copy";
      const label =
        ops.length === 1
          ? `${verb} "${items[0].name}" ${dir === "left-to-right" ? "to Right" : "to Left"}`
          : `${verb} ${ops.length} item(s) ${dir === "left-to-right" ? "to Right" : "to Left"}`;

      if (ops.length === 1 && skipped.length === 0) {
        await runOperationBatch(ops, { label });
        return;
      }

      setPendingBatchConfirm({
        summary: {
          action,
          directionLabel: `${verb} ${dir === "left-to-right" ? "Left → Right" : "Right → Left"}`,
          destinationLabel: formatLogicalDisplayPath(
            targetDirRel ? joinFsPath(dstBase, targetDirRel) : dstBase
          ),
          items,
          skipped,
          totalBytes,
          defaultPolicy,
        },
        ops,
        label,
      });
    },
    [leftPath, rightPath, session.readOnly, getSelectedEntries, getFileOpsSetting, runOperationBatch, setError]
  );

  const handleBatchConfirmSubmit = useCallback(
    async (policy: OverwritePolicy) => {
      if (!pendingBatchConfirm) return;
      const pending = pendingBatchConfirm;
      setPendingBatchConfirm(null);
      const updatedOps = pending.ops.map((op) =>
        op.kind === "copy" || op.kind === "move" ? { ...op, overwrite: policy } : op
      );
      await runOperationBatch(updatedOps, { label: pending.label });
    },
    [pendingBatchConfirm, runOperationBatch]
  );

  const handleRequestDeleteSelection = useCallback(
    async (side: "left" | "right", explicitEntry?: FolderEntry) => {
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      const root = side === "left" ? leftPath : rightPath;
      if (!root) return;

      const selectedEntries = getSelectedEntries();
      const targets =
        explicitEntry && !selectionRef.current.selected.has(explicitEntry.relative_path)
          ? [explicitEntry]
          : selectedEntries.length > 0
            ? collapseNestedEntries(selectedEntries)
            : explicitEntry
              ? [explicitEntry]
              : [];
      if (targets.length === 0) return;

      const deleteModeSetting = getFileOpsSetting<string>("fileOps.deleteMode");
      const defaultToTrash = deleteModeSetting !== "permanent";
      const ops: FolderOperation[] = [];
      const rels: string[] = [];
      const skipped: { relativePath: string; reason: string }[] = [];
      let fallbackBytes = 0;

      for (const entry of targets) {
        const present =
          side === "left"
            ? entry.status !== "right_only" && entry.status !== "folder_right_only"
            : entry.status !== "left_only" && entry.status !== "folder_left_only";
        if (!present) {
          skipped.push({
            relativePath: entry.relative_path,
            reason: `Not present on ${side} side`,
          });
          continue;
        }
        const rel = sideRel(entry, side);
        rels.push(rel);
        fallbackBytes += (side === "left" ? entry.left_size : entry.right_size) ?? 0;
        ops.push({
          kind: "delete",
          path: joinFsPath(root, rel),
          recursive: entry.is_directory,
          toTrash: defaultToTrash,
        });
      }

      if (ops.length === 0) {
        setStatusMsg(`No selected items exist on the ${side} side.`);
        return;
      }

      const plan = await planOperations(ops, {
        roots: activeRoots(),
        caseSensitive: effectiveCriteria.quick.caseSensitiveNames,
        locked: Boolean(session.readOnly),
      });
      if (plan.errors.length > 0) {
        setError(plan.errors[0]);
        return;
      }
      let canTrash = false;
      try {
        const firstPath = "path" in ops[0] ? ops[0].path : root;
        const { provider } = fsRegistry.resolve(firstPath);
        canTrash =
          Boolean(provider.move && provider.capabilities.has("move")) ||
          Boolean(provider.trash && provider.capabilities.has("trash"));
      } catch {
        canTrash = false;
      }
      const totals = plan.deleteTotals ?? {
        files: targets.filter((t) => !t.is_directory).length,
        dirs: targets.filter((t) => t.is_directory).length,
        bytes: fallbackBytes,
      };
      setPendingDelete({
        summary: {
          side,
          paths: rels,
          files: totals.files,
          dirs: totals.dirs,
          bytes: totals.bytes,
          canTrash,
          defaultToTrash,
          ...(skipped.length > 0 ? { skipped } : {}),
        },
        ops,
        label:
          ops.length === 1
            ? `Delete "${targets[0].name}" (${side})`
            : `Delete ${ops.length} item(s) (${side})`,
      });
    },
    [
      session.readOnly,
      leftPath,
      rightPath,
      getSelectedEntries,
      getFileOpsSetting,
      activeRoots,
      effectiveCriteria.quick.caseSensitiveNames,
      setError,
    ]
  );

  const handleDropEntries = useCallback(
    (payload: FolderDropPayload) => {
      if (!leftPath || !rightPath) return;
      if (payload.fromSide === payload.toSide) return;
      if (payload.createLink) {
        setStatusMsg("Creating shortcuts/links is not supported by this filesystem provider.");
        return;
      }
      const entries: FolderEntry[] = [];
      for (const p of payload.relPaths) {
        const e = fullEntryByPathRef.current.get(p);
        if (e) entries.push(e);
      }
      if (entries.length === 0) return;
      const dir = payload.fromSide === "left" ? "left-to-right" : "right-to-left";
      void handleBatchCopyOrMove(
        payload.move ? "move" : "copy",
        dir,
        entries,
        payload.targetDir
      );
    },
    [leftPath, rightPath, handleBatchCopyOrMove]
  );

  const handleCopyOrCutBuffer = useCallback(
    (mode: "copy" | "cut", side: "left" | "right") => {
      const entries = collapseNestedEntries(getSelectedEntries()).filter((e) =>
        side === "left"
          ? e.status !== "right_only" && e.status !== "folder_right_only"
          : e.status !== "left_only" && e.status !== "folder_left_only"
      );
      if (entries.length === 0) return;
      setClipboardBuffer({
        mode,
        side,
        paths: entries.map((e) => e.relative_path),
      });
      setStatusMsg(
        `${mode === "cut" ? "Cut" : "Copied"} ${entries.length} item(s) from ${side} to paste buffer`
      );
    },
    [getSelectedEntries]
  );

  const handlePasteBuffer = useCallback(
    (targetSide: "left" | "right") => {
      if (!clipboardBuffer || !writable || session.readOnly) return;
      const entries: FolderEntry[] = [];
      for (const p of clipboardBuffer.paths) {
        const e = fullEntryByPathRef.current.get(p);
        if (e) entries.push(e);
      }
      if (entries.length === 0) return;

      const cursorEntry = selectionRef.current.cursor
        ? fullEntryByPathRef.current.get(selectionRef.current.cursor)
        : undefined;
      const targetDir =
        clipboardBuffer.side !== targetSide && cursorEntry?.is_directory
          ? cursorEntry.relative_path
          : undefined;
      const dir = clipboardBuffer.side === "left" ? "left-to-right" : "right-to-left";
      void handleBatchCopyOrMove(
        clipboardBuffer.mode === "cut" ? "move" : "copy",
        dir,
        entries,
        targetDir
      );
      if (clipboardBuffer.mode === "cut") {
        setClipboardBuffer(null);
      }
    },
    [clipboardBuffer, writable, session.readOnly, handleBatchCopyOrMove]
  );

  const handleCompareSelected = useCallback(
    (explicitEntries?: FolderEntry[]) => {
      const entries = explicitEntries ?? getSelectedEntries();
      if (entries.length === 0) return;
      if (entries.length === 1) {
        const entry = entries[0];
        const hasLeft = entry.status !== "right_only" && entry.status !== "folder_right_only";
        const hasRight = entry.status !== "left_only" && entry.status !== "folder_left_only";
        if (!hasLeft || !hasRight) {
          setStatusMsg(
            tr(hasLeft ? "folder.compare.disabledLeftOnly" : "folder.compare.disabledRightOnly")
          );
          return;
        }
        if (entry.is_directory) {
          handleCompareSubfolder(entry);
        } else {
          void handleOpenInDiff(entry);
        }
        return;
      }

      const comparableFiles = entries.filter((e) => {
        if (e.is_directory) return false;
        const hasLeft = e.status !== "right_only" && e.status !== "folder_right_only";
        const hasRight = e.status !== "left_only" && e.status !== "folder_left_only";
        return hasLeft && hasRight;
      });
      if (comparableFiles.length === 0) {
        setStatusMsg("No selected file pairs exist on both sides to compare.");
        return;
      }
      setCompareQueue(comparableFiles.map((entry) => ({ entry, opened: false })));
    },
    [getSelectedEntries, handleCompareSubfolder, handleOpenInDiff, tr]
  );

  const handleOpenQueuedItem = useCallback(
    (entry: FolderEntry) => {
      setCompareQueue((prev) =>
        prev.map((item) =>
          item.entry.relative_path === entry.relative_path ? { ...item, opened: true } : item
        )
      );
      void handleOpenInDiff(entry);
    },
    [handleOpenInDiff]
  );

  const handleOpenNextQueued = useCallback(() => {
    const next = compareQueue.find((item) => !item.opened);
    if (next) handleOpenQueuedItem(next.entry);
  }, [compareQueue, handleOpenQueuedItem]);

  const handleOpenAllQueuedInTabs = useCallback(async () => {
    if (!leftPath || !rightPath) return;
    const { openTab } = useAppStore.getState();
    for (const item of compareQueue) {
      const entry = item.entry;
      const leftRel = entry.left_path ?? entry.relative_path;
      const rightRel = entry.right_path ?? entry.relative_path;
      const leftFilePath = joinFsPath(leftPath, leftRel);
      const rightFilePath = joinFsPath(rightPath, rightRel);
      let sample: Uint8Array = new Uint8Array(0);
      try {
        if (!isSnapshotPath(leftFilePath)) sample = await readEntrySample(leftFilePath);
      } catch {
        sample = new Uint8Array(0);
      }
      const format = resolveFormat({ path: entry.name, sample });
      openTab(
        createSession(
          {
            left: makeSessionInput("left", leftFilePath, entry.name, "file"),
            right: makeSessionInput("right", rightFilePath, entry.name, "file"),
          },
          { formatId: format.id, sample }
        )
      );
    }
    setCompareQueue((prev) => prev.map((item) => ({ ...item, opened: true })));
  }, [compareQueue, leftPath, rightPath]);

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
    const selectedArr = takeUpToFromSet(selectionRef.current.selected, 500);
    await runExtractFromArchive(
      archiveSide,
      dest,
      selectedArr.length > 0 ? selectedArr : undefined,
      "fail"
    );
  }, [leftPath, rightPath, session.readOnly, runExtractFromArchive]);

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
      const srcPath = joinFsPath(srcBase, sideRel(entry, hasLeft && leftPath ? "left" : "right"));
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

  const openSyncWorkspace = useCallback(
    (preset: SyncPreset = "update-right") => {
      const inputs: Partial<Record<InputSlot, SessionInput>> = {};
      if (leftPath) {
        inputs.left = makeSessionInput("left", leftPath, displayName(leftPath), "folder");
      }
      if (rightPath) {
        inputs.right = makeSessionInput("right", rightPath, displayName(rightPath), "folder");
      }
      onOpen(
        createSession(inputs, {
          view: "sync",
          options: {
            ...(sessionCriteria ? { criteria: sessionCriteria } : {}),
            syncPreset: preset,
          },
          readOnly: session.readOnly,
        })
      );
    },
    [leftPath, onOpen, rightPath, session.readOnly, sessionCriteria]
  );

  const requestSync = useCallback(
    (direction: "mirror") => {
      if (!result) return;
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      const preset: SyncPreset = direction === "mirror" ? "mirror-right" : "update-right";
      setConfirmSync({
        plan: buildSyncPlan(result, preset, new Map(), { syncEmptyDirs: false }),
      });
    },
    [result, session.readOnly, setError]
  );

  const handleSync = useCallback(
    async (
      plan: SyncPlan,
      opts: { toTrash: boolean; confirmPermanentDelete: boolean }
    ) => {
      setConfirmSync(null);
      if (!result) return;
      setBusyOp(true);
      setError(null);
      try {
        const outcome = await executeSyncPlan(plan, leftPath, rightPath, {
          locked: Boolean(session.readOnly),
          caseSensitive: effectiveCriteria.quick.caseSensitiveNames,
          criteria: effectiveCriteria,
          currentResult: result,
          confirmPreviewed: true,
          verifyDiskFreshness: false,
          toTrash: opts.toTrash,
          confirmPermanentDelete: opts.confirmPermanentDelete,
          fallbackPermanentDeleteWhenTrashUnsupported: true,
          verify: false,
          journal: undoJournalRef.current,
        });
        setJournalVersion((v) => v + 1);
        const parts = [`copied ${outcome.executed.copied}`, `deleted ${outcome.executed.deleted}`];
        if (outcome.unresolvedConflicts.length > 0) {
          parts.push(`skipped ${outcome.unresolvedConflicts.length}`);
        }
        if (outcome.failedItems.length > 0) {
          parts.push(`failed ${outcome.failedItems.length}`);
        }
        const errorStrings = outcome.failedItems.map(
          (f) => `${f.item.path}: ${f.error?.message ?? "Sync failed"}`
        );
        reportSyncOutcome({
          summary: `Sync complete: ${parts.join(", ")}`,
          errors: errorStrings,
          onRetry: () => handleSync(plan, opts),
        });
        pushLog({
          level: outcome.failedItems.length > 0 ? "warn" : "info",
          scope: "sync",
          message: `Sync (${plan.preset}) complete: ${parts.join(", ")}`,
        });
        if (errorStrings.length > 0) {
          pushLog(
            errorStrings.map((errText) => {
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
        await runCompare(true, true);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setError(e, {
          operation: "folder.sync",
          category: "sync",
          onRetry: () => handleSync(plan, opts),
        });
        pushLog({
          level: "error",
          scope: "sync",
          message: isFsError(e) ? `${e.code}: ${e.message}` : msg,
        });
      } finally {
        setBusyOp(false);
      }
    },
    [
      effectiveCriteria,
      leftPath,
      pushLog,
      reportSyncOutcome,
      result,
      rightPath,
      runCompare,
      session.readOnly,
      setError,
    ]
  );

  const handleRepickMissing = useCallback(async () => {
    if (!leftPath) {
      const picked = await pickFolder("Select Left Folder");
      if (picked) updateLeftPath(picked);
    }
    if (!rightPath) {
      const picked = await pickFolder("Select Right Folder");
      if (picked) updateRightPath(picked);
    }
    setUnrestorable([]);
  }, [leftPath, rightPath, updateLeftPath, updateRightPath]);

  recoveryRef.current = {
    retry: () => runCompare(true),
    reload: () => handleRefresh(),
    repick: handleRepickMissing,
    resetView: () => {
      setExpanded(new Set());
      updateSelection(createEmptySelection());
      setDisplayFilter("all");
      setStatusFilter(null);
    },
  };

  // Display mode projection (files-and-folders | files-only | flatten)
  const displayProjection = useMemo(() => {
    if (!result) return { entries: [] as FolderEntry[], collisionGroupCount: 0 };
    if (displayMode === "files-only") {
      return { entries: buildFilesOnlyEntries(result.entries), collisionGroupCount: 0 };
    }
    if (displayMode === "flatten") {
      const flat = buildFlattenedEntries(result.entries, {
        caseSensitive: effectiveCriteria.quick.caseSensitiveNames,
        criteria: effectiveCriteria,
      });
      return { entries: flat.entries, collisionGroupCount: flat.collisionGroupCount };
    }
    return { entries: result.entries, collisionGroupCount: 0 };
  }, [result, displayMode, effectiveCriteria]);

  // Detect which optional columns (CRC-32, version, attrs, mode, owner, group) actually have data.
  const supportedColumnReqs = useMemo(
    () => (result ? detectSupportedColumnRequirements(result.entries) : new Set<never>()),
    [result]
  );
  const visibleColumns = useMemo(() => {
    const baseStates =
      displayMode === "files-only" || displayMode === "flatten"
        ? columnStates.map((c) => (c.id === "path" ? { ...c, visible: true } : c))
        : columnStates;
    return resolveVisibleColumns(baseStates, supportedColumnReqs);
  }, [columnStates, supportedColumnReqs, displayMode]);

  const totalEntryCount = useMemo(() => {
    if (!result) return 0;
    const s = result.stats;
    return (
      s.equal +
      s.different +
      s.left_only +
      s.right_only +
      s.folders_compared +
      (s.errors ?? 0) +
      (s.unknown ?? 0) +
      (s.links ?? 0)
    );
  }, [result]);

  const selectedPathSet = useMemo(
    () => (selection.selected.size > 0 ? selection.selected : undefined),
    [selection.selected]
  );

  const fullEntryByPath = useMemo(() => {
    const map = new Map<string, FolderEntry>();
    const dirs: { relativePath: string; name: string }[] = [];
    const entries = displayProjection.entries;
    const stack: FolderEntry[] = [];
    for (let i = entries.length - 1; i >= 0; i--) stack.push(entries[i]);
    while (stack.length > 0) {
      const e = stack.pop()!;
      map.set(e.relative_path, e);
      if (e.is_directory) {
        dirs.push({ relativePath: e.relative_path, name: e.name });
        for (let i = e.children.length - 1; i >= 0; i--) {
          stack.push(e.children[i]);
        }
      }
    }
    fullEntryByPathRef.current = map;
    return { map, dirs };
  }, [displayProjection.entries]);

  const recentFolders = useMemo(() => {
    const set = new Set<string>();
    for (const p of navHistory.left.entries) set.add(p);
    for (const p of navHistory.right.entries) set.add(p);
    return [...set];
  }, [navHistory]);

  const shouldUseWorkerFilter =
    totalEntryCount >= LARGE_FILTER_TREE_THRESHOLD || hasPotentiallyBacktrackingFilter(filterState);

  const syncFilterEvaluation = useMemo<FilterEvaluationResult | null>(() => {
    if (!result || shouldUseWorkerFilter) return null;
    return evaluateFolderFilters(displayProjection.entries, filterState, {
      selectedPaths: selectedPathSet,
      excludedPaths,
      statusFilter,
    });
  }, [
    result,
    shouldUseWorkerFilter,
    displayProjection.entries,
    filterState,
    selectedPathSet,
    excludedPaths,
    statusFilter,
  ]);

  const [workerFilterEvaluation, setWorkerFilterEvaluation] =
    useState<FilterEvaluationResult | null>(null);
  const [filterWorkerError, setFilterWorkerError] = useState<string | null>(null);

  useEffect(() => {
    if (!result || !shouldUseWorkerFilter) {
      setWorkerFilterEvaluation(null);
      setFilterWorkerError(null);
      return;
    }
    let active = true;
    const handle = startFolderFilterJob({
      entries: displayProjection.entries,
      filterState,
      selectedPaths: selectedPathSet,
      excludedPaths,
      statusFilter,
      sessionKey: `folder-filter:${sessionKey}`,
    });
    void handle.promise.then(
      (res) => {
        if (active) {
          setWorkerFilterEvaluation(res);
          setFilterWorkerError(null);
        }
      },
      (err) => {
        if (!active) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (!/cancelled/i.test(msg)) {
          setFilterWorkerError(msg);
        }
      }
    );
    return () => {
      active = false;
      handle.cancel();
    };
  }, [
    result,
    shouldUseWorkerFilter,
    displayProjection.entries,
    filterState,
    selectedPathSet,
    excludedPaths,
    statusFilter,
    sessionKey,
  ]);

  const filterEvaluation = shouldUseWorkerFilter
    ? (filterWorkerError
        ? {
            ...(workerFilterEvaluation ??
              evaluateFolderFilters([], createDefaultFilterState())),
            expressionError: filterWorkerError,
          }
        : workerFilterEvaluation)
    : syncFilterEvaluation;

  // Build lazy tree index + O(children) incremental expansion delta.
  const treeIndex = useMemo(
    () =>
      result
        ? buildFolderTreeIndex(
            displayProjection.entries,
            {
              displayFilter,
              statusFilter,
              excludedPaths,
              ignoredPaths: sessionIgnoredPaths,
              showIgnored,
              evaluation: filterEvaluation ?? undefined,
              showSuppressed: filterState.showSuppressed,
            },
            sortState
          )
        : null,
    [
      result,
      displayProjection.entries,
      displayFilter,
      statusFilter,
      excludedPaths,
      sessionIgnoredPaths,
      showIgnored,
      filterEvaluation,
      filterState.showSuppressed,
      sortState,
    ]
  );

  const handleClearAllFilters = useCallback(() => {
    updateFilterState(createDefaultFilterState());
    setStatusFilter(null);
    if (useAppStore.getState().folderExcluded.size > 0) {
      clearExcluded();
    }
  }, [updateFilterState, clearExcluded]);

  // Why the tree is empty: nothing to compare, nothing different, or filters hiding rows (#34).
  const treeEmptyState = useMemo(() => {
    if (!result) return undefined;
    const st = result.stats;
    if (totalEntryCount === 0) {
      return (
        <EmptyState
          kind="empty-folder"
          title={tr("empty.emptyFolder.title")}
          description={tr("empty.emptyFolder.description")}
          primaryAction={{ label: tr("empty.emptyFolder.refresh"), onClick: () => runCompare(true) }}
        />
      );
    }
    const differing =
      st.different + st.left_only + st.right_only + (st.errors ?? 0) + (st.unknown ?? 0);
    if (differing === 0) {
      return (
        <EmptyState
          kind="all-equal"
          title={tr("empty.allEqual.title")}
          description={tr("empty.allEqual.description", {
            count: totalEntryCount,
            method: tr(
              effectiveCriteria.content === "none" ? "empty.method.quick" : "empty.method.content"
            ),
          })}
          secondaryAction={{ label: tr("empty.noResults.clear"), onClick: handleClearAllFilters }}
          helpTopicId="why-equal"
        />
      );
    }
    return (
      <EmptyState
        kind="no-results"
        title={tr("empty.noResults.title")}
        description={tr("empty.noResults.description")}
        primaryAction={{ label: tr("empty.noResults.clear"), onClick: handleClearAllFilters }}
        helpTopicId="why-equal"
      />
    );
  }, [result, totalEntryCount, effectiveCriteria.content, tr, runCompare, handleClearAllFilters]);

  const handlePairByPathSuffix = useCallback(() => {
    if (displayMode !== "flatten") return;
    const suggested = pairByPathSuffix(displayProjection.entries, {
      caseSensitive: effectiveCriteria.quick.caseSensitiveNames,
    });
    if (suggested.length === 0) {
      setStatusMsg("No unambiguous path-suffix pairs found; align remaining files manually.");
      return;
    }
    const existingKeys = new Set(
      alignmentOverrides.map((o) => `${o.leftPath ?? ""}\0${o.rightPath ?? ""}`)
    );
    const added = suggested.filter(
      (s) => !existingKeys.has(`${s.leftPath ?? ""}\0${s.rightPath ?? ""}`)
    );
    if (added.length > 0) {
      updateAlignmentOverrides([...alignmentOverrides, ...added]);
      setStatusMsg(`Added ${added.length} path-suffix alignment pair(s).`);
    }
  }, [
    displayMode,
    displayProjection.entries,
    effectiveCriteria.quick.caseSensitiveNames,
    alignmentOverrides,
    updateAlignmentOverrides,
  ]);

  const readDuplicateCandidate = useCallback(
    (file: DuplicateFile, signal: AbortSignal) => {
      const root = file.side === "left" ? leftPath : rightPath;
      return readPathBytes(joinFsPath(root, file.path), { signal });
    },
    [leftPath, rightPath]
  );

  const handlePairDuplicateAsRename = useCallback(
    (leftRel: string, rightRel: string) => {
      updateAlignmentOverrides([
        ...alignmentOverrides,
        {
          id: createAlignmentOverrideId(),
          leftMask: "",
          rightMask: "",
          leftPath: leftRel,
          rightPath: rightRel,
          enabled: true,
        },
      ]);
      setStatusMsg(`Paired ${leftRel} ↔ ${rightRel}.`);
    },
    [alignmentOverrides, updateAlignmentOverrides]
  );

  const handleUnalignEntry = useCallback(
    (entry: FolderEntry) => {
      if (!entry.alignment) return;
      const targetId = entry.alignment.overrideId;
      updateAlignmentOverrides(alignmentOverrides.filter((o) => o.id !== targetId));
      setContextMenu(null);
    },
    [alignmentOverrides, updateAlignmentOverrides]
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

  const { visibleKeys, pathToIndex } = useMemo(() => {
    const keys = new Array<string>(flatRows.length);
    const idxMap = new Map<string, number>();
    for (let i = 0; i < flatRows.length; i++) {
      const k = flatRows[i].key;
      keys[i] = k;
      idxMap.set(k, i);
    }
    visibleKeysRef.current = keys;
    pathToIndexRef.current = idxMap;
    return { visibleKeys: keys, pathToIndex: idxMap };
  }, [flatRows]);

  const selectionStats = useMemo(
    () => computeSelectionStats(selection.selected, fullEntryByPath.map),
    [selection.selected, fullEntryByPath.map]
  );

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
      setSingleSelectedPath(relPath);
      requestAnimationFrame(() => {
        treeRef.current?.scrollToPath(relPath, "center");
      });
    },
    [setExpanded, setSingleSelectedPath]
  );

  const findSelectedEntry = useCallback((): FolderEntry | null => {
    if (!result) return null;
    const primaryPath = selection.cursor ?? takeUpToFromSet(selection.selected, 1)[0] ?? null;
    if (!primaryPath) return null;
    return fullEntryByPath.map.get(primaryPath) ?? treeIndex?.entryByPath.get(primaryPath) ?? null;
  }, [result, selection.cursor, selection.selected, fullEntryByPath.map, treeIndex]);

  /** Path of an entry on the focused pane's side, falling back to the side that has it. */
  const entryPathForCompare = useCallback(
    (entry: FolderEntry): string | null => {
      const hasSide = (side: "left" | "right") =>
        side === "left"
          ? entry.status !== "right_only" && entry.status !== "folder_right_only"
          : entry.status !== "left_only" && entry.status !== "folder_left_only";
      const preferred = focusedPane === "right" ? "right" : "left";
      const other = preferred === "left" ? "right" : "left";
      const side = hasSide(preferred) ? preferred : hasSide(other) ? other : null;
      const root = side === "left" ? leftPath : side === "right" ? rightPath : "";
      return side && root ? joinFsPath(root, sideRel(entry, side)) : null;
    },
    [focusedPane, leftPath, rightPath]
  );

  const handleMarkForCompare = useCallback(
    (entry: FolderEntry | null) => {
      if (!entry) return;
      const path = entryPathForCompare(entry);
      if (!path) return;
      useCompareMarkStore.getState().setMark({ path, name: entry.name, isDirectory: entry.is_directory });
      setStatusMsg(tr("folder.compare.marked", { name: entry.name }));
    },
    [entryPathForCompare, setStatusMsg, tr]
  );

  const handleCompareWithMarked = useCallback(
    async (entry: FolderEntry | null) => {
      if (!entry) return;
      const mark = useCompareMarkStore.getState().mark;
      if (!mark) {
        setStatusMsg(tr("folder.compare.noMark"));
        return;
      }
      const path = entryPathForCompare(entry);
      if (!path) return;
      if (mark.isDirectory !== entry.is_directory) {
        setStatusMsg(tr("folder.compare.markMismatch"));
        return;
      }
      const title = `${mark.name} ↔ ${entry.name}`;
      if (entry.is_directory) {
        onOpen(
          createSession(
            {
              left: makeSessionInput("left", mark.path, mark.name, "folder"),
              right: makeSessionInput("right", path, entry.name, "folder"),
            },
            { view: "folder", title }
          )
        );
        return;
      }
      let sample: Uint8Array = new Uint8Array(0);
      try {
        if (!isSnapshotPath(mark.path)) sample = await readEntrySample(mark.path);
      } catch {
        sample = new Uint8Array(0);
      }
      const format = resolveFormat({ path: entry.name, sample });
      onOpen(
        createSession(
          {
            left: makeSessionInput("left", mark.path, mark.name, "file"),
            right: makeSessionInput("right", path, entry.name, "file"),
          },
          { formatId: format.id, sample, title }
        )
      );
    },
    [entryPathForCompare, onOpen, setStatusMsg, tr]
  );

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
  const selectedEntry = findSelectedEntry();
  const canCopyLeftToRight = useMemo(() => {
    for (const p of selection.selected) {
      const e = fullEntryByPath.map.get(p);
      if (e && e.status !== "right_only" && e.status !== "folder_right_only") return true;
    }
    return false;
  }, [selection.selected, fullEntryByPath.map]);
  const canCopyRightToLeft = useMemo(() => {
    for (const p of selection.selected) {
      const e = fullEntryByPath.map.get(p);
      if (e && e.status !== "left_only" && e.status !== "folder_left_only") return true;
    }
    return false;
  }, [selection.selected, fullEntryByPath.map]);
  // Why write actions are unavailable, shown on disabled toolbar buttons (#34).
  const writeBlockedReason = session.readOnly
    ? tr("disabled.readOnly")
    : !writable
      ? tr("disabled.notWritable")
      : loading
        ? tr("disabled.busy")
        : undefined;
  const copyBlockedReason =
    writeBlockedReason ?? (selection.selected.size === 0 ? tr("disabled.selectItems") : tr("disabled.nothingToCopy"));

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

  const [activeBottomTab, setActiveBottomTab] = useState<"log" | "history">("log");

  const journalBatches = useMemo(() => {
    void journalVersion;
    return [...undoJournalRef.current.listBatches()];
  }, [journalVersion]);
  const undoableCount = useMemo(
    () =>
      journalBatches.filter(
        (b) => !b.undone && b.entries.some((e) => e.status === "done" && e.inverse !== null)
      ).length,
    [journalBatches]
  );
  const canUndo = undoableCount > 0;

  const bottomPanelConfig = useMemo<PanelSlotConfig>(
    () => ({
      title: "Comparison Log & History",
      ariaLabel: "Folder comparison log and operation history panel",
      activeTabId: activeBottomTab,
      onTabChange: (tabId) => setActiveBottomTab(tabId === "history" ? "history" : "log"),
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
        {
          id: "history",
          label: "History",
          badge: undoableCount > 0 ? undoableCount : undefined,
          content: (
            <FolderUndoHistoryPanel
              batches={journalBatches}
              readOnly={Boolean(session.readOnly)}
              onUndoBatch={(batchId) => void handleUndo({ batchId })}
              onUndoEntry={(entryId) => void handleUndo({ entryId })}
              onClearHistory={() => {
                undoJournalRef.current.clear();
                setJournalVersion((v) => v + 1);
              }}
            />
          ),
        },
      ],
    }),
    [
      activeBottomTab,
      logEntries,
      clearLog,
      handleSelectLogPath,
      undoableCount,
      journalBatches,
      session.readOnly,
      handleUndo,
    ]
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
          const explicit = ctx.args?.entry as FolderEntry | undefined;
          const entries =
            explicit && !selectionRef.current.selected.has(explicit.relative_path)
              ? [explicit]
              : getSelectedEntries();
          if (entries.length > 0) handleExcludeSelection(entries);
        },
      },
      "folder.copyLeftToRight": {
        enabled: () => {
          if (session.readOnly) return "commands.reason.readOnly";
          if (!writable) return "commands.reason.notWritable";
          if (!canCopyLeftToRight) return "commands.reason.noSelection";
          return true;
        },
        run: () => void handleBatchCopyOrMove("copy", "left-to-right"),
      },
      "folder.copyRightToLeft": {
        enabled: () => {
          if (session.readOnly) return "commands.reason.readOnly";
          if (!writable) return "commands.reason.notWritable";
          if (!canCopyRightToLeft) return "commands.reason.noSelection";
          return true;
        },
        run: () => void handleBatchCopyOrMove("copy", "right-to-left"),
      },
      "folder.moveLeftToRight": {
        enabled: () => {
          if (session.readOnly) return "commands.reason.readOnly";
          if (!writable) return "commands.reason.notWritable";
          if (!canCopyLeftToRight) return "commands.reason.noSelection";
          return true;
        },
        run: () => void handleBatchCopyOrMove("move", "left-to-right"),
      },
      "folder.moveRightToLeft": {
        enabled: () => {
          if (session.readOnly) return "commands.reason.readOnly";
          if (!writable) return "commands.reason.notWritable";
          if (!canCopyRightToLeft) return "commands.reason.noSelection";
          return true;
        },
        run: () => void handleBatchCopyOrMove("move", "right-to-left"),
      },
      "folder.deleteSelected": {
        enabled: () => {
          if (session.readOnly) return "commands.reason.readOnly";
          if (!writable) return "commands.reason.notWritable";
          if (selection.selected.size === 0) return "commands.reason.noSelection";
          return true;
        },
        run: () => {
          const side: "left" | "right" = focusedPane === "right" ? "right" : "left";
          void handleRequestDeleteSelection(side);
        },
      },
      "folder.compareSelected": {
        enabled: () => (selection.selected.size === 0 ? "commands.reason.noSelection" : true),
        run: () => handleCompareSelected(),
      },
      "folder.markForCompare": {
        enabled: () => (selection.selected.size === 0 ? "commands.reason.noSelection" : true),
        run: (ctx) => handleMarkForCompare((ctx.args?.entry as FolderEntry | undefined) ?? findSelectedEntry()),
      },
      "folder.compareWithMarked": {
        enabled: () => {
          if (selection.selected.size === 0) return "commands.reason.noSelection";
          return useCompareMarkStore.getState().mark ? true : "commands.reason.noMark";
        },
        run: (ctx) =>
          void handleCompareWithMarked((ctx.args?.entry as FolderEntry | undefined) ?? findSelectedEntry()),
      },
      "folder.selectAll": {
        run: () =>
          updateSelection(
            selectAllVisible(selectionRef.current, visibleKeysRef.current, (p) => {
              if (allowSelectSuppressed) return true;
              const idx = pathToIndexRef.current.get(p);
              return idx === undefined ? true : !flatRows[idx]?.suppressed;
            })
          ),
      },
      "folder.invertSelection": {
        run: () =>
          updateSelection(
            invertVisibleSelection(selectionRef.current, visibleKeysRef.current, (p) => {
              if (allowSelectSuppressed) return true;
              const idx = pathToIndexRef.current.get(p);
              return idx === undefined ? true : !flatRows[idx]?.suppressed;
            })
          ),
      },
      "folder.selectDiffs": {
        run: () =>
          updateSelection(
            selectByPredicate(
              flatRows.map((r) => r.entry),
              (e) =>
                e.status === "different" ||
                e.status === "left_newer" ||
                e.status === "right_newer" ||
                e.status === "left_only" ||
                e.status === "right_only"
            )
          ),
      },
      "folder.selectUnreviewedDiffs": {
        run: () =>
          updateSelection(
            selectByPredicate(
              flatRows.map((r) => r.entry),
              (e) =>
                !reviewed.has(e.relative_path) &&
                (e.status === "different" ||
                  e.status === "left_newer" ||
                  e.status === "right_newer" ||
                  e.status === "left_only" ||
                  e.status === "right_only")
            )
          ),
      },
      "folder.goToFolder": {
        run: () => setShowGoToFolder(true),
      },
      "folder.navUp": {
        run: () => handlePaneUp(focusedPane === "right" ? "right" : "left"),
      },
      "folder.toggleSyncNav": {
        checked: () => syncNavigation,
        run: () => toggleSyncNavigation(),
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
      "sync.open": {
        run: () => openSyncWorkspace("update-right"),
      },
    },
    { view: "folder" }
  );

  // Global Folder Compare shortcuts: Cmd/Ctrl+Z (undo), Mod+Shift+G (Go to Folder),
  // Mod+L (Address bar), Mod+Up / Mod+[ / Mod+] (when not handled inside tree)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      const inEditable =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);

      if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
        const entry = findSelectedEntry();
        if (!entry) return;
        e.preventDefault();
        const side: "left" | "right" = focusedPane === "right" ? "right" : "left";
        const rowEl = document.querySelector<HTMLElement>(
          `[data-side="${side}"][data-row="${CSS.escape(entry.relative_path)}"]`
        );
        const rect = rowEl?.getBoundingClientRect();
        openContextMenuFor(rect ? rect.left + 40 : 120, rect ? rect.bottom : 120, entry, side);
        return;
      }

      if (inEditable) return;
      const mod = e.metaKey || e.ctrlKey;
      if (!mod || e.altKey) return;

      const lower = e.key.toLowerCase();
      if (lower === "g" && e.shiftKey) {
        e.preventDefault();
        setShowGoToFolder(true);
        return;
      }
      if (lower === "l" && !e.shiftKey) {
        e.preventDefault();
        const side: "left" | "right" = focusedPane === "right" ? "right" : "left";
        setAddressEditTrigger((prev) => ({ ...prev, [side]: prev[side] + 1 }));
        return;
      }
      if (lower === "z" && !e.shiftKey) {
        if (undoJournalRef.current.canUndo() && !session.readOnly) {
          e.preventDefault();
          void handleUndo();
        }
        return;
      }
      if (lower === "c" && !e.shiftKey) {
        const side: "left" | "right" = focusedPane === "right" ? "right" : "left";
        handleCopyOrCutBuffer("copy", side);
        return;
      }
      if (lower === "x" && !e.shiftKey) {
        const side: "left" | "right" = focusedPane === "right" ? "right" : "left";
        handleCopyOrCutBuffer("cut", side);
        return;
      }
      if (lower === "v" && !e.shiftKey && clipboardBuffer && writable && !session.readOnly) {
        e.preventDefault();
        const side: "left" | "right" = focusedPane === "right" ? "right" : "left";
        handlePasteBuffer(side);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    findSelectedEntry,
    focusedPane,
    openContextMenuFor,
    handleUndo,
    handleCopyOrCutBuffer,
    handlePasteBuffer,
    clipboardBuffer,
    writable,
    session.readOnly,
  ]);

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
            const isStructureMode = contentMode === "structure";
            const setContentMode = (target: "rules" | "structure", on: boolean) => {
              const nextContent = on
                ? target
                : effectiveOptions.compare_contents
                  ? "binary"
                  : "none";
              if (sessionCriteria) {
                applyCriteria({
                  ...effectiveCriteria,
                  content: nextContent,
                  contentWhen: on ? "always" : effectiveCriteria.contentWhen,
                  overrideQuick: on ? true : effectiveCriteria.overrideQuick,
                });
              } else {
                updateOptions((o) => ({
                  ...o,
                  compare_contents: on ? true : o.compare_contents,
                  content: nextContent,
                }));
              }
            };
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
                  onClick={() => setContentMode("rules", !isRulesMode)}
                  className={clsx(
                    "toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
                    isRulesMode
                      ? "bg-tc-blue/10 text-tc-blue ring-1 ring-tc-blue/20"
                      : "text-tc-text-muted hover:text-tc-text"
                  )}
                >
                  <Sparkles size={14} /> Rules
                </button>
                <button
                  type="button"
                  title="Structure comparison: JSON, YAML and TOML files are equal when their data matches, ignoring formatting and key order (other files use the rules)"
                  aria-label="Structure comparison for JSON, YAML and TOML"
                  aria-pressed={isStructureMode}
                  data-testid="folder-structure-mode-toggle"
                  onClick={() => setContentMode("structure", !isStructureMode)}
                  className={clsx(
                    "toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
                    isStructureMode
                      ? "bg-tc-blue/10 text-tc-blue ring-1 ring-tc-blue/20"
                      : "text-tc-text-muted hover:text-tc-text"
                  )}
                >
                  <Braces size={14} /> Structure
                </button>
                {(isRulesMode || isStructureMode) && (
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
                        ? "bg-tc-blue/10 text-tc-blue ring-1 ring-tc-blue/20"
                        : "text-tc-text-muted hover:text-tc-text"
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
                ? "bg-tc-blue/10 text-tc-blue ring-1 ring-tc-blue/20"
                : "text-tc-text-muted hover:text-tc-text"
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
          {sessionIgnoredPaths.size > 0 && (
            <button
              type="button"
              data-testid="folder-show-ignored-toggle"
              aria-pressed={showIgnored}
              title={
                showIgnored
                  ? "Hide session-ignored items"
                  : `Show ${sessionIgnoredPaths.size} session-ignored item(s)`
              }
              onClick={() => setShowIgnored((s) => !s)}
              className={clsx(
                "toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
                showIgnored
                  ? "bg-amber-500/15 text-amber-700 dark:text-amber-300 ring-1 ring-amber-500/30"
                  : "text-tc-text-muted hover:text-tc-text"
              )}
            >
              <Ban size={13} /> {showIgnored ? "Hide ignored" : `Ignored (${sessionIgnoredPaths.size})`}
            </button>
          )}
          <ToolSeparator />
          <ToolButton
            title="New folder"
            onClick={() => handleStartNewFolder(selectedEntry, "left")}
            disabled={!result || !writable || Boolean(session.readOnly) || loading}
            disabledReason={writeBlockedReason ?? tr("disabled.compareFirst")}
          >
            <FolderPlus size={15} />
          </ToolButton>
          <button
            type="button"
            data-testid="folder-undo-button"
            title={
              canUndo
                ? `Undo last batch (${undoJournalRef.current.peekLastUndoable()?.label ?? ""}) — Cmd/Ctrl+Z`
                : "Nothing to undo"
            }
            disabled={!canUndo || Boolean(session.readOnly) || loading}
            onClick={() => void handleUndo()}
            className="toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-tc-text-muted hover:text-tc-text disabled:opacity-40"
          >
            <RotateCcw size={14} /> Undo
            {undoableCount > 0 && (
              <span
                data-testid="folder-undo-count"
                className="rounded-full bg-tc-blue/15 px-1.5 py-px font-mono text-[10px] font-semibold text-tc-blue tabular-nums"
              >
                {undoableCount}
              </span>
            )}
          </button>
          <ToolSeparator />
          <ToolButton
            title="Copy selected to right"
            onClick={() => void handleBatchCopyOrMove("copy", "left-to-right")}
            disabled={!canCopyLeftToRight || !writable || Boolean(session.readOnly)}
            disabledReason={copyBlockedReason}
          >
            <ArrowRight size={16} />
          </ToolButton>
          <ToolButton
            title="Copy selected to left"
            onClick={() => void handleBatchCopyOrMove("copy", "right-to-left")}
            disabled={!canCopyRightToLeft || !writable || Boolean(session.readOnly)}
            disabledReason={copyBlockedReason}
          >
            <ArrowLeft size={16} />
          </ToolButton>
          <ToolButton
            title="Compare selected"
            onClick={() => handleCompareSelected()}
            disabled={selection.selected.size === 0}
            disabledReason={tr("disabled.selectItems")}
          >
            <FileDiff size={15} />
          </ToolButton>
          <ToolButton
            title="Select all differences"
            onClick={() =>
              updateSelection(
                selectByPredicate(
                  flatRows.map((r) => r.entry),
                  (e) =>
                    e.status === "different" ||
                    e.status === "left_newer" ||
                    e.status === "right_newer" ||
                    e.status === "left_only" ||
                    e.status === "right_only"
                )
              )
            }
            disabled={!result || flatRows.length === 0}
          >
            <CheckSquare size={15} />
          </ToolButton>
          <ToolSeparator />
          <button
            type="button"
            data-testid="folder-sync-nav-toggle"
            aria-pressed={syncNavigation}
            title={tr("folder.nav.syncToggle")}
            onClick={toggleSyncNavigation}
            className={clsx(
              "toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
              syncNavigation
                ? "bg-tc-blue/10 text-tc-blue ring-1 ring-tc-blue/20"
                : "text-tc-text-muted hover:text-tc-text"
            )}
          >
            <Link2 size={13} /> Sync nav
          </button>
          <ToolButton
            title={`${tr("folder.nav.goToFolder")} (Mod+Shift+G)`}
            onClick={() => setShowGoToFolder(true)}
            disabled={!leftPath && !rightPath}
          >
            <FolderSearch size={15} />
          </ToolButton>
          <ToolSeparator />
          <span className="text-xs text-tc-text-muted px-1">Sync:</span>
          <button
            type="button"
            data-testid="folder-open-sync-btn"
            title="Open Folder Sync workspace with preview and per-item overrides"
            onClick={() => openSyncWorkspace("update-right")}
            disabled={!leftPath && !rightPath}
            className="toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-tc-text-muted hover:text-tc-text disabled:opacity-40"
          >
            <RefreshCw size={14} /> Sync…
          </button>
          <ToolButton
            title="Mirror: make right identical to left"
            onClick={() => requestSync("mirror")}
            disabled={!result || loading || !writable}
            disabledReason={writeBlockedReason ?? tr("disabled.compareFirst")}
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
            className="toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-tc-text-muted hover:text-tc-text"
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
                ? "bg-tc-blue/10 text-tc-blue ring-1 ring-tc-blue/20"
                : "text-tc-text-muted hover:text-tc-text"
            )}
          >
            <BookOpen size={14} /> Legend
          </button>
          <button
            type="button"
            title={tr("folder.duplicates.buttonTitle")}
            data-testid="folder-duplicates-button"
            disabled={!result || !leftPath || !rightPath}
            onClick={() => setShowDuplicates(true)}
            className="toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-tc-text-muted hover:text-tc-text disabled:cursor-not-allowed disabled:opacity-40"
          >
            <CopyCheck size={14} /> {tr("folder.duplicates.button")}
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
                ? "bg-tc-blue/10 text-tc-blue ring-1 ring-tc-blue/20"
                : "text-tc-text-muted hover:text-tc-text"
            )}
          >
            <ScrollText size={14} /> Log
            {logErrorCount > 0 && (
              <span
                data-testid="folder-log-error-badge"
                className="rounded-full bg-tc-error/15 px-1.5 py-px font-mono text-[10px] font-semibold text-tc-error tabular-nums"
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
              className="toolbar-btn inline-flex items-center gap-1 rounded-md border border-tc-blue/30 bg-tc-blue/10 px-2 py-0.5 text-xs font-medium text-tc-blue"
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
                className="inline-flex items-center gap-1 rounded border border-tc-blue/30 bg-tc-blue/10 px-2 py-0.5 text-xs font-medium text-tc-blue"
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
                title={
                  selection.selected.size > 0
                    ? `Extract ${selection.selected.size} selected…`
                    : "Extract archive…"
                }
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
              <span className="text-tc-diff">Different: {stats.different}</span>
              <span className="text-tc-left">Left only: {stats.left_only}</span>
              <span className="text-tc-right">Right only: {stats.right_only}</span>
              <span>Folders: {stats.folders_compared}</span>
              {(stats.errors ?? 0) > 0 && <span className="text-tc-error">Errors: {stats.errors}</span>}
              {(stats.unknown ?? 0) > 0 && <span className="text-tc-unknown">Unknown: {stats.unknown}</span>}
              {(stats.links ?? 0) > 0 && <span className="text-tc-link">Links: {stats.links}</span>}
              {(filterEvaluation?.hiddenCount ?? 0) > 0 && (
                <span data-testid="folder-hidden-count" className="text-tc-text-muted">
                  {filterEvaluation!.hiddenCount} item{filterEvaluation!.hiddenCount === 1 ? "" : "s"} hidden by filters
                </span>
              )}
              {excludedPaths.size > 0 && <span className="text-tc-text-muted">Excluded: {excludedPaths.size}</span>}
            </>
          )}
          {selectionStats.count > 0 && (
            <span
              data-testid="folder-selection-status"
              className="text-xs font-medium text-tc-blue tabular-nums"
            >
              {[
                tr("folder.selection.count", { count: selectionStats.count }),
                ...(selectionStats.different > 0
                  ? [tr("folder.selection.differentCount", { count: selectionStats.different })]
                  : []),
                ...(selectionStats.leftOnly > 0
                  ? [tr("folder.selection.leftOnlyCount", { count: selectionStats.leftOnly })]
                  : []),
                ...(selectionStats.rightOnly > 0
                  ? [tr("folder.selection.rightOnlyCount", { count: selectionStats.rightOnly })]
                  : []),
                ...(selectionStats.totalBytes > 0 ? [formatBytes(selectionStats.totalBytes)] : []),
              ].join(" · ")}
            </span>
          )}
          <span className="sr-only" aria-live="polite" data-testid="folder-selection-live">
            {selectionLiveMsg}
          </span>
          {selectedEntry?.detail && (
            <span
              data-testid="folder-selected-detail"
              className="text-xs text-tc-text-muted"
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
          {statusMsg && <span className="text-tc-equal">{statusMsg}</span>}
          {error && (
            <span className="inline-flex items-center gap-1.5 text-tc-diff">
              Error: {error}
              <button
                type="button"
                data-testid="folder-error-details-btn"
                onClick={openErrorDetails}
                className="underline hover:no-underline"
              >
                Show details
              </button>
            </span>
          )}
        </div>
      }
    >
      {showFilters && (
        <div className="absolute top-0 left-0 right-0 z-20 flex items-center gap-3 px-4 py-2 bg-tc-panel border-b border-tc-border shadow">
          <label className="text-xs text-tc-text-muted flex items-center gap-1.5 flex-1">
            Include:
            <input
              type="text"
              value={options.file_filter}
              onChange={(e) => updateOptions((o) => ({ ...o, file_filter: e.target.value }))}
              placeholder="*.txt; *.md"
              className="flex-1 rounded border border-tc-border bg-tc-bg px-2 py-0.5 text-sm outline-none focus:border-tc-blue"
              spellCheck={false}
            />
          </label>
          <label className="text-xs text-tc-text-muted flex items-center gap-1.5 flex-1">
            Exclude:
            <input
              type="text"
              value={options.exclude_filter}
              onChange={(e) => updateOptions((o) => ({ ...o, exclude_filter: e.target.value }))}
              placeholder="*.log; node_modules/**"
              className="flex-1 rounded border border-tc-border bg-tc-bg px-2 py-0.5 text-sm outline-none focus:border-tc-blue"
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
        <FolderProgressPanel
          runningLabel={runningOpLabel}
          progress={opProgress}
          lastResult={lastOpResult}
          lastResultLabel={lastOpLabel}
          canUndoLast={canUndo && !session.readOnly}
          onCancel={() => opAbortRef.current?.abort()}
          onUndoLast={() => void handleUndo()}
          onDismissSummary={() => setLastOpResult(null)}
        />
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
            className="flex flex-wrap items-center justify-between gap-2 border-b border-tc-border/60 bg-tc-panel/50 px-3 py-1 text-[11px] text-tc-text-muted"
          >
            <div className="flex flex-wrap items-center gap-2">
              {changeSummary.different > 0 && (
                <button
                  type="button"
                  onClick={() => setStatusFilter((cur) => (cur === "different" ? null : "different"))}
                  className="hover:underline font-medium text-tc-diff"
                >
                  {changeSummary.different} different
                </button>
              )}
              {changeSummary.leftOnly > 0 && (
                <button
                  type="button"
                  onClick={() => setStatusFilter((cur) => (cur === "left_only" ? null : "left_only"))}
                  className="hover:underline font-medium text-tc-left"
                >
                  {changeSummary.leftOnly} left-only
                </button>
              )}
              {changeSummary.rightOnly > 0 && (
                <button
                  type="button"
                  onClick={() => setStatusFilter((cur) => (cur === "right_only" ? null : "right_only"))}
                  className="hover:underline font-medium text-tc-right"
                >
                  {changeSummary.rightOnly} right-only
                </button>
              )}
              {changeSummary.errors > 0 && (
                <button
                  type="button"
                  onClick={() => setStatusFilter((cur) => (cur === "error" ? null : "error"))}
                  className="hover:underline font-medium text-tc-error"
                >
                  {changeSummary.errors} error{changeSummary.errors === 1 ? "" : "s"}
                </button>
              )}
              {changeSummary.unknown > 0 && (
                <button
                  type="button"
                  onClick={() => setStatusFilter((cur) => (cur === "unknown" ? null : "unknown"))}
                  className="hover:underline font-medium text-tc-unknown"
                >
                  {changeSummary.unknown} unknown
                </button>
              )}
              {changeSummary.links > 0 && (
                <button
                  type="button"
                  onClick={() => setStatusFilter((cur) => (cur === "link" ? null : "link"))}
                  className="hover:underline font-medium text-tc-link"
                >
                  {changeSummary.links} link{changeSummary.links === 1 ? "" : "s"}
                </button>
              )}
              {changeSummary.different === 0 &&
                changeSummary.leftOnly === 0 &&
                changeSummary.rightOnly === 0 &&
                changeSummary.errors === 0 &&
                changeSummary.unknown === 0 && (
                  <span className="font-medium text-tc-equal">All {changeSummary.equal} file(s) equal</span>
                )}
            </div>
            {reviewed.size > 0 && (
              <span data-testid="folder-reviewed-count" className="font-mono tabular-nums text-tc-equal">
                Reviewed: {reviewed.size}
              </span>
            )}
          </div>
        )}
        {result && (
          <FolderFilterBar
            filterState={filterState}
            displayMode={displayMode}
            evaluation={filterEvaluation}
            statusFilter={statusFilter}
            excludedCount={excludedPaths.size}
            alignmentRuleCount={enabledAlignmentOverrides.length}
            collisionGroupCount={displayProjection.collisionGroupCount}
            allowSelectSuppressed={allowSelectSuppressed}
            onChangeFilterState={updateFilterState}
            onChangeDisplayMode={updateDisplayMode}
            onClearAllFilters={handleClearAllFilters}
            onOpenFilterDialog={(tab) => setFilterDialogTab(tab ?? "display")}
            onOpenAlignmentModal={() => setAlignmentModal({})}
            onPairByPathSuffix={handlePairByPathSuffix}
            onToggleAllowSelectSuppressed={() => setAllowSelectSuppressed((v) => !v)}
            onRevealHiddenErrors={() =>
              updateFilterState({
                ...filterState,
                includeGroups: filterState.includeGroups.includes("error")
                  ? filterState.includeGroups
                  : [...filterState.includeGroups, "error"],
                excludeGroups: filterState.excludeGroups.filter((g) => g !== "error"),
              })
            }
          />
        )}
        <div ref={folderWrapRef} className="flex-1 overflow-hidden">
      {error && !result ? (
        <div className="flex items-center justify-center h-full text-tc-diff p-4 text-center">{error}</div>
      ) : !result ? (
        loading ? (
          <EmptyState kind="loading" title={tr("empty.loading.folders")} />
        ) : (
          <NoInputState mode="folders" />
        )
      ) : (
        <FolderVirtualTree
          ref={treeRef}
          rows={flatRows}
          visibleKeys={visibleKeys}
          pathToIndex={pathToIndex}
          entryByPath={fullEntryByPath.map}
          columns={visibleColumns}
          sortState={sortState}
          expanded={expanded}
          selection={selection}
          selectionStats={selectionStats}
          focusedPane={focusedPane}
          reviewed={reviewed}
          sessionIgnored={sessionIgnoredPaths}
          inlineEdit={inlineEdit}
          writable={writable && !session.readOnly}
          statusLabelMode={statusLabelMode}
          isOverUnder={isFolderOverUnder}
          splitRatio={folderSplitRatio}
          layoutPreset={folderEffectivePreset.preset}
          allowSelectSuppressed={allowSelectSuppressed}
          locale={locale}
          pathBarLeft={
            <PathBar
              side="left"
              path={leftPath}
              baseRoot={leftBaseRoot}
              canGoBack={canGoBackPane(navHistory.left)}
              canGoForward={canGoForwardPane(navHistory.left)}
              canGoUp={getParentFolderPath(leftPath, leftBaseRoot) !== null}
              focused={focusedPane === "left"}
              loading={loading}
              editTrigger={addressEditTrigger.left}
              onBack={() => handlePaneBack("left")}
              onForward={() => handlePaneForward("left")}
              onUp={() => handlePaneUp("left")}
              onRefresh={() => void handleRefresh()}
              onNavigate={(p) => navigatePane("left", p)}
              onFocusPane={() => setFocusedPane("left")}
            />
          }
          pathBarRight={
            <PathBar
              side="right"
              path={rightPath}
              baseRoot={rightBaseRoot}
              canGoBack={canGoBackPane(navHistory.right)}
              canGoForward={canGoForwardPane(navHistory.right)}
              canGoUp={getParentFolderPath(rightPath, rightBaseRoot) !== null}
              focused={focusedPane === "right"}
              loading={loading}
              editTrigger={addressEditTrigger.right}
              onBack={() => handlePaneBack("right")}
              onForward={() => handlePaneForward("right")}
              onUp={() => handlePaneUp("right")}
              onRefresh={() => void handleRefresh()}
              onNavigate={(p) => navigatePane("right", p)}
              onFocusPane={() => setFocusedPane("right")}
            />
          }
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
          onSelectionChange={updateSelection}
          onFocusPane={setFocusedPane}
          onToggleExpand={toggleExpand}
          onOpen={(entry, opts) => {
            if (opts?.compareSubfolder && entry.is_directory) {
              handleCompareSubfolder(entry);
            } else {
              void handleOpenInDiff(entry);
            }
          }}
          onCopy={(entry, dir) => void handleCopy(entry, dir)}
          onDelete={(side, entry) => void handleRequestDeleteSelection(side, entry)}
          onContextMenu={openContextMenuFor}
          onToggleReviewed={handleToggleReviewed}
          onRenameKey={(entry, side) => {
            if (selection.selected.size <= 1) {
              handleStartRename(entry, side);
            } else {
              setStatusMsg("Select a single item to rename.");
            }
          }}
          onDeleteKey={(side) => void handleRequestDeleteSelection(side)}
          onCopyBuffer={(side) => handleCopyOrCutBuffer("copy", side)}
          onCutBuffer={(side) => handleCopyOrCutBuffer("cut", side)}
          onPasteBuffer={(side) => handlePasteBuffer(side)}
          onFocusAddressBar={(side) =>
            setAddressEditTrigger((prev) => ({ ...prev, [side]: prev[side] + 1 }))
          }
          onNavigateUp={(side) => handlePaneUp(side)}
          onPaneBack={(side) => handlePaneBack(side)}
          onPaneForward={(side) => handlePaneForward(side)}
          onGoToFolder={(side) => {
            setFocusedPane(side);
            setShowGoToFolder(true);
          }}
          onCommitInlineEdit={(name) => void handleCommitInlineEdit(name)}
          onCancelInlineEdit={() => setInlineEdit(null)}
          onDropEntries={handleDropEntries}
          emptyState={treeEmptyState}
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
        <CompareQueuePanel
          items={compareQueue}
          onOpenItem={handleOpenQueuedItem}
          onOpenNext={handleOpenNextQueued}
          onOpenAllTabs={() => void handleOpenAllQueuedInTabs()}
          onRemoveItem={(relPath) =>
            setCompareQueue((prev) => prev.filter((item) => item.entry.relative_path !== relPath))
          }
          onClear={() => setCompareQueue([])}
        />
      </div>
      {contextMenu && (() => {
        const entry = contextMenu.entry;
        const selectedEntries = getSelectedEntries();
        const isMulti = selectedEntries.length > 1;
        const activeEntries = isMulti ? selectedEntries : [entry];
        const extraItems: ContextMenuExtraItem[] = [];

        if (isMulti) {
          const comparablePairs = activeEntries.filter((e) => {
            if (e.is_directory) return false;
            const hl = e.status !== "right_only" && e.status !== "folder_right_only";
            const hr = e.status !== "left_only" && e.status !== "folder_left_only";
            return hl && hr;
          });
          extraItems.push({
            id: "folder:compare-selected-multi",
            label: `Compare Selected (${comparablePairs.length})`,
            iconNode: <FileDiff size={14} />,
            disabled: comparablePairs.length === 0,
            disabledReason:
              comparablePairs.length === 0 ? "No selected file pairs exist on both sides" : undefined,
            onSelect: () => handleCompareSelected(activeEntries),
          });
        } else if (!entry.is_directory) {
          const ctxInputs: Partial<Record<InputSlot, SessionInput>> = {};
          const hasLeft =
            entry.status !== "right_only" && entry.status !== "folder_right_only";
          const hasRight =
            entry.status !== "left_only" && entry.status !== "folder_left_only";
          if (!hasLeft || !hasRight) {
            extraItems.push({
              id: "folder:compare-selected-disabled",
              label: "Compare",
              iconNode: <FileDiff size={14} />,
              disabled: true,
              disabledReason: tr(
                hasLeft ? "folder.compare.disabledLeftOnly" : "folder.compare.disabledRightOnly"
              ),
              onSelect: () => {},
            });
          }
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
        if (!isMulti && (entry.left?.kind === "symlink" || entry.right?.kind === "symlink")) {
          extraItems.push({
            id: "folder:compare-link-targets",
            label: "Compare targets",
            iconNode: <Link2 size={14} />,
            onSelect: () => {
              void handleCompareLinkTargets(entry);
            },
          });
        }
        const hasLeft = activeEntries.some(
          (e) => e.status !== "right_only" && e.status !== "folder_right_only"
        );
        const hasRight = activeEntries.some(
          (e) => e.status !== "left_only" && e.status !== "folder_left_only"
        );
        const primarySide: "left" | "right" =
          focusedPane === "right" && hasRight ? "right" : hasLeft ? "left" : "right";
        const canMutate = writable && !session.readOnly;
        const isEntryIgnored = sessionIgnoredPaths.has(entry.relative_path);
        const countSuffix = isMulti ? ` (${activeEntries.length})` : "";

        if (canMutate) {
          if (hasLeft) {
            extraItems.push({
              id: "folder:ops-copy-right",
              label: `Copy to Right${countSuffix}`,
              sectionTitle: "File Operations",
              iconNode: <ArrowRight size={14} />,
              onSelect: () => void handleBatchCopyOrMove("copy", "left-to-right", activeEntries),
            });
            extraItems.push({
              id: "folder:ops-move-right",
              label: `Move to Right${countSuffix}`,
              sectionTitle: "File Operations",
              iconNode: <Scissors size={14} />,
              onSelect: () => void handleBatchCopyOrMove("move", "left-to-right", activeEntries),
            });
          }
          if (hasRight) {
            extraItems.push({
              id: "folder:ops-copy-left",
              label: `Copy to Left${countSuffix}`,
              sectionTitle: "File Operations",
              iconNode: <ArrowLeft size={14} />,
              onSelect: () => void handleBatchCopyOrMove("copy", "right-to-left", activeEntries),
            });
            extraItems.push({
              id: "folder:ops-move-left",
              label: `Move to Left${countSuffix}`,
              sectionTitle: "File Operations",
              iconNode: <Scissors size={14} />,
              onSelect: () => void handleBatchCopyOrMove("move", "right-to-left", activeEntries),
            });
          }
          if (!isMulti) {
            extraItems.push({
              id: "folder:ops-copy-to-folder",
              label: "Copy to Folder…",
              sectionTitle: "File Operations",
              iconNode: <Copy size={14} />,
              onSelect: () => void handleCopyOrMoveToFolder(entry, "copy", primarySide),
            });
            extraItems.push({
              id: "folder:ops-move-to-folder",
              label: "Move to Folder…",
              sectionTitle: "File Operations",
              iconNode: <Scissors size={14} />,
              onSelect: () => void handleCopyOrMoveToFolder(entry, "move", primarySide),
            });
            extraItems.push({
              id: "folder:ops-rename",
              label: "Rename (F2)",
              sectionTitle: "File Operations",
              iconNode: <Pencil size={14} />,
              onSelect: () => handleStartRename(entry, primarySide),
            });
          }
          extraItems.push({
            id: "folder:ops-duplicate",
            label: `Duplicate${countSuffix}`,
            sectionTitle: "File Operations",
            iconNode: <Files size={14} />,
            onSelect: () => void handleDuplicateSelection(primarySide, entry),
          });
          if (!isMulti) {
            extraItems.push({
              id: "folder:ops-new-folder",
              label: "New Folder…",
              sectionTitle: "File Operations",
              iconNode: <FolderPlus size={14} />,
              onSelect: () => handleStartNewFolder(entry, primarySide),
            });
          }
          extraItems.push({
            id: "folder:ops-touch",
            label: `Touch (Set Timestamp to Now)${countSuffix}`,
            sectionTitle: "File Operations",
            iconNode: <Clock size={14} />,
            onSelect: () => void handleTouchSelection(primarySide, Date.now(), entry),
          });
          extraItems.push({
            id: "folder:ops-delete",
            label: `Delete (${primarySide})${countSuffix}…`,
            sectionTitle: "File Operations",
            iconNode: <Trash2 size={14} />,
            onSelect: () => void handleRequestDeleteSelection(primarySide, entry),
          });
        }

        if (!isMulti) {
          extraItems.push({
            id: "folder:ops-properties",
            label: "Properties / Attributes…",
            iconNode: <SlidersHorizontal size={14} />,
            onSelect: () => setPropertiesEntry(entry),
          });
        }
        extraItems.push({
          id: "folder:ops-copy-name",
          label: isMulti ? `Copy Names (${activeEntries.length})` : "Copy Name",
          iconNode: <ClipboardCopy size={14} />,
          onSelect: () =>
            handleCopyTextToClipboard(
              activeEntries.map((e) => e.name).join("\n"),
              isMulti ? "names" : "name"
            ),
        });
        extraItems.push({
          id: "folder:ops-copy-path",
          label: isMulti ? `Copy Paths (${activeEntries.length})` : "Copy Path",
          iconNode: <ClipboardCopy size={14} />,
          onSelect: () =>
            handleCopyTextToClipboard(
              activeEntries.map((e) => e.relative_path).join("\n"),
              isMulti ? "paths" : "path"
            ),
        });
        extraItems.push({
          id: "folder:ops-reveal",
          label: "Reveal in File Manager",
          iconNode: <FolderSearch size={14} />,
          onSelect: () => setStatusMsg(tr("folder.ops.revealUnsupported")),
        });
        extraItems.push({
          id: "folder:ops-mark-ignored",
          label: isMulti
            ? `Mark Ignored (Session) (${activeEntries.length})`
            : isEntryIgnored
              ? "Unmark Ignored (Session)"
              : "Mark Ignored (Session)",
          iconNode: <Ban size={14} />,
          onSelect: () =>
            isMulti
              ? handleToggleIgnoredSelection(activeEntries, true)
              : handleToggleIgnored(entry),
        });

        if (!isMulti && entry.alignment) {
          extraItems.push({
            id: "folder:unalign",
            label: `Unalign (${entry.alignment.ruleLabel})`,
            iconNode: <Link2 size={14} />,
            onSelect: () => handleUnalignEntry(entry),
          });
        } else if (!isMulti && !entry.is_directory) {
          extraItems.push({
            id: "folder:align-with",
            label: "Align with…",
            iconNode: <Link2 size={14} />,
            onSelect: () => {
              const hl = entry.status !== "right_only";
              const hr = entry.status !== "left_only";
              setAlignmentModal({
                leftPath: hl ? (entry.left_path ?? entry.relative_path) : "",
                rightPath: hr ? (entry.right_path ?? entry.relative_path) : "",
              });
            },
          });
        }
        if (!isMulti) {
          extraItems.push({
            id: "folder:compare-with",
            label: "Compare with…",
            iconNode: <ArrowLeftRight size={14} />,
            onSelect: () => {
              const hl = entry.status !== "right_only" && entry.status !== "folder_right_only";
              const targetPath = hl
                ? joinFsPath(leftPath, entry.left_path ?? entry.relative_path)
                : joinFsPath(rightPath, entry.right_path ?? entry.relative_path);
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
              const hl = entry.status !== "right_only" && entry.status !== "folder_right_only";
              const hr = entry.status !== "left_only" && entry.status !== "folder_left_only";
              const l =
                hl && leftPath
                  ? joinFsPath(leftPath, entry.left_path ?? entry.relative_path)
                  : null;
              const r =
                hr && rightPath
                  ? joinFsPath(rightPath, entry.right_path ?? entry.relative_path)
                  : null;
              useLauncherStore.getState().openFileInfo(l, r);
            },
          });
        }
        const canCompareSubfolder =
          !isMulti &&
          entry.is_directory &&
          entry.status !== "folder_left_only" &&
          entry.status !== "folder_right_only";

        return (
          <CommandContextMenu
            surface="folder"
            x={contextMenu.x}
            y={contextMenu.y}
            header={
              isMulti
                ? `Selected: ${activeEntries.length} items`
                : `${entry.is_directory ? "Folder" : "File"}: ${entry.name}`
            }
            contextPatch={{
              hasTargetEntry: true,
              targetEntryIsDirectory: canCompareSubfolder,
              selectionCount: activeEntries.length,
              readOnly: !writable || Boolean(session.readOnly),
            }}
            commandArgs={{ entry }}
            extraItems={extraItems}
            onClose={() => setContextMenu(null)}
          />
        );
      })()}
      {confirmSync && (() => {
        const canTrashSide = (p: string) => {
          if (!p) return false;
          try {
            const { provider } = fsRegistry.resolve(p);
            return provider.capabilities.has("move") || provider.capabilities.has("trash");
          } catch {
            return false;
          }
        };
        return (
          <SyncConfirmDialog
            mirrorMode
            plan={confirmSync.plan}
            canTrashLeft={canTrashSide(leftPath)}
            canTrashRight={canTrashSide(rightPath)}
            onOpenSyncView={() => {
              setConfirmSync(null);
              openSyncWorkspace("mirror-right");
            }}
            onCancel={() => setConfirmSync(null)}
            onConfirm={(opts) => void handleSync(confirmSync.plan, opts)}
          />
        );
      })()}
      {extractConflict && (
        <div className="absolute inset-0 bg-black/40 flex items-center justify-center z-30">
          <div
            role="dialog"
            aria-modal="true"
            data-testid="folder-extract-conflict-dialog"
            className="bg-tc-panel border border-tc-border rounded-lg p-4 max-w-md shadow-xl"
          >
            <h3 className="font-semibold mb-2">Overwrite existing files?</h3>
            <p className="text-sm text-tc-text-muted mb-2">
              <span className="font-mono text-tc-text">{extractConflict.conflicts.length}</span>{" "}
              conflicting file(s) already exist in{" "}
              <span className="font-mono text-tc-text">
                {displayName(extractConflict.destinationDir)}
              </span>
              :
            </p>
            <ul className="mb-4 max-h-32 list-disc overflow-auto pl-5 font-mono text-xs text-tc-text-muted">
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
                className="toolbar-btn rounded-md border border-tc-border px-3 py-1.5 text-sm"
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
                className="toolbar-btn rounded-md border border-tc-border px-3 py-1.5 text-sm"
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
            className="bg-tc-panel border border-tc-border rounded-lg p-4 max-w-md shadow-xl"
          >
            <h3 className="font-semibold mb-2">Overwrite existing archive?</h3>
            <p className="text-sm text-tc-text-muted mb-4">
              <span className="font-mono text-tc-text">{compressConflict.entry.name}.zip</span>{" "}
              already exists. Overwrite it with a new ZIP archive?
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCompressConflict(null)}
                className="toolbar-btn rounded-md border border-tc-border px-3 py-1.5 text-sm"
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
            className="bg-tc-panel border border-tc-border rounded-lg p-4 max-w-md shadow-xl"
          >
            <h3 className="font-semibold mb-2">Open archive &ldquo;{askArchivePrompt.entry.name}&rdquo;</h3>
            <p className="text-sm text-tc-text-muted mb-4">
              Browse this {askArchivePrompt.format.toUpperCase()} archive as a folder or inspect it as a binary file?
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => setAskArchivePrompt(null)}
                className="toolbar-btn rounded-md border border-tc-border px-3 py-1.5 text-sm"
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
                className="toolbar-btn rounded-md border border-tc-border px-3 py-1.5 text-sm"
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
                className="toolbar-btn rounded-md border border-tc-border px-3 py-1.5 text-sm"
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
      {filterDialogTab && (
        <FolderFilterDialog
          initialTab={filterDialogTab}
          filterState={filterState}
          workspacePresets={workspacePresets}
          onApply={updateFilterState}
          onSavePreset={(preset: FilterPreset) =>
            saveWorkspaceFilterPreset(activeWorkspaceId, preset)
          }
          onDeletePreset={(id: string) => deleteWorkspaceFilterPreset(activeWorkspaceId, id)}
          onClose={() => setFilterDialogTab(null)}
        />
      )}
      {alignmentModal && (
        <FolderAlignmentModal
          overrides={alignmentOverrides}
          initialLeftPath={alignmentModal.leftPath}
          initialRightPath={alignmentModal.rightPath}
          onApply={updateAlignmentOverrides}
          onClose={() => setAlignmentModal(null)}
        />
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
      {showDuplicates && result && (
        <FolderDuplicatesDialog
          entries={result.entries}
          readFile={readDuplicateCandidate}
          onReveal={handleSelectLogPath}
          onPairAsRename={handlePairDuplicateAsRename}
          onClose={() => setShowDuplicates(false)}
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
      {pendingDelete && (
        <FolderDeleteDialog
          target={pendingDelete.summary}
          onConfirm={(opts) => void handleDeleteConfirmed(opts)}
          onCancel={() => setPendingDelete(null)}
        />
      )}
      {pendingBatchConfirm && (
        <FolderBatchConfirmDialog
          summary={pendingBatchConfirm.summary}
          onConfirm={(policy) => void handleBatchConfirmSubmit(policy)}
          onCancel={() => setPendingBatchConfirm(null)}
        />
      )}
      {showGoToFolder && (
        <GoToFolderDialog
          leftPath={leftPath}
          rightPath={rightPath}
          leftBaseRoot={leftBaseRoot}
          rightBaseRoot={rightBaseRoot}
          initialSide={focusedPane === "right" ? "right" : "left"}
          recentFolders={recentFolders}
          treeDirectories={fullEntryByPath.dirs}
          onNavigate={(side, targetPath) => navigatePane(side, targetPath)}
          onClose={() => setShowGoToFolder(false)}
        />
      )}
      {pendingConflict && (
        <FolderConflictDialog
          conflicts={pendingConflict.conflicts}
          onResolve={(res) => void handleResolveBatchConflicts(res)}
          onCancel={() => setPendingConflict(null)}
        />
      )}
      {propertiesEntry && (() => {
        const resolveCaps = (root: string) => {
          if (!root) return { canTouch: false, canChmod: false };
          try {
            const { provider } = fsRegistry.resolve(root);
            return {
              path: joinFsPath(root, propertiesEntry.relative_path),
              canTouch: Boolean(provider.utimes && provider.capabilities.has("utimes")),
              canChmod: Boolean(provider.chmod && provider.capabilities.has("chmod")),
            };
          } catch {
            return { canTouch: false, canChmod: false };
          }
        };
        return (
          <FolderPropertiesDialog
            entry={propertiesEntry}
            leftCaps={resolveCaps(leftPath)}
            rightCaps={resolveCaps(rightPath)}
            readOnly={Boolean(session.readOnly) || !writable}
            onTouch={(side, mtimeMs) => handleTouchEntry(propertiesEntry, side, mtimeMs)}
            onChmod={(side, mode) => handleChmodEntry(propertiesEntry, side, mode)}
            onClose={() => setPropertiesEntry(null)}
          />
        );
      })()}
    </ComparisonShell>
  );
}

export default FolderCompareView;
