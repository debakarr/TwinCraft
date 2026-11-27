import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Eye,
  File as FileIcon,
  FilePlus2,
  Folder,
  FolderGit2,
  GitMerge,
  Minus,
  Play,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  XCircle,
} from "lucide-react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { PathPicker } from "@/components/PathPicker";
import { RestoreBanner } from "@/components/RestoreBanner";
import { useCommandHandlers } from "@/components/commands";
import { useSessionFeedback } from "@/components/feedback";
import { FolderCriteriaModal } from "@/components/folder/FolderCriteriaModal";
import { FolderLogPanel } from "@/components/folder/FolderLogPanel";
import { FolderMergeConfirmDialog } from "@/components/folder/FolderMergeConfirmDialog";
import { FolderMergeDiffModal } from "@/components/folder/FolderMergeDiffModal";
import { FolderUndoHistoryPanel } from "@/components/folder/FolderUndoHistoryPanel";
import {
  VirtualHeightModel,
  computeScrollMetrics,
  domToVirtualScrollTop,
  virtualToDomScrollTop,
} from "@/components/virtual";
import { pickFolder, reloadFromDisk } from "@/lib/api";
import { aliveOrEmpty, deadDisplayNames, displayName, storeFile } from "@/lib/fileStore";
import { formatBytes } from "@/lib/format";
import {
  DEFAULT_FOLDER_CRITERIA,
  FolderLogBuffer,
  FolderMergeStalePlanError,
  UndoJournal,
  applyBulkMergeAction,
  applyMergeResolution,
  buildFolderMergeReportData,
  consumeChildMergeResults,
  emptyMergeStateCounts,
  executeFolderMergePlan,
  filterMergeEntries,
  getCachedMergedText,
  getValidMergeResolutions,
  mergeFolderCriteria,
  renderFolderMergeReport,
  resolveOutputRootForMode,
  sanitizeFolderCriteria,
  scanAndBuildFolderMergePlan,
  setCachedMergedText,
  undoJournalBatch,
  type FolderCriteria,
  type FolderMergeEntry,
  type FolderMergeExecutionProgress,
  type FolderMergeExecutionResult,
  type FolderMergeFilter,
  type FolderMergeOutputMode,
  type FolderMergePlan,
  type FolderMergeReportFormat,
  type FolderMergeResolution,
  type FolderMergeState,
  type LogEntry,
  type PersistedFolderMergeResolution,
} from "@/lib/folder";
import { fsRegistry, isArchivePath, isFsError, joinFsPath } from "@/lib/fs";
import { useT } from "@/lib/i18n";
import type { PanelSlotConfig } from "@/lib/layout";
import { assertSessionUnlocked } from "@/lib/sessions/lock";
import { isSnapshotPath } from "@/lib/snapshot";
import { createSession, makeSessionInput, type ViewProps } from "@/lib/views";
import { useLayoutStore } from "@/stores/layoutStore";
import { useSettingsStore } from "@/stores/settingsStore";

const ROW_HEIGHT = 32;
const OVERSCAN = 12;

const VALID_RESOLUTIONS = new Set<FolderMergeResolution>([
  "unresolved",
  "take-left",
  "take-base",
  "take-right",
  "delete",
  "merge-content",
]);

function sanitizePersistedResolutions(
  raw: unknown,
  sessionId: string
): Map<string, PersistedFolderMergeResolution> {
  const out = new Map<string, PersistedFolderMergeResolution>();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [path, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const rec = val as Record<string, unknown>;
    if (
      typeof rec.resolution === "string" &&
      VALID_RESOLUTIONS.has(rec.resolution as FolderMergeResolution) &&
      typeof rec.identityHash === "string"
    ) {
      const cached = getCachedMergedText(sessionId, path, rec.identityHash);
      out.set(path, {
        resolution: rec.resolution as FolderMergeResolution,
        identityHash: rec.identityHash,
        ...(cached
          ? {
              mergedText: cached.mergedText,
              mergedEncoding: cached.encoding,
              mergedBom: cached.bom,
              mergedLineEnding: cached.lineEnding,
              mergedFinalNewline: cached.finalNewline,
              hasConflictMarkers: cached.hasConflictMarkers,
            }
          : typeof rec.mergedText === "string"
            ? { mergedText: rec.mergedText }
            : {}),
      });
    }
  }
  return out;
}

function serializePersistedResolutions(
  entries: readonly FolderMergeEntry[],
  sessionId: string
): Record<string, { resolution: FolderMergeResolution; identityHash: string }> {
  const out: Record<string, { resolution: FolderMergeResolution; identityHash: string }> = {};
  for (const e of entries) {
    if (e.isContainerDir) continue;
    if (e.resolution !== e.defaultResolution) {
      out[e.path] = { resolution: e.resolution, identityHash: e.identityHash };
      if (e.resolution === "merge-content" && e.mergedText !== undefined) {
        setCachedMergedText(sessionId, e.path, e.identityHash, {
          relPath: e.path,
          identityHash: e.identityHash,
          mergedText: e.mergedText,
          encoding: e.mergedEncoding ?? "utf-8",
          bom: Boolean(e.mergedBom),
          lineEnding: e.mergedLineEnding ?? "\n",
          finalNewline: Boolean(e.mergedFinalNewline),
          hasConflictMarkers: Boolean(e.hasConflictMarkers),
          resolved: true,
          savedAt: Date.now(),
        });
      }
    }
  }
  return out;
}

function stateBadgeMeta(state: FolderMergeState): {
  labelKey: Parameters<ReturnType<typeof useT>>[0];
  badgeClass: string;
  isConflict: boolean;
} {
  switch (state) {
    case "unchanged":
      return {
        labelKey: "folderMerge.state.unchanged",
        badgeClass: "border-bc-border bg-bc-bg text-bc-text-muted",
        isConflict: false,
      };
    case "left-changed":
      return {
        labelKey: "folderMerge.state.leftChanged",
        badgeClass: "border-bc-blue/40 bg-bc-blue/10 text-bc-blue",
        isConflict: false,
      };
    case "right-changed":
      return {
        labelKey: "folderMerge.state.rightChanged",
        badgeClass: "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
        isConflict: false,
      };
    case "both-same":
      return {
        labelKey: "folderMerge.state.bothSame",
        badgeClass: "border-bc-equal/40 bg-bc-equal/10 text-bc-equal",
        isConflict: false,
      };
    case "mergeable":
      return {
        labelKey: "folderMerge.state.mergeable",
        badgeClass: "border-bc-accent/40 bg-bc-accent/10 text-bc-accent",
        isConflict: false,
      };
    case "conflict":
      return {
        labelKey: "folderMerge.state.conflict",
        badgeClass: "border-red-500/40 bg-red-500/10 text-red-600 dark:text-red-400",
        isConflict: true,
      };
    case "left-added":
      return {
        labelKey: "folderMerge.state.leftAdded",
        badgeClass: "border-bc-blue/40 bg-bc-blue/10 text-bc-blue",
        isConflict: false,
      };
    case "right-added":
      return {
        labelKey: "folderMerge.state.rightAdded",
        badgeClass: "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
        isConflict: false,
      };
    case "both-added":
      return {
        labelKey: "folderMerge.state.bothAdded",
        badgeClass: "border-bc-equal/40 bg-bc-equal/10 text-bc-equal",
        isConflict: false,
      };
    case "left-deleted":
      return {
        labelKey: "folderMerge.state.leftDeleted",
        badgeClass: "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400",
        isConflict: false,
      };
    case "right-deleted":
      return {
        labelKey: "folderMerge.state.rightDeleted",
        badgeClass: "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400",
        isConflict: false,
      };
    case "both-deleted":
      return {
        labelKey: "folderMerge.state.bothDeleted",
        badgeClass: "border-bc-border bg-bc-bg text-bc-text-muted",
        isConflict: false,
      };
    case "delete-modify":
      return {
        labelKey: "folderMerge.state.deleteModify",
        badgeClass: "border-red-500/40 bg-red-500/10 text-red-600 dark:text-red-400",
        isConflict: true,
      };
    case "type-conflict":
      return {
        labelKey: "folderMerge.state.typeConflict",
        badgeClass: "border-red-500/40 bg-red-500/10 text-red-600 dark:text-red-400",
        isConflict: true,
      };
  }
}

function StateIcon({ state }: { state: FolderMergeState }) {
  switch (state) {
    case "conflict":
    case "delete-modify":
    case "type-conflict":
      return <AlertTriangle size={13} className="shrink-0 text-red-500" />;
    case "mergeable":
      return <GitMerge size={13} className="shrink-0 text-bc-accent" />;
    case "left-changed":
    case "left-added":
      return <ArrowRight size={13} className="shrink-0 text-bc-blue" />;
    case "right-changed":
    case "right-added":
      return <ArrowLeft size={13} className="shrink-0 text-emerald-600 dark:text-emerald-400" />;
    case "left-deleted":
    case "right-deleted":
    case "both-deleted":
      return <Trash2 size={13} className="shrink-0 text-amber-500" />;
    case "both-same":
    case "both-added":
      return <CheckCircle2 size={13} className="shrink-0 text-bc-equal" />;
    case "unchanged":
      return <Minus size={13} className="shrink-0 text-bc-text-muted/60" />;
  }
}

function resolutionLabel(
  res: FolderMergeResolution,
  tr: ReturnType<typeof useT>
): string {
  switch (res) {
    case "unresolved":
      return tr("folderMerge.resolution.unresolved");
    case "take-left":
      return tr("folderMerge.resolution.takeLeft");
    case "take-base":
      return tr("folderMerge.resolution.takeBase");
    case "take-right":
      return tr("folderMerge.resolution.takeRight");
    case "delete":
      return tr("folderMerge.resolution.delete");
    case "merge-content":
      return tr("folderMerge.resolution.mergeContent");
  }
}

function triggerDownload(filename: string, data: string | Uint8Array, mime: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const blobPart: BlobPart =
    typeof data === "string"
      ? data
      : new Uint8Array(data).buffer;
  const blob = new Blob([blobPart], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function FolderMergeView({ session, onUpdateSession, onOpen }: ViewProps) {
  const tr = useT();
  const initialLeft = session.inputs.left?.path;
  const initialBase = session.inputs.base?.path;
  const initialRight = session.inputs.right?.path;
  const initialOutput = session.inputs.output?.path;

  const [leftPath, setLeftPath] = useState(() => aliveOrEmpty(initialLeft));
  const [basePath, setBasePath] = useState(() => aliveOrEmpty(initialBase));
  const [rightPath, setRightPath] = useState(() => aliveOrEmpty(initialRight));
  const [outputPath, setOutputPath] = useState(() => aliveOrEmpty(initialOutput));
  const [unrestorable, setUnrestorable] = useState(() =>
    deadDisplayNames([initialLeft, initialBase, initialRight, initialOutput])
  );

  const rawOpts = (session.options ?? {}) as Record<string, unknown>;
  const [outputMode, setOutputMode] = useState<FolderMergeOutputMode>(() =>
    rawOpts.outputMode === "left" || rawOpts.outputMode === "right" ? rawOpts.outputMode : "separate"
  );
  const defaultEmptyDirsSetting = useSettingsStore((s) =>
    s.get<boolean>("fileOps.syncEmptyDirs", "folder-merge")
  );
  const defaultDeleteMode = useSettingsStore((s) => s.get<string>("fileOps.deleteMode"));
  const defaultPreserveTimestamps = useSettingsStore((s) =>
    s.get<boolean>("fileOps.preserveTimestamps", "folder-merge")
  );
  const defaultPreservePermissions = useSettingsStore((s) =>
    s.get<boolean>("fileOps.preservePermissions", "folder-merge")
  );

  const [includeEmptyDirs, setIncludeEmptyDirs] = useState<boolean>(() =>
    typeof rawOpts.includeEmptyDirs === "boolean" ? rawOpts.includeEmptyDirs : defaultEmptyDirsSetting
  );
  const [mirrorOutput, setMirrorOutput] = useState<boolean>(() => Boolean(rawOpts.mirrorOutput));
  const [writeWithConflicts, setWriteWithConflicts] = useState<boolean>(() =>
    Boolean(rawOpts.writeWithConflicts)
  );
  const [filter, setFilter] = useState<FolderMergeFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [showCriteriaModal, setShowCriteriaModal] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [diffModalEntry, setDiffModalEntry] = useState<FolderMergeEntry | null>(null);
  const [bulkConfirmAction, setBulkConfirmAction] = useState<
    "take-left-conflicts" | "take-right-conflicts" | "reset" | null
  >(null);

  const [scanning, setScanning] = useState(false);
  const [busyExec, setBusyExec] = useState(false);
  const [execProgress, setExecProgress] = useState<FolderMergeExecutionProgress | null>(null);
  const [plan, setPlan] = useState<FolderMergePlan | null>(null);
  const [lastExecResult, setLastExecResult] = useState<FolderMergeExecutionResult | null>(null);
  const [activeBottomTab, setActiveBottomTab] = useState<"report" | "log" | "history">("report");

  const sessionCriteria = useMemo(
    () => (rawOpts.criteria ? sanitizeFolderCriteria(rawOpts.criteria) : null),
    [rawOpts.criteria]
  );
  const effectiveCriteria: FolderCriteria = useMemo(
    () => sessionCriteria ?? DEFAULT_FOLDER_CRITERIA,
    [sessionCriteria]
  );

  const persistedResolutionsRef = useRef<Map<string, PersistedFolderMergeResolution>>(
    sanitizePersistedResolutions(rawOpts.folderMergeResolutions, session.id)
  );

  const scanAbortRef = useRef<AbortController | null>(null);
  const execAbortRef = useRef<AbortController | null>(null);
  const undoJournalRef = useRef<UndoJournal>(new UndoJournal());
  const [journalVersion, setJournalVersion] = useState(0);
  const logBufferRef = useRef<FolderLogBuffer>(new FolderLogBuffer());
  const [logVersion, setLogVersion] = useState(0);

  const pushLog = useCallback(
    (entry: Omit<LogEntry, "id" | "at">) => {
      logBufferRef.current.push(entry);
      setLogVersion((v) => v + 1);
    },
    []
  );

  const recoveryRef = useRef<{
    retry?: () => void | Promise<void>;
    reload?: () => void | Promise<void>;
    repick?: () => void | Promise<void>;
  }>({});

  const { error, setError, setStatusMsg, reportSyncOutcome } = useSessionFeedback({
    sessionId: session.id,
    category: "merge",
    operation: "folder.merge",
    onRetry: () => recoveryRef.current.retry?.(),
    onReload: () => recoveryRef.current.reload?.(),
    onRepick: () => recoveryRef.current.repick?.(),
  });

  const sessionOptionsRef = useRef<Record<string, unknown> | undefined>(session.options);
  sessionOptionsRef.current = session.options;
  const patchMergeOptions = useCallback(
    (patch: Record<string, unknown>) => {
      const merged = { ...(sessionOptionsRef.current ?? {}), ...patch };
      sessionOptionsRef.current = merged;
      onUpdateSession({ options: merged });
    },
    [onUpdateSession]
  );

  const updateSlotPath = useCallback(
    (slot: "left" | "base" | "right" | "output", p: string) => {
      if (slot === "left") setLeftPath(p);
      else if (slot === "base") setBasePath(p);
      else if (slot === "right") setRightPath(p);
      else setOutputPath(p);

      setLastExecResult(null);
      const nextInputs = { ...session.inputs };
      if (p) {
        nextInputs[slot] = makeSessionInput(slot, p, displayName(p), "folder");
      } else {
        delete nextInputs[slot];
      }
      onUpdateSession({ inputs: nextInputs });
    },
    [onUpdateSession, session.inputs]
  );

  const applyChildMergeSaves = useCallback(
    (targetPlan: FolderMergePlan): FolderMergePlan => {
      const updates = consumeChildMergeResults(session.id);
      if (updates.length === 0) return targetPlan;
      let nextPlan = targetPlan;
      for (const upd of updates) {
        if (!upd.resolved) continue;
        nextPlan = applyMergeResolution(nextPlan, upd.relPath, "merge-content", {
          mergedText: upd.mergedText,
          mergedEncoding: upd.encoding,
          mergedBom: upd.bom,
          mergedLineEnding: upd.lineEnding,
          mergedFinalNewline: upd.finalNewline,
          hasConflictMarkers: upd.hasConflictMarkers,
        });
        persistedResolutionsRef.current.set(upd.relPath, {
          resolution: "merge-content",
          identityHash: upd.identityHash,
          mergedText: upd.mergedText,
          mergedEncoding: upd.encoding,
          mergedBom: upd.bom,
          mergedLineEnding: upd.lineEnding,
          mergedFinalNewline: upd.finalNewline,
          hasConflictMarkers: upd.hasConflictMarkers,
        });
      }
      patchMergeOptions({
        folderMergeResolutions: serializePersistedResolutions(nextPlan.entries, session.id),
      });
      setStatusMsg(
        `Applied ${updates.length} content merge resolution(s) from Text Merge.`
      );
      return nextPlan;
    },
    [patchMergeOptions, session.id, setStatusMsg]
  );

  const runScan = useCallback(async () => {
    if (!leftPath || !basePath || !rightPath) {
      setPlan(null);
      return;
    }
    scanAbortRef.current?.abort();
    const ctrl = new AbortController();
    scanAbortRef.current = ctrl;
    setScanning(true);
    setError(null);
    try {
      const scanned = await scanAndBuildFolderMergePlan(leftPath, basePath, rightPath, {
        criteria: effectiveCriteria,
        includeEmptyDirs,
        includeHidden: Boolean(rawOpts.includeHidden),
        respectGitignore: rawOpts.respectGitignore !== false,
        persistedResolutions: persistedResolutionsRef.current,
        signal: ctrl.signal,
      });
      if (ctrl.signal.aborted) return;
      const mergedPlan = applyChildMergeSaves(scanned);
      setPlan(mergedPlan);
      pushLog({
        level: "info",
        scope: "scan",
        message: `Scanned 3-way merge: ${mergedPlan.actionableCount} item(s), ${mergedPlan.unresolvedCount} unresolved.`,
      });
    } catch (err) {
      if (ctrl.signal.aborted || (isFsError(err) && err.code === "ECANCELED")) return;
      setError(err, {
        operation: "folder.merge.scan",
        category: "scan",
        onRetry: () => void runScan(),
      });
    } finally {
      if (scanAbortRef.current === ctrl) {
        scanAbortRef.current = null;
        setScanning(false);
      }
    }
  }, [
    applyChildMergeSaves,
    basePath,
    effectiveCriteria,
    includeEmptyDirs,
    leftPath,
    pushLog,
    rawOpts.includeHidden,
    rawOpts.respectGitignore,
    rightPath,
    setError,
  ]);

  useEffect(() => {
    if (leftPath && basePath && rightPath) {
      void runScan();
    }
    return () => {
      scanAbortRef.current?.abort();
    };
  }, [runScan, leftPath, basePath, rightPath]);

  // Apply any child TextMergeView resolution if plan already exists when tab re-activates
  useEffect(() => {
    if (!plan) return;
    const updated = applyChildMergeSaves(plan);
    if (updated !== plan) setPlan(updated);
  }, [applyChildMergeSaves, plan]);

  const handleRefresh = useCallback(async () => {
    setScanning(true);
    try {
      await Promise.all(
        [leftPath, basePath, rightPath].filter(Boolean).map((p) => reloadFromDisk(p))
      );
    } finally {
      setScanning(false);
    }
    await runScan();
  }, [basePath, leftPath, rightPath, runScan]);

  const handleRepickMissing = useCallback(async () => {
    if (!leftPath) {
      const p = await pickFolder("Select Left Folder");
      if (p) updateSlotPath("left", p);
    }
    if (!basePath) {
      const p = await pickFolder("Select Base Folder");
      if (p) updateSlotPath("base", p);
    }
    if (!rightPath) {
      const p = await pickFolder("Select Right Folder");
      if (p) updateSlotPath("right", p);
    }
    if (outputMode === "separate" && !outputPath) {
      const p = await pickFolder("Select Output Folder");
      if (p) updateSlotPath("output", p);
    }
    setUnrestorable([]);
  }, [basePath, leftPath, outputMode, outputPath, rightPath, updateSlotPath]);

  recoveryRef.current = {
    retry: () => runScan(),
    reload: () => handleRefresh(),
    repick: handleRepickMissing,
  };

  const commitPlanUpdate = useCallback(
    (nextPlan: FolderMergePlan) => {
      setPlan(nextPlan);
      const nextPersisted = new Map<string, PersistedFolderMergeResolution>();
      for (const e of nextPlan.entries) {
        if (e.isContainerDir) continue;
        if (e.resolution !== e.defaultResolution || e.resolution === "merge-content") {
          nextPersisted.set(e.path, {
            resolution: e.resolution,
            identityHash: e.identityHash,
            ...(e.mergedText !== undefined ? { mergedText: e.mergedText } : {}),
            ...(e.mergedEncoding !== undefined ? { mergedEncoding: e.mergedEncoding } : {}),
            ...(e.mergedBom !== undefined ? { mergedBom: e.mergedBom } : {}),
            ...(e.mergedLineEnding !== undefined ? { mergedLineEnding: e.mergedLineEnding } : {}),
            ...(e.mergedFinalNewline !== undefined ? { mergedFinalNewline: e.mergedFinalNewline } : {}),
            ...(e.hasConflictMarkers !== undefined ? { hasConflictMarkers: e.hasConflictMarkers } : {}),
          });
        }
      }
      persistedResolutionsRef.current = nextPersisted;
      patchMergeOptions({
        folderMergeResolutions: serializePersistedResolutions(nextPlan.entries, session.id),
      });
    },
    [patchMergeOptions, session.id]
  );

  const handleSetResolution = useCallback(
    (entry: FolderMergeEntry, resolution: FolderMergeResolution) => {
      if (!plan) return;
      const next = applyMergeResolution(plan, entry.path, resolution);
      commitPlanUpdate(next);
    },
    [commitPlanUpdate, plan]
  );

  const handleBulkAction = useCallback(
    (action: "auto-merge-safe" | "take-left-conflicts" | "take-right-conflicts" | "reset") => {
      if (!plan) return;
      const next = applyBulkMergeAction(plan, action);
      commitPlanUpdate(next);
      setBulkConfirmAction(null);
      setStatusMsg(
        action === "auto-merge-safe"
          ? "Auto-merged safe items."
          : action === "take-left-conflicts"
            ? "Resolved conflicts with Left."
            : action === "take-right-conflicts"
              ? "Resolved conflicts with Right."
              : "Reset all merge resolutions."
      );
    },
    [commitPlanUpdate, plan, setStatusMsg]
  );

  const handleOpenTextMerge = useCallback(
    (entry: FolderMergeEntry) => {
      if (!entry.contentMergeable || entry.kind !== "file") return;
      const emptyBaseName = entry.path.split("/").pop() || "file";
      const leftFilePath = entry.left
        ? joinFsPath(leftPath, entry.path)
        : storeFile(new File([""], `${emptyBaseName}.absent-left`));
      const rightFilePath = entry.right
        ? joinFsPath(rightPath, entry.path)
        : storeFile(new File([""], `${emptyBaseName}.absent-right`));
      const baseFilePath = entry.base
        ? joinFsPath(basePath, entry.path)
        : storeFile(new File([""], `${emptyBaseName}.empty-base`));

      const childDescriptor = createSession(
        {
          left: makeSessionInput("left", leftFilePath, `${displayName(leftPath)}/${entry.path}`, "file"),
          base: makeSessionInput("base", baseFilePath, `${displayName(basePath)}/${entry.path}`, "file"),
          right: makeSessionInput("right", rightFilePath, `${displayName(rightPath)}/${entry.path}`, "file"),
        },
        {
          view: "merge",
          title: `Merge: ${entry.path}`,
          readOnly: session.readOnly,
          options: {
            parentFolderMerge: {
              sessionId: session.id,
              relPath: entry.path,
              identityHash: entry.identityHash,
            },
          },
        }
      );
      onOpen(childDescriptor);
    },
    [basePath, leftPath, onOpen, rightPath, session.id, session.readOnly]
  );

  const effectiveOutputRoot = useMemo(() => {
    if (outputMode === "left") return leftPath;
    if (outputMode === "right") return rightPath;
    return outputPath;
  }, [leftPath, outputMode, outputPath, rightPath]);

  const outputValidationError = useMemo(() => {
    if (!leftPath || !basePath || !rightPath) return null;
    try {
      const resolvedRoot = resolveOutputRootForMode(
        outputMode,
        leftPath,
        basePath,
        rightPath,
        outputPath,
        effectiveCriteria.quick.caseSensitiveNames
      );
      if (isArchivePath(resolvedRoot) || isSnapshotPath(resolvedRoot)) {
        return "Output folder is read-only.";
      }
      const resolved = fsRegistry.resolve(resolvedRoot);
      if (!resolved.provider.capabilities.has("write")) {
        return `Output provider "${resolved.provider.label}" is read-only.`;
      }
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }, [basePath, effectiveCriteria.quick.caseSensitiveNames, leftPath, outputMode, outputPath, rightPath]);

  const canTrashOutput = useMemo(() => {
    if (!effectiveOutputRoot) return false;
    try {
      const { provider } = fsRegistry.resolve(effectiveOutputRoot);
      return provider.capabilities.has("move") || provider.capabilities.has("trash");
    } catch {
      return false;
    }
  }, [effectiveOutputRoot]);

  const filteredEntries = useMemo(() => {
    if (!plan) return [] as FolderMergeEntry[];
    return filterMergeEntries(plan.entries, filter, searchQuery);
  }, [filter, plan, searchQuery]);

  const unresolvedIndices = useMemo(() => {
    const out: number[] = [];
    for (let i = 0; i < filteredEntries.length; i++) {
      const e = filteredEntries[i];
      if (!e.isContainerDir && e.resolution === "unresolved") {
        out.push(i);
      }
    }
    return out;
  }, [filteredEntries]);

  // Virtualizer
  const listBodyRef = useRef<HTMLDivElement>(null);
  const [viewportHeight, setViewportHeight] = useState(400);
  const virtualTopRef = useRef(0);
  const [, setScrollTick] = useState(0);

  useLayoutEffect(() => {
    const el = listBodyRef.current;
    if (!el) return;
    const sync = () => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [filteredEntries.length]);

  const model = useMemo(
    () => new VirtualHeightModel(filteredEntries.length, ROW_HEIGHT),
    [filteredEntries.length]
  );
  const totalHeight = model.totalHeight();
  const scrollMetrics = computeScrollMetrics(totalHeight, viewportHeight);
  const clampedTop = Math.max(
    0,
    Math.min(Math.max(0, totalHeight - viewportHeight), virtualTopRef.current)
  );
  const range = model.getRange(clampedTop, viewportHeight, OVERSCAN);

  const scrollToIndex = useCallback(
    (index: number) => {
      if (index < 0 || index >= filteredEntries.length) return;
      const top = Math.max(0, index * ROW_HEIGHT - Math.floor(viewportHeight / 3));
      const maxTop = Math.max(0, model.totalHeight() - viewportHeight);
      const next = Math.min(maxTop, top);
      virtualTopRef.current = next;
      const el = listBodyRef.current;
      if (el) {
        el.scrollTop = virtualToDomScrollTop(next, computeScrollMetrics(model.totalHeight(), viewportHeight));
      }
      setScrollTick((t) => t + 1);
    },
    [filteredEntries.length, model, viewportHeight]
  );

  const jumpUnresolved = useCallback(
    (dir: 1 | -1) => {
      if (unresolvedIndices.length === 0) return;
      const curIdx = selectedPath ? filteredEntries.findIndex((e) => e.path === selectedPath) : -1;
      const targetIdx =
        dir === 1
          ? unresolvedIndices.find((idx) => idx > curIdx) ?? unresolvedIndices[0]
          : [...unresolvedIndices].reverse().find((idx) => idx < curIdx) ??
            unresolvedIndices[unresolvedIndices.length - 1];
      const target = filteredEntries[targetIdx];
      if (target) {
        setSelectedPath(target.path);
        scrollToIndex(targetIdx);
      }
    },
    [filteredEntries, scrollToIndex, selectedPath, unresolvedIndices]
  );

  const runExecution = useCallback(
    async (execOpts: {
      dryRun: boolean;
      toTrash: boolean;
      confirmPermanentDelete: boolean;
      confirmInPlace: boolean;
    }) => {
      if (!plan) return;
      if (!execOpts.dryRun) {
        try {
          assertSessionUnlocked(session.readOnly);
        } catch (err) {
          setError(err, { operation: "folder.merge.execute", category: "merge" });
          return;
        }
      }

      const controller = new AbortController();
      execAbortRef.current = controller;
      setBusyExec(true);
      setError(null);
      setExecProgress({
        phase: "preflight",
        completedItems: 0,
        totalItems: plan.actionableCount,
        bytesTransferred: 0,
        totalBytes: plan.bytesToWrite,
        currentPath: "",
        elapsedMs: 0,
      });

      try {
        // Stale-plan guard: re-scan quickly to check inputHash when executing real write
        let freshPlan: FolderMergePlan | undefined;
        if (!execOpts.dryRun) {
          freshPlan = await scanAndBuildFolderMergePlan(leftPath, basePath, rightPath, {
            criteria: effectiveCriteria,
            includeEmptyDirs,
            includeHidden: Boolean(rawOpts.includeHidden),
            respectGitignore: rawOpts.respectGitignore !== false,
            persistedResolutions: persistedResolutionsRef.current,
            signal: controller.signal,
          });
        }

        const outcome = await executeFolderMergePlan(plan, leftPath, basePath, rightPath, {
          outputMode,
          outputRoot: effectiveOutputRoot,
          criteria: effectiveCriteria,
          caseSensitive: effectiveCriteria.quick.caseSensitiveNames,
          locked: Boolean(session.readOnly),
          confirmPreviewed: !execOpts.dryRun,
          confirmInPlace: execOpts.confirmInPlace,
          createBackupSnapshot: true,
          dryRun: execOpts.dryRun,
          writeWithConflicts,
          writeConflictManifest: writeWithConflicts,
          mirrorOutput,
          toTrash: execOpts.toTrash,
          confirmPermanentDelete: execOpts.confirmPermanentDelete,
          currentPlan: freshPlan,
          preserveTimestamps: defaultPreserveTimestamps,
          preservePermissions: defaultPreservePermissions,
          journal: execOpts.dryRun ? undefined : undoJournalRef.current,
          signal: controller.signal,
          onProgress: (p) => setExecProgress(p),
        });

        setLastExecResult(outcome);
        setJournalVersion((v) => v + 1);
        setActiveBottomTab("report");
        useLayoutStore
          .getState()
          .setRegionState("folder-merge", "bottomPanel", { visible: true, collapsed: false }, session.id);

        const summaryText = `${outcome.dryRun ? "Dry run" : "Merge"} complete: copied ${outcome.executed.copied}, merged ${outcome.executed.mergedText}, markers ${outcome.executed.conflictMarkers}, deleted ${outcome.executed.deleted}, failed ${outcome.executed.failed}`;
        pushLog({
          level: outcome.failedItems.length > 0 ? "warn" : "info",
          scope: "sync",
          message: summaryText,
        });
        reportSyncOutcome({
          summary: summaryText,
          errors: outcome.failedItems.map((f) => `${f.path}: ${f.error?.message ?? "Merge error"}`),
          onRetry: () => void runExecution(execOpts),
        });

        if (!execOpts.dryRun) {
          await runScan();
        }
      } catch (err) {
        if (err instanceof FolderMergeStalePlanError) {
          setError(err, {
            operation: "folder.merge.execute",
            category: "merge",
            onRetry: () => void runScan(),
          });
        } else {
          setError(err, {
            operation: "folder.merge.execute",
            category: "merge",
            onRetry: () => void runExecution(execOpts),
          });
        }
        pushLog({
          level: "error",
          scope: "sync",
          message: isFsError(err) ? `${err.code}: ${err.message}` : String(err),
        });
      } finally {
        execAbortRef.current = null;
        setExecProgress(null);
        setBusyExec(false);
      }
    },
    [
      basePath,
      defaultPreservePermissions,
      defaultPreserveTimestamps,
      effectiveCriteria,
      effectiveOutputRoot,
      includeEmptyDirs,
      leftPath,
      mirrorOutput,
      outputMode,
      plan,
      pushLog,
      rawOpts.includeHidden,
      rawOpts.respectGitignore,
      reportSyncOutcome,
      rightPath,
      runScan,
      session.id,
      session.readOnly,
      setError,
      writeWithConflicts,
    ]
  );

  const handleUndo = useCallback(
    async (opts?: { batchId?: string; entryId?: string }) => {
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (err) {
        setError(err, { operation: "folder.merge.undo", category: "merge" });
        return;
      }
      setBusyExec(true);
      try {
        const outcome = await undoJournalBatch(undoJournalRef.current, {
          batchId: opts?.batchId,
          entryId: opts?.entryId,
          locked: Boolean(session.readOnly),
          roots: [leftPath, basePath, rightPath, effectiveOutputRoot].filter(Boolean),
          caseSensitive: effectiveCriteria.quick.caseSensitiveNames,
        });
        setJournalVersion((v) => v + 1);
        if (outcome) {
          const msg = outcome.completed
            ? `Undid ${outcome.undone.length} merge operation(s).`
            : `Partial undo: ${outcome.undone.length} reversed, ${outcome.remaining.length} remaining.`;
          setStatusMsg(msg);
          pushLog({
            level: outcome.completed ? "info" : "warn",
            scope: "sync",
            message: msg,
          });
          await runScan();
        }
      } catch (err) {
        setError(err, { operation: "folder.merge.undo", category: "merge" });
      } finally {
        setBusyExec(false);
      }
    },
    [
      basePath,
      effectiveCriteria.quick.caseSensitiveNames,
      effectiveOutputRoot,
      leftPath,
      pushLog,
      rightPath,
      runScan,
      session.readOnly,
      setError,
      setStatusMsg,
    ]
  );

  const handleExportReport = useCallback(
    (format: FolderMergeReportFormat) => {
      if (!plan) return;
      const data = buildFolderMergeReportData({
        plan,
        result: lastExecResult,
        leftRoot: leftPath,
        baseRoot: basePath,
        rightRoot: rightPath,
        outputRoot: effectiveOutputRoot || "",
        outputMode,
      });
      const content = renderFolderMergeReport(data, format);
      const ext = format === "text" ? "txt" : format;
      const mime =
        format === "html"
          ? "text/html;charset=utf-8"
          : format === "json"
            ? "application/json;charset=utf-8"
            : "text/plain;charset=utf-8";
      triggerDownload(`folder-merge-report.${ext}`, content, mime);
      setStatusMsg(`Exported folder merge report (${format.toUpperCase()}).`);
    },
    [basePath, effectiveOutputRoot, lastExecResult, leftPath, outputMode, plan, rightPath, setStatusMsg]
  );

  const canExecute =
    Boolean(plan) &&
    !outputValidationError &&
    !session.readOnly &&
    !busyExec &&
    !scanning &&
    (plan!.unresolvedCount === 0 || writeWithConflicts);

  const requestExecute = useCallback(() => {
    if (!canExecute) return;
    setConfirmOpen(true);
  }, [canExecute]);

  const canUndo = useMemo(() => {
    void journalVersion;
    return undoJournalRef.current.canUndo();
  }, [journalVersion]);

  useCommandHandlers(
    {
      "folderMerge.run": {
        enabled: () => {
          if (session.readOnly) return "commands.reason.readOnly";
          if (outputValidationError) return outputValidationError;
          if (!plan || busyExec || scanning) return "commands.reason.jobRunning";
          if (plan.unresolvedCount > 0 && !writeWithConflicts) {
            return "Resolve conflicts before merging";
          }
          return true;
        },
        run: requestExecute,
      },
      "folderMerge.dryRun": {
        enabled: () => (!plan || busyExec || scanning || Boolean(outputValidationError) ? "commands.reason.jobRunning" : true),
        run: () =>
          void runExecution({
            dryRun: true,
            toTrash: defaultDeleteMode !== "permanent",
            confirmPermanentDelete: false,
            confirmInPlace: true,
          }),
      },
      "folderMerge.nextConflict": {
        run: () => jumpUnresolved(1),
      },
      "folderMerge.prevConflict": {
        run: () => jumpUnresolved(-1),
      },
      "folderMerge.undo": {
        enabled: () => {
          if (session.readOnly) return "commands.reason.readOnly";
          if (!canUndo) return "commands.reason.noChanges";
          return true;
        },
        run: () => void handleUndo(),
      },
    },
    { view: "folder-merge" }
  );

  const counts = plan?.counts ?? emptyMergeStateCounts();
  const conflictTotal = counts.conflict + counts["delete-modify"] + counts["type-conflict"];
  const unresolvedCount = plan?.unresolvedCount ?? 0;

  const logEntries = useMemo(() => {
    void logVersion;
    return logBufferRef.current.toArray();
  }, [logVersion]);

  const journalBatches = useMemo(() => {
    void journalVersion;
    return [...undoJournalRef.current.listBatches()];
  }, [journalVersion]);

  const bottomPanelConfig: PanelSlotConfig = useMemo(
    () => ({
      title: tr("folderMerge.report.title"),
      activeTabId: activeBottomTab,
      onTabChange: (id) => {
        if (id === "report" || id === "log" || id === "history") {
          setActiveBottomTab(id);
        }
      },
      tabs: [
        {
          id: "report",
          label: tr("folderMerge.report.tab"),
          badge: lastExecResult?.failedItems.length ? lastExecResult.failedItems.length : undefined,
          content: (
            <div data-testid="folder-merge-report-panel" className="flex h-full flex-col overflow-auto p-3 text-xs">
              {plan && (
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-bc-text-muted">
                    <span>Unchanged: {counts.unchanged}</span>
                    <span>Left: {counts["left-changed"] + counts["left-added"] + counts["left-deleted"]}</span>
                    <span>Right: {counts["right-changed"] + counts["right-added"] + counts["right-deleted"]}</span>
                    <span>Mergeable: {counts.mergeable}</span>
                    <span className={clsx(unresolvedCount > 0 ? "text-red-500 font-semibold" : "text-bc-equal")}>
                      Unresolved: {unresolvedCount}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {lastExecResult?.backupSnapshot && (
                      <button
                        type="button"
                        onClick={() =>
                          triggerDownload(
                            "pre-merge-backup.diverge-snap.json.gz",
                            lastExecResult.backupSnapshot!.bytes,
                            "application/gzip"
                          )
                        }
                        data-testid="folder-merge-download-backup"
                        className="inline-flex items-center gap-1 rounded border border-bc-border px-2 py-1 hover:bg-bc-border/40"
                      >
                        <Download size={12} /> Backup Snapshot
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleExportReport("html")}
                      data-testid="folder-merge-export-html"
                      className="inline-flex items-center gap-1 rounded border border-bc-border px-2 py-1 hover:bg-bc-border/40"
                    >
                      <Download size={12} /> HTML
                    </button>
                    <button
                      type="button"
                      onClick={() => handleExportReport("text")}
                      data-testid="folder-merge-export-text"
                      className="inline-flex items-center gap-1 rounded border border-bc-border px-2 py-1 hover:bg-bc-border/40"
                    >
                      <Download size={12} /> Text
                    </button>
                    <button
                      type="button"
                      onClick={() => handleExportReport("json")}
                      data-testid="folder-merge-export-json"
                      className="inline-flex items-center gap-1 rounded border border-bc-border px-2 py-1 hover:bg-bc-border/40"
                    >
                      <Download size={12} /> JSON
                    </button>
                  </div>
                </div>
              )}

              {lastExecResult ? (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    {lastExecResult.failedItems.length > 0 || lastExecResult.cancelled ? (
                      <AlertTriangle size={15} className="text-amber-500" />
                    ) : (
                      <CheckCircle2 size={15} className="text-bc-equal" />
                    )}
                    <span className="font-semibold">
                      {lastExecResult.dryRun ? "Dry Run Complete" : "Merge Complete"}
                    </span>
                    <span className="font-mono text-bc-text-muted">
                      Copied {lastExecResult.executed.copied} · Merged {lastExecResult.executed.mergedText} · Markers{" "}
                      {lastExecResult.executed.conflictMarkers} · Deleted {lastExecResult.executed.deleted} ·{" "}
                      {formatBytes(lastExecResult.bytesTransferred)} · {(lastExecResult.elapsedMs / 1000).toFixed(2)}s
                    </span>
                  </div>
                  <div className="truncate font-mono text-[11px] text-bc-text-muted">
                    Output ({lastExecResult.outputMode}): {lastExecResult.outputRoot}
                  </div>
                  {lastExecResult.skippedConflicts.length > 0 && (
                    <div className="rounded border border-amber-500/40 bg-amber-500/10 p-2 text-[11px]">
                      Skipped {lastExecResult.skippedConflicts.length} unresolved binary/structural conflict(s):{" "}
                      {lastExecResult.skippedConflicts.map((s) => s.path).join(", ")}
                    </div>
                  )}
                  {lastExecResult.failedItems.length > 0 && (
                    <div className="rounded border border-red-500/40 bg-red-500/5 p-2 text-[11px]">
                      <div className="font-semibold text-red-600 dark:text-red-400">
                        Failed ({lastExecResult.failedItems.length}):
                      </div>
                      <ul className="mt-1 space-y-0.5 font-mono">
                        {lastExecResult.failedItems.map((f) => (
                          <li key={f.path}>
                            {f.path}: {f.error?.code} — {f.error?.message}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              ) : (
                <div className="text-bc-text-muted">
                  Run Dry Run or Merge Now to inspect output summary and audit report.
                </div>
              )}
            </div>
          ),
        },
        {
          id: "log",
          label: "Log",
          badge: logEntries.filter((e) => e.level === "error").length || undefined,
          content: (
            <FolderLogPanel
              entries={logEntries}
              droppedCount={logBufferRef.current.dropped}
              onClear={() => {
                logBufferRef.current.clear();
                setLogVersion((v) => v + 1);
              }}
              onSelectPath={(p) => setSelectedPath(p)}
            />
          ),
        },
        {
          id: "history",
          label: "History",
          badge: journalBatches.filter((b) => !b.undone).length || undefined,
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
      counts,
      handleExportReport,
      handleUndo,
      journalBatches,
      lastExecResult,
      logEntries,
      plan,
      session.readOnly,
      tr,
      unresolvedCount,
    ]
  );

  return (
    <ComparisonShell
      type="folder-merge"
      sessionId={session.id}
      leftPath={leftPath}
      basePath={basePath}
      rightPath={rightPath}
      onLeftPathChange={(p) => updateSlotPath("left", p)}
      onBasePathChange={(p) => updateSlotPath("base", p)}
      onRightPathChange={(p) => updateSlotPath("right", p)}
      onRefresh={() => void handleRefresh()}
      loading={scanning || busyExec}
      readOnly={session.readOnly}
      bottomPanel={bottomPanelConfig}
      toolbar={
        <>
          <ToolButton
            title={tr("folderMerge.action.prevConflict")}
            onClick={() => jumpUnresolved(-1)}
            disabled={unresolvedIndices.length === 0}
            data-testid="folder-merge-prev-conflict"
          >
            <ChevronUp size={15} />
          </ToolButton>
          <ToolButton
            title={tr("folderMerge.action.nextConflict")}
            onClick={() => jumpUnresolved(1)}
            disabled={unresolvedIndices.length === 0}
            data-testid="folder-merge-next-conflict"
          >
            <ChevronDown size={15} />
          </ToolButton>
          <span
            data-testid="folder-merge-unresolved-badge"
            className={clsx(
              "rounded px-1.5 py-0.5 text-xs font-medium tabular-nums",
              unresolvedCount > 0
                ? "bg-red-500/15 text-red-600 dark:text-red-400"
                : "bg-bc-equal/15 text-bc-equal"
            )}
          >
            {unresolvedCount > 0
              ? `${unresolvedCount} unresolved`
              : plan
                ? "All resolved"
                : "Ready"}
          </span>

          <ToolSeparator />

          <ToolButton
            title={tr("folderMerge.action.autoMergeSafe")}
            onClick={() => handleBulkAction("auto-merge-safe")}
            disabled={!plan || busyExec}
            data-testid="folder-merge-auto-safe"
          >
            <Sparkles size={14} /> {tr("folderMerge.action.autoMergeSafe")}
          </ToolButton>
          <ToolButton
            title={tr("folderMerge.action.takeLeftConflicts")}
            onClick={() => setBulkConfirmAction("take-left-conflicts")}
            disabled={!plan || unresolvedCount === 0 || busyExec}
            data-testid="folder-merge-all-left"
          >
            All Conflicts → L
          </ToolButton>
          <ToolButton
            title={tr("folderMerge.action.takeRightConflicts")}
            onClick={() => setBulkConfirmAction("take-right-conflicts")}
            disabled={!plan || unresolvedCount === 0 || busyExec}
            data-testid="folder-merge-all-right"
          >
            All Conflicts → R
          </ToolButton>
          <ToolButton
            title={tr("folderMerge.action.reset")}
            onClick={() => setBulkConfirmAction("reset")}
            disabled={!plan || busyExec}
            data-testid="folder-merge-reset"
          >
            <RotateCcw size={13} /> Reset
          </ToolButton>

          <ToolSeparator />

          <select
            aria-label="Filter merge entries"
            data-testid="folder-merge-filter-select"
            value={filter}
            onChange={(e) => setFilter(e.target.value as FolderMergeFilter)}
            className="rounded border border-bc-border bg-bc-bg px-2 py-1 text-xs text-bc-text"
          >
            <option value="all">{tr("folderMerge.filter.all")}</option>
            <option value="conflicts">{tr("folderMerge.filter.conflicts")}</option>
            <option value="changes">{tr("folderMerge.filter.changes")}</option>
            <option value="left-changes">{tr("folderMerge.filter.leftChanges")}</option>
            <option value="right-changes">{tr("folderMerge.filter.rightChanges")}</option>
            <option value="mergeable">{tr("folderMerge.filter.mergeable")}</option>
            <option value="unchanged">{tr("folderMerge.filter.unchanged")}</option>
          </select>

          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter path…"
            aria-label="Filter merge entries by path"
            data-testid="folder-merge-search"
            className="w-36 rounded border border-bc-border bg-bc-bg px-2 py-1 text-xs outline-none focus:border-bc-blue"
          />

          <ToolButton
            title="Folder comparison criteria"
            onClick={() => setShowCriteriaModal(true)}
          >
            <SlidersHorizontal size={14} /> Criteria
          </ToolButton>

          <ToolSeparator />

          <ToolButton
            title="Simulate merge without writing"
            onClick={() =>
              void runExecution({
                dryRun: true,
                toTrash: defaultDeleteMode !== "permanent",
                confirmPermanentDelete: false,
                confirmInPlace: true,
              })
            }
            disabled={!plan || Boolean(outputValidationError) || busyExec || scanning}
            data-testid="folder-merge-dry-run"
          >
            <ShieldCheck size={14} /> {tr("sync.action.dryRun")}
          </ToolButton>
          <ToolButton
            title={
              outputValidationError ??
              (unresolvedCount > 0 && !writeWithConflicts
                ? "Resolve all conflicts before writing output"
                : tr("folderMerge.action.execute"))
            }
            active={canExecute}
            onClick={requestExecute}
            disabled={!canExecute}
            data-testid="folder-merge-execute-btn"
          >
            <Play size={14} /> {tr("folderMerge.action.execute")}
          </ToolButton>
          <ToolButton
            title={tr("folderMerge.action.undo")}
            onClick={() => void handleUndo()}
            disabled={!canUndo || Boolean(session.readOnly) || busyExec}
            data-testid="folder-merge-undo-btn"
          >
            <RotateCcw size={14} /> {tr("folderMerge.action.undo")}
          </ToolButton>
        </>
      }
      footer={
        <div className="flex flex-wrap items-center gap-3 text-xs">
          {plan && (
            <>
              <span>Items: {plan.actionableCount}</span>
              <span>Mergeable: {counts.mergeable}</span>
              <span className={clsx(conflictTotal > 0 ? "text-red-500" : "")}>
                Conflicts: {conflictTotal}
              </span>
              <span className={clsx(unresolvedCount > 0 ? "text-red-500 font-semibold" : "text-bc-equal")}>
                Unresolved: {unresolvedCount}
              </span>
              <span>Write: {formatBytes(plan.bytesToWrite)}</span>
            </>
          )}
          {execProgress && (
            <span className="text-bc-blue font-mono">
              {execProgress.phase} ({execProgress.completedItems}/{execProgress.totalItems})
            </span>
          )}
          {error && (
            <span className="inline-flex items-center gap-1 text-red-500">
              <XCircle size={13} /> {error}
            </span>
          )}
        </div>
      }
    >
      <div data-testid="folder-merge-view" className="relative flex h-full flex-col overflow-hidden">
        <RestoreBanner
          names={unrestorable}
          sessionId={session.id}
          onRepick={() => void handleRepickMissing()}
        />

        {/* Output target configuration bar */}
        <div className="flex flex-wrap items-center gap-3 border-b border-bc-border bg-bc-panel/70 px-3 py-2 text-xs">
          <div className="flex items-center gap-1.5">
            <FolderGit2 size={14} className="text-bc-diff" />
            <span className="font-semibold text-bc-text">{tr("folderMerge.output.label")}:</span>
            <select
              aria-label="Output mode"
              data-testid="folder-merge-output-mode"
              value={outputMode}
              onChange={(e) => {
                const nextMode = e.target.value as FolderMergeOutputMode;
                setOutputMode(nextMode);
                patchMergeOptions({ outputMode: nextMode });
              }}
              className="rounded border border-bc-border bg-bc-bg px-2 py-1 text-xs text-bc-text"
            >
              <option value="separate">{tr("folderMerge.output.modeSeparate")}</option>
              <option value="left">{tr("folderMerge.output.modeLeft")}</option>
              <option value="right">{tr("folderMerge.output.modeRight")}</option>
            </select>
          </div>

          {outputMode === "separate" ? (
            <div className="min-w-[240px] flex-1">
              <PathPicker
                label={tr("folderMerge.output.target")}
                value={outputPath}
                onChange={(p) => updateSlotPath("output", p)}
                type="folder"
              />
            </div>
          ) : (
            <span className="truncate font-mono text-[11px] text-amber-700 dark:text-amber-300">
              Target: {effectiveOutputRoot || "(not selected)"} (in-place with backup snapshot)
            </span>
          )}

          <label className="inline-flex cursor-pointer items-center gap-1.5 text-bc-text">
            <input
              type="checkbox"
              checked={includeEmptyDirs}
              onChange={(e) => {
                const v = e.target.checked;
                setIncludeEmptyDirs(v);
                patchMergeOptions({ includeEmptyDirs: v });
              }}
              data-testid="folder-merge-empty-dirs"
            />
            <span>{tr("sync.action.emptyDirs")}</span>
          </label>

          <label className="inline-flex cursor-pointer items-center gap-1.5 text-bc-text">
            <input
              type="checkbox"
              checked={mirrorOutput}
              onChange={(e) => {
                const v = e.target.checked;
                setMirrorOutput(v);
                patchMergeOptions({ mirrorOutput: v });
              }}
              data-testid="folder-merge-mirror-output"
            />
            <span>{tr("folderMerge.option.mirrorOutput")}</span>
          </label>

          <label className="inline-flex cursor-pointer items-center gap-1.5 text-bc-text">
            <input
              type="checkbox"
              checked={writeWithConflicts}
              onChange={(e) => {
                const v = e.target.checked;
                setWriteWithConflicts(v);
                patchMergeOptions({ writeWithConflicts: v });
              }}
              data-testid="folder-merge-write-with-conflicts"
            />
            <span>{tr("folderMerge.option.writeWithConflicts")}</span>
          </label>

          {outputValidationError && (
            <span data-testid="folder-merge-output-error" className="text-red-500 font-medium">
              {outputValidationError}
            </span>
          )}
        </div>

        {/* Empty / loading state or virtualized merge grid */}
        {!leftPath || !basePath || !rightPath ? (
          <div
            data-testid="folder-merge-empty-state"
            className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-sm text-bc-text-muted"
          >
            <FolderGit2 size={32} className="text-bc-diff/70" />
            <p>{tr("folderMerge.emptyState")}</p>
          </div>
        ) : !plan && scanning ? (
          <div className="flex flex-1 items-center justify-center text-sm text-bc-text-muted">
            Scanning Left, Base, and Right folders…
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {/* Table header */}
            <div className="grid grid-cols-[minmax(220px,2fr)_72px_72px_72px_130px_145px_220px] items-center border-b border-bc-border bg-bc-panel/80 px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-bc-text-muted">
              <span>Path</span>
              <span className="text-right pr-2">Base</span>
              <span className="text-right pr-2">Left</span>
              <span className="text-right pr-2">Right</span>
              <span>State</span>
              <span>Resolution</span>
              <span className="text-right">Actions</span>
            </div>

            {/* Virtualized body */}
            <div
              ref={listBodyRef}
              role="grid"
              aria-label="Three-way folder merge entries"
              data-testid="folder-merge-grid"
              tabIndex={0}
              onKeyDown={(e) => {
                if (filteredEntries.length === 0) return;
                const curIdx = selectedPath
                  ? filteredEntries.findIndex((it) => it.path === selectedPath)
                  : -1;
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  const next = Math.min(filteredEntries.length - 1, curIdx + 1);
                  setSelectedPath(filteredEntries[next].path);
                  scrollToIndex(next);
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  const prev = Math.max(0, curIdx <= 0 ? 0 : curIdx - 1);
                  setSelectedPath(filteredEntries[prev].path);
                  scrollToIndex(prev);
                } else if (e.key === "Enter" && curIdx >= 0) {
                  setDiffModalEntry(filteredEntries[curIdx]);
                }
              }}
              onScroll={(e) => {
                const domTop = e.currentTarget.scrollTop;
                virtualTopRef.current = domToVirtualScrollTop(domTop, scrollMetrics);
                setScrollTick((t) => t + 1);
              }}
              className="min-h-0 flex-1 overflow-auto outline-none"
            >
              {filteredEntries.length === 0 ? (
                <div className="p-6 text-center text-xs text-bc-text-muted">
                  No entries match the current filter.
                </div>
              ) : (
                <div style={{ height: scrollMetrics.domHeight, position: "relative" }}>
                  {filteredEntries.slice(range.start, range.end).map((entry, offsetIdx) => {
                    const rowIdx = range.start + offsetIdx;
                    const top = rowIdx * ROW_HEIGHT;
                    const badge = stateBadgeMeta(entry.state);
                    const isUnresolved = !entry.isContainerDir && entry.resolution === "unresolved";
                    const isSelected = selectedPath === entry.path;
                    const validResolutions = getValidMergeResolutions(entry);

                    return (
                      <div
                        key={entry.path}
                        role="row"
                        data-testid={`folder-merge-row-${entry.path}`}
                        data-state={entry.state}
                        data-resolution={entry.resolution}
                        onClick={() => setSelectedPath(entry.path)}
                        style={{
                          position: "absolute",
                          top,
                          left: 0,
                          right: 0,
                          height: ROW_HEIGHT,
                        }}
                        className={clsx(
                          "grid grid-cols-[minmax(220px,2fr)_72px_72px_72px_130px_145px_220px] items-center border-b border-bc-border/40 px-3 text-xs transition-colors",
                          isSelected
                            ? "bg-bc-blue/15"
                            : isUnresolved || badge.isConflict
                              ? "bg-red-500/[0.06] hover:bg-red-500/10"
                              : "hover:bg-bc-panel/70"
                        )}
                      >
                        <div
                          className="flex min-w-0 items-center gap-1.5 pr-2"
                          style={{ paddingLeft: `${entry.depth * 12}px` }}
                          title={entry.why}
                        >
                          {entry.kind === "dir" ? (
                            <Folder size={13} className="shrink-0 text-amber-500" />
                          ) : (
                            <FileIcon size={13} className="shrink-0 text-bc-text-muted" />
                          )}
                          <span className="truncate font-mono text-[11px] text-bc-text">
                            {entry.path}
                          </span>
                        </div>

                        <span className="truncate pr-2 text-right font-mono text-[11px] text-bc-text-muted">
                          {entry.base ? (entry.base.kind === "dir" ? "DIR" : formatBytes(entry.base.size)) : "—"}
                        </span>
                        <span className="truncate pr-2 text-right font-mono text-[11px] text-bc-text-muted">
                          {entry.left ? (entry.left.kind === "dir" ? "DIR" : formatBytes(entry.left.size)) : "—"}
                        </span>
                        <span className="truncate pr-2 text-right font-mono text-[11px] text-bc-text-muted">
                          {entry.right ? (entry.right.kind === "dir" ? "DIR" : formatBytes(entry.right.size)) : "—"}
                        </span>

                        <div className="flex min-w-0 items-center gap-1 pr-2" title={entry.conflictReason ?? entry.why}>
                          <StateIcon state={entry.state} />
                          <span
                            className={clsx(
                              "truncate rounded border px-1.5 py-px text-[10px] font-medium",
                              badge.badgeClass
                            )}
                          >
                            {tr(badge.labelKey)}
                          </span>
                        </div>

                        <div className="pr-2">
                          {entry.isContainerDir ? (
                            <span className="text-[11px] text-bc-text-muted">Folder</span>
                          ) : (
                            <select
                              aria-label={`Resolution for ${entry.path}`}
                              data-testid={`folder-merge-res-${entry.path}`}
                              value={entry.resolution}
                              onChange={(e) =>
                                handleSetResolution(entry, e.target.value as FolderMergeResolution)
                              }
                              className={clsx(
                                "w-full rounded border bg-bc-bg px-1.5 py-0.5 text-[11px]",
                                isUnresolved
                                  ? "border-red-500/60 text-red-600 dark:text-red-400 font-medium"
                                  : "border-bc-border text-bc-text"
                              )}
                            >
                              {validResolutions.map((r) => (
                                <option key={r} value={r}>
                                  {resolutionLabel(r, tr)}
                                </option>
                              ))}
                            </select>
                          )}
                        </div>

                        <div className="flex items-center justify-end gap-1">
                          {!entry.isContainerDir && (
                            <>
                              <button
                                type="button"
                                disabled={!entry.left}
                                onClick={() => handleSetResolution(entry, "take-left")}
                                title={tr("folderMerge.resolution.takeLeft")}
                                className={clsx(
                                  "rounded border px-1.5 py-0.5 text-[10px] font-medium disabled:opacity-30",
                                  entry.resolution === "take-left"
                                    ? "border-bc-blue bg-bc-blue text-white"
                                    : "border-bc-border hover:bg-bc-border/40"
                                )}
                              >
                                L
                              </button>
                              <button
                                type="button"
                                disabled={!entry.base}
                                onClick={() => handleSetResolution(entry, "take-base")}
                                title={tr("folderMerge.resolution.takeBase")}
                                className={clsx(
                                  "rounded border px-1.5 py-0.5 text-[10px] font-medium disabled:opacity-30",
                                  entry.resolution === "take-base"
                                    ? "border-bc-text bg-bc-text text-bc-bg"
                                    : "border-bc-border hover:bg-bc-border/40"
                                )}
                              >
                                B
                              </button>
                              <button
                                type="button"
                                disabled={!entry.right}
                                onClick={() => handleSetResolution(entry, "take-right")}
                                title={tr("folderMerge.resolution.takeRight")}
                                className={clsx(
                                  "rounded border px-1.5 py-0.5 text-[10px] font-medium disabled:opacity-30",
                                  entry.resolution === "take-right"
                                    ? "border-emerald-600 bg-emerald-600 text-white"
                                    : "border-bc-border hover:bg-bc-border/40"
                                )}
                              >
                                R
                              </button>
                              <button
                                type="button"
                                onClick={() => handleSetResolution(entry, "delete")}
                                title={tr("folderMerge.resolution.delete")}
                                className={clsx(
                                  "rounded border px-1.5 py-0.5 text-[10px] font-medium",
                                  entry.resolution === "delete"
                                    ? "border-red-600 bg-red-600 text-white"
                                    : "border-bc-border hover:bg-bc-border/40"
                                )}
                              >
                                Del
                              </button>
                              {entry.contentMergeable && entry.mergedText !== undefined && (
                                <button
                                  type="button"
                                  onClick={() => handleSetResolution(entry, "merge-content")}
                                  title={tr("folderMerge.resolution.mergeContent")}
                                  className={clsx(
                                    "rounded border px-1.5 py-0.5 text-[10px] font-medium",
                                    entry.resolution === "merge-content"
                                      ? "border-bc-accent bg-bc-accent text-white"
                                      : "border-bc-border text-bc-accent hover:bg-bc-accent/10"
                                  )}
                                >
                                  Merge
                                </button>
                              )}
                              {entry.contentMergeable && entry.kind === "file" && (
                                <button
                                  type="button"
                                  onClick={() => handleOpenTextMerge(entry)}
                                  title="Open in Text Merge"
                                  data-testid={`folder-merge-open-text-${entry.path}`}
                                  className="rounded border border-bc-border p-1 text-bc-blue hover:bg-bc-blue/10"
                                >
                                  <FilePlus2 size={11} />
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => setDiffModalEntry(entry)}
                                title="Compare Left / Right"
                                data-testid={`folder-merge-diff-${entry.path}`}
                                className="rounded border border-bc-border p-1 text-bc-text-muted hover:bg-bc-border/40 hover:text-bc-text"
                              >
                                <Eye size={11} />
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Modals */}
        {confirmOpen && plan && (
          <FolderMergeConfirmDialog
            plan={plan}
            outputMode={outputMode}
            outputRoot={effectiveOutputRoot}
            writeWithConflicts={writeWithConflicts}
            mirrorOutput={mirrorOutput}
            canTrashOutput={canTrashOutput}
            defaultToTrash={defaultDeleteMode !== "permanent"}
            createBackupSnapshot
            onConfirm={({ toTrash, confirmPermanentDelete, confirmInPlace }) => {
              setConfirmOpen(false);
              void runExecution({
                dryRun: false,
                toTrash,
                confirmPermanentDelete,
                confirmInPlace,
              });
            }}
            onCancel={() => setConfirmOpen(false)}
          />
        )}

        {diffModalEntry && (
          <FolderMergeDiffModal
            entry={diffModalEntry}
            leftRoot={leftPath}
            rightRoot={rightPath}
            onResolve={(res) => handleSetResolution(diffModalEntry, res)}
            onOpenTextMerge={
              diffModalEntry.contentMergeable
                ? () => handleOpenTextMerge(diffModalEntry)
                : undefined
            }
            onClose={() => setDiffModalEntry(null)}
          />
        )}

        {bulkConfirmAction && (
          <div className="absolute inset-0 z-40 flex items-center justify-center bg-black/45 p-4">
            <div
              role="dialog"
              aria-modal="true"
              data-testid="folder-merge-bulk-confirm-dialog"
              className="w-full max-w-md rounded-lg border border-bc-border bg-bc-panel p-4 shadow-xl"
            >
              <h3 className="text-sm font-semibold text-bc-text">
                {bulkConfirmAction === "reset"
                  ? "Reset all merge resolutions?"
                  : bulkConfirmAction === "take-left-conflicts"
                    ? `Resolve ${unresolvedCount} conflict(s) using Left?`
                    : `Resolve ${unresolvedCount} conflict(s) using Right?`}
              </h3>
              <p className="mt-1.5 text-xs text-bc-text-muted">
                {bulkConfirmAction === "reset"
                  ? "Manual resolutions will revert to the auto-merge defaults."
                  : "All unresolved conflicts that have a matching side (or deletion) will be updated."}
              </p>
              <div className="mt-4 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setBulkConfirmAction(null)}
                  className="rounded border border-bc-border px-3 py-1.5 text-xs"
                >
                  {tr("common.action.cancel")}
                </button>
                <button
                  type="button"
                  onClick={() => handleBulkAction(bulkConfirmAction)}
                  data-testid="folder-merge-bulk-confirm-submit"
                  className="rounded bg-bc-blue px-3 py-1.5 text-xs font-medium text-white hover:bg-bc-blue/90"
                >
                  Confirm
                </button>
              </div>
            </div>
          </div>
        )}

        {showCriteriaModal && (
          <FolderCriteriaModal
            criteria={effectiveCriteria}
            onApply={(next) => {
              const sanitized = mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, next);
              patchMergeOptions({ criteria: sanitized });
              setShowCriteriaModal(false);
            }}
            onClose={() => setShowCriteriaModal(false)}
          />
        )}
      </div>
    </ComparisonShell>
  );
}

export default FolderMergeView;
