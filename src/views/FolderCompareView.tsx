import { useState, useCallback, useEffect, useMemo, useRef, useId } from "react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { Splitter, useElementSize } from "@/components/layout";
import {
  getEffectivePreset,
  getEffectiveSplitRatio,
  SPLIT_RATIO_DEFAULT,
  SPLIT_RATIO_MAX,
  SPLIT_RATIO_MIN,
} from "@/lib/layout";
import { useLayoutStore, useViewLayout } from "@/stores/layoutStore";
import { FolderCriteriaModal } from "@/components/folder/FolderCriteriaModal";
import { CommandContextMenu, useCommandHandlers, type ContextMenuExtraItem } from "@/components/commands";
import { RestoreBanner } from "@/components/RestoreBanner";
import { StatusIcon } from "@/components/StatusIcon";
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
  joinFsPath,
  readPathSample,
  type ExtractConflictPolicy,
  type FsPath,
  type SupportedArchiveFormat,
} from "@/lib/fs";
import {
  FolderWatchTracker,
  defaultFolderCriteriaCache,
  formatCrc32,
  resolveFolderCriteria,
  sanitizeFolderCriteria,
  type FolderCriteria,
} from "@/lib/folder";
import { useAppStore } from "@/stores/appStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { assertSessionUnlocked } from "@/lib/sessions";
import { DEFAULT_RULES, mergeRules, resolveImportanceRules, resultCacheKey } from "@/lib/compare";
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
  FolderCompareResult,
  FolderEntry,
  FolderCompareOptions,
} from "@/types";
import {
  ChevronRight,
  ChevronDown,
  ArrowRight,
  ArrowLeft,
  ArrowLeftRight,
  Trash2,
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
} from "lucide-react";
import { clsx } from "clsx";

type SortKey = "name" | "status" | "left_size" | "right_size" | "left_modified" | "right_modified";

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
  const [sortKey, setSortKey] = useState<SortKey>("name");
  const [sortAsc, setSortAsc] = useState(true);
  const [showFilters, setShowFilters] = useState(false);
  const [showCriteriaModal, setShowCriteriaModal] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const watchTrackerRef = useRef<FolderWatchTracker | null>(null);

  // Independent scroll containers for the two panes + center gutter, kept
  // in vertical sync so rows stay aligned across all three columns.
  const leftScrollRef = useRef<HTMLDivElement>(null);
  const rightScrollRef = useRef<HTMLDivElement>(null);
  const gutterScrollRef = useRef<HTMLDivElement>(null);
  const syncingScroll = useRef(false);
  const restoredScrollRef = useRef(false);
  const syncFolderScroll = (src: HTMLDivElement | null) => {
    if (!src || syncingScroll.current) return;
    syncingScroll.current = true;
    for (const el of [leftScrollRef.current, rightScrollRef.current, gutterScrollRef.current]) {
      if (el && el !== src) el.scrollTop = src.scrollTop;
    }
    if (restoredScrollRef.current) {
      onUpdateSession({ options: { scrollTop: src.scrollTop } });
    }
    requestAnimationFrame(() => {
      syncingScroll.current = false;
    });
  };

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

  const updateOptions = useCallback(
    (fn: (o: FolderCompareOptions) => FolderCompareOptions) => {
      const next = fn(useAppStore.getState().folderOptions);
      useAppStore.getState().setFolderOptions(next);
    },
    []
  );

  const applyCriteria = useCallback(
    (nextCriteria: FolderCriteria) => {
      onUpdateSession({
        options: {
          ...(session.options ?? {}),
          criteria: nextCriteria,
        },
      });
      updateOptions((o) => ({
        ...o,
        criteria: nextCriteria,
        compare_contents: nextCriteria.content !== "none",
        content: nextCriteria.content,
        respect_case: nextCriteria.quick.caseSensitiveNames,
      }));
    },
    [onUpdateSession, session.options, updateOptions]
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

  const runCompare = useCallback(
    async (force = false) => {
      if (!leftPath || !rightPath) return;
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
      setError(null);
      setStatusMsg(null);
      // Fresh comparison for a new folder pair / option set starts collapsed.
      if (!cached || cached.key !== key) {
        setExpanded(new Set());
      }
      const tracker = watchTrackerRef.current;
      // When watching, dirty entries were already invalidated in defaultFolderCriteriaCache;
      // only bypass cache completely when no watcher is active.
      const bypassCache = force && (!tracker?.isWatching || tracker.consumeDirtyPaths().length === 0);
      const handle = startFolderScanJob({
        leftKey: leftPath,
        rightKey: rightPath,
        options: effectiveOptions,
        sessionKey: `folder:${sessionKey}`,
        bypassCache,
      });
      try {
        const r = await job.track(handle, resultRef.current !== null);
        if (!r) return; // Cancelled or superseded; leave previous result visible.
        setResult(r);
        useAppStore.getState().setFolderCache({ key, result: r });
      } catch (e) {
        if (isWorkerCrashedError(e)) {
          setError("Comparison worker stopped unexpectedly. Click Refresh to retry.");
        } else {
          setError(e instanceof Error ? e.message : String(e));
          setResult(null);
        }
      }
    },
    [leftPath, rightPath, effectiveOptions, setExpanded, sessionKey, job.track, job.clearStale]
  );

  useEffect(() => {
    if (leftPath && rightPath) void runCompare(false);
  }, [runCompare]);

  // Restore scroll position saved in `session.options.scrollTop` when returning via Back/Forward.
  useEffect(() => {
    if (!result || restoredScrollRef.current) return;
    restoredScrollRef.current = true;
    const saved = session.options?.scrollTop;
    if (typeof saved === "number" && saved > 0) {
      requestAnimationFrame(() => {
        for (const el of [leftScrollRef.current, rightScrollRef.current, gutterScrollRef.current]) {
          if (el) el.scrollTop = saved;
        }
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

      if (leftScrollRef.current) {
        onUpdateSession({ options: { scrollTop: leftScrollRef.current.scrollTop } });
      }

      try {
        const primaryPath = leftFilePath ?? rightFilePath!;
        const sample = await readEntrySample(primaryPath);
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
      if (leftScrollRef.current) {
        onUpdateSession({ options: { scrollTop: leftScrollRef.current.scrollTop } });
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
        await runCompare(true);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [leftPath, rightPath, runCompare, session.readOnly]
  );

  const performDelete = useCallback(
    async (side: "left" | "right", entry: FolderEntry) => {
      try {
        await deleteEntry(side, leftPath, rightPath, entry.relative_path, {
          locked: Boolean(session.readOnly),
        });
        await runCompare(true);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [leftPath, rightPath, runCompare, session.readOnly]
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
        setStatusMsg(`Sync complete: ${parts.join(", ")}`);
        if (outcome.errors.length > 0) setError(outcome.errors.slice(0, 3).join("; "));
        await runCompare(true);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusyOp(false);
      }
    },
    [result, leftPath, rightPath, runCompare, session.readOnly]
  );

  const flatEntries = useMemo(() => {
    if (!result) return [];
    const isExcluded = (rel: string): boolean => {
      for (const ex of excludedPaths) {
        if (rel === ex || rel.startsWith(ex + "/")) return true;
      }
      return false;
    };

    const entryMatchesFilter = (e: FolderEntry): boolean => {
      if (isExcluded(e.relative_path)) return false;
      switch (displayFilter) {
        case "diffs":
          return e.status !== "equal" && e.status !== "folder_equal";
        case "left":
          return e.status === "left_only" || e.status === "folder_left_only";
        case "right":
          return e.status === "right_only" || e.status === "folder_right_only";
        default:
          return true;
      }
    };

    const filterTree = (entries: FolderEntry[]): FolderEntry[] => {
      const out: FolderEntry[] = [];
      for (const e of entries) {
        if (isExcluded(e.relative_path)) continue;
        if (e.is_directory) {
          const filteredChildren = filterTree(e.children);
          const selfMatches = entryMatchesFilter(e);
          // Keep directory if it matches itself or contains any visible descendant
          if (selfMatches || filteredChildren.length > 0) {
            out.push({ ...e, children: filteredChildren });
          } else if (displayFilter === "all") {
            // For "all" filter, selfMatches is always true, so this branch not reached.
            // Keep empty directories in "all" mode even if filteredChildren empty but dir itself matches.
            // entryMatches for dirs in "all" returns true, so already handled above.
          }
        } else {
          if (entryMatchesFilter(e)) out.push(e);
        }
      }
      return out;
    };

    const filtered = filterTree(result.entries);

    function sortEntries(entries: FolderEntry[], key: SortKey, asc: boolean): FolderEntry[] {
      const dir = asc ? 1 : -1;
      return [...entries].sort((a, b) => {
        if (a.is_directory !== b.is_directory) return a.is_directory ? -1 : 1;
        let cmp = 0;
        switch (key) {
          case "name":
            cmp = a.name.localeCompare(b.name);
            break;
          case "status":
            cmp = a.status.localeCompare(b.status);
            break;
          case "left_size":
            cmp = (a.left_size ?? -1) - (b.left_size ?? -1);
            break;
          case "right_size":
            cmp = (a.right_size ?? -1) - (b.right_size ?? -1);
            break;
          case "left_modified":
            cmp = (a.left_modified ?? 0) - (b.left_modified ?? 0);
            break;
          case "right_modified":
            cmp = (a.right_modified ?? 0) - (b.right_modified ?? 0);
            break;
        }
        return cmp * dir;
      });
    }

    const sortRecursive = (entries: FolderEntry[]): FolderEntry[] => {
      const sorted = sortEntries(entries, sortKey, sortAsc);
      return sorted.map((e) => (e.is_directory ? { ...e, children: sortRecursive(e.children) } : e));
    };

    const sortedFiltered = sortRecursive(filtered);

    const flat: { entry: FolderEntry; depth: number }[] = [];
    const walk = (entries: FolderEntry[], depth: number) => {
      for (const e of entries) {
        flat.push({ entry: e, depth });
        if (e.is_directory && expanded.has(e.relative_path)) {
          walk(e.children, depth + 1);
        }
      }
    };
    walk(sortedFiltered, 0);
    return flat;
  }, [result, expanded, displayFilter, sortKey, sortAsc, excludedPaths]);

  const findSelectedEntry = useCallback((): FolderEntry | null => {
    if (!result || !selected) return null;
    const stack = [...result.entries];
    while (stack.length) {
      const e = stack.pop()!;
      if (e.relative_path === selected) return e;
      stack.push(...e.children);
    }
    return null;
  }, [result, selected]);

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
  const folderEffectivePreset = getEffectivePreset(folderLayout, folderSize.width);
  const folderSplitRatio = getEffectiveSplitRatio(folderLayout);
  const isFolderOverUnder = folderEffectivePreset.preset === "over-under";

  // One tree per side (Beyond Compare style) sharing the same row order so
  // the center gutter stays aligned with both panes.
  const renderPane = (side: "left" | "right") => {
    const sizeKey = side === "left" ? "left_size" : "right_size";
    const modKey = side === "left" ? "left_modified" : "right_modified";
    const scrollRef = side === "left" ? leftScrollRef : rightScrollRef;
    return (
      <div
        data-testid={`folder-pane-${side}`}
        className={clsx(
          "flex min-w-0 min-h-0 flex-col",
          side === "left" ? "diff-pane-left" : "diff-pane-right"
        )}
      >
        <div className="flex h-8 shrink-0 items-center gap-1 border-b border-bc-border bg-bc-panel/90 px-2">
          <div className="min-w-0 flex-1">
            <SortBtn label="Name" k="name" sortKey={sortKey} sortAsc={sortAsc} setSortKey={setSortKey} setSortAsc={setSortAsc} align="left" />
          </div>
          <div className="w-20 shrink-0">
            <SortBtn label="Size" k={sizeKey} sortKey={sortKey} sortAsc={sortAsc} setSortKey={setSortKey} setSortAsc={setSortAsc} align="right" />
          </div>
          <div className="w-32 shrink-0">
            <SortBtn label="Modified" k={modKey} sortKey={sortKey} sortAsc={sortAsc} setSortKey={setSortKey} setSortAsc={setSortAsc} align="right" />
          </div>
          <div className="w-12 shrink-0" />
        </div>
        <div ref={scrollRef} onScroll={() => syncFolderScroll(scrollRef.current)} className="flex-1 overflow-auto">
          <div className="min-w-[320px]">
            {flatEntries.map(({ entry, depth }) => (
              <FolderSideRow
                key={entry.relative_path}
                side={side}
                entry={entry}
                depth={depth}
                expanded={expanded.has(entry.relative_path)}
                onToggle={() => toggleExpand(entry.relative_path)}
                selected={selected === entry.relative_path}
                hovered={hovered === entry.relative_path}
                onSelect={() => setSelected(entry.relative_path)}
                onHover={setHovered}
                onCopy={(dir) => handleCopy(entry, dir)}
                onDelete={(s) => handleRequestDelete(s, entry)}
                onOpen={() => void handleOpenInDiff(entry)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  openContextMenuFor(e.clientX, e.clientY, entry);
                }}
                writable={writable}
              />
            ))}
            {flatEntries.length === 0 && (
              <div className="px-2 py-8 text-center text-bc-text-muted">No items to display</div>
            )}
          </div>
        </div>
      </div>
    );
  };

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
              {(stats.errors ?? 0) > 0 && <span className="text-red-500">Errors: {stats.errors}</span>}
              {(stats.unknown ?? 0) > 0 && <span className="text-bc-text-muted">Unknown: {stats.unknown}</span>}
              {(stats.links ?? 0) > 0 && <span className="text-bc-blue">Links: {stats.links}</span>}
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
            <span className="italic">read-only — pick folders via Browse in a Chromium browser to enable copying</span>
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
        <div className="flex-1 overflow-hidden">
      {error && !result ? (
        <div className="flex items-center justify-center h-full text-bc-diff p-4 text-center">{error}</div>
      ) : !result ? (
        <div className="flex items-center justify-center h-full text-bc-text-muted">
          {loading ? "Comparing folders..." : "Select folders to compare"}
        </div>
      ) : (
        <div
          ref={folderWrapRef}
          data-testid="folder-panes-container"
          data-effective-layout={folderEffectivePreset.preset}
          style={
            {
              "--left-pane-grow": String(Math.round(folderSplitRatio * 1000) / 10),
              "--right-pane-grow": String(Math.round((1 - folderSplitRatio) * 1000) / 10),
            } as React.CSSProperties
          }
          className={clsx("flex h-full text-sm", isFolderOverUnder ? "flex-col" : "flex-row")}
        >
          {renderPane("left")}
          {isFolderOverUnder ? (
            <Splitter
              orientation="horizontal"
              value={folderSplitRatio}
              unit="ratio"
              min={SPLIT_RATIO_MIN}
              max={SPLIT_RATIO_MAX}
              defaultValue={SPLIT_RATIO_DEFAULT}
              containerRef={folderWrapRef}
              label="Resize top and bottom folder comparison panes"
              testId="folder-pane-splitter"
              onChange={(nextRatio) => {
                const el = folderWrapRef.current;
                if (!el) return;
                el.style.setProperty("--left-pane-grow", String(nextRatio * 100));
                el.style.setProperty("--right-pane-grow", String((1 - nextRatio) * 100));
              }}
              onCommit={(finalRatio) => setFolderSplitRatio("folder", finalRatio, session.id)}
              onReset={() => setFolderSplitRatio("folder", SPLIT_RATIO_DEFAULT, session.id)}
            />
          ) : (
            <>
              <div className="flex w-11 shrink-0 flex-col border-l border-r border-bc-border/60">
                <div
                  className="flex h-8 shrink-0 items-center justify-center border-b border-bc-border bg-bc-panel/90"
                  title="Comparison status"
                >
                  <ArrowLeftRight size={13} className="text-bc-text-muted" />
                </div>
                <div ref={gutterScrollRef} className="flex-1 overflow-hidden">
                  {flatEntries.map(({ entry }) => (
                    <FolderGutterCell
                      key={entry.relative_path}
                      entry={entry}
                      selected={selected === entry.relative_path}
                      hovered={hovered === entry.relative_path}
                      onToggle={() => toggleExpand(entry.relative_path)}
                      onSelect={() => setSelected(entry.relative_path)}
                      onOpen={() => void handleOpenInDiff(entry)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        openContextMenuFor(e.clientX, e.clientY, entry);
                      }}
                    />
                  ))}
                </div>
              </div>
              <Splitter
                orientation="vertical"
                value={folderSplitRatio}
                unit="ratio"
                min={SPLIT_RATIO_MIN}
                max={SPLIT_RATIO_MAX}
                defaultValue={SPLIT_RATIO_DEFAULT}
                containerRef={folderWrapRef}
                fixedChromePx={44}
                label="Resize left and right folder comparison panes"
                testId="folder-pane-splitter"
                onChange={(nextRatio) => {
                  const el = folderWrapRef.current;
                  if (!el) return;
                  el.style.setProperty("--left-pane-grow", String(nextRatio * 100));
                  el.style.setProperty("--right-pane-grow", String((1 - nextRatio) * 100));
                }}
                onCommit={(finalRatio) => {
                  if (folderLayout.preset === "focus-left" || folderLayout.preset === "focus-right") {
                    setFolderPreset("folder", "side-by-side", session.id);
                  }
                  setFolderSplitRatio("folder", finalRatio, session.id);
                }}
                onReset={() => {
                  setFolderPreset("folder", "side-by-side", session.id);
                  setFolderSplitRatio("folder", SPLIT_RATIO_DEFAULT, session.id);
                }}
              />
            </>
          )}
          {renderPane("right")}
        </div>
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

interface SortBtnProps {
  label: string;
  k: SortKey;
  sortKey: SortKey;
  sortAsc: boolean;
  setSortKey: (k: SortKey) => void;
  setSortAsc: (a: boolean) => void;
  align: "left" | "right";
}

function SortBtn({ label, k, sortKey, sortAsc, setSortKey, setSortAsc, align }: SortBtnProps) {
  const active = sortKey === k;
  return (
    <button
      className={clsx(
        "flex w-full items-center gap-0.5 rounded px-1 py-1 text-xs font-medium text-bc-text-muted select-none hover:text-bc-text",
        align === "right" && "justify-end"
      )}
      onClick={() => {
        if (active) setSortAsc(!sortAsc);
        else {
          setSortKey(k);
          setSortAsc(true);
        }
      }}
      title={`Sort by ${label}`}
    >
      <span className="truncate">{label}</span>
      {active && <span>{sortAsc ? " ↑" : " ↓"}</span>}
    </button>
  );
}

interface FolderSideRowProps {
  side: "left" | "right";
  entry: FolderEntry;
  depth: number;
  expanded: boolean;
  onToggle: () => void;
  selected: boolean;
  hovered: boolean;
  onSelect: () => void;
  onHover: (v: string | null) => void;
  onCopy: (dir: "left-to-right" | "right-to-left") => void;
  onDelete: (side: "left" | "right") => void;
  onOpen: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
  writable: boolean;
}

function FolderSideRow({ side, entry, depth, expanded, onToggle, selected, hovered, onSelect, onHover, onCopy, onDelete, onOpen, onContextMenu, writable }: FolderSideRowProps) {
  const hasLeft = entry.status !== "right_only" && entry.status !== "folder_right_only";
  const hasRight = entry.status !== "left_only" && entry.status !== "folder_left_only";
  const present = side === "left" ? hasLeft : hasRight;
  const canOpenInDiff = !entry.is_directory && hasLeft && hasRight;
  const ignored = !!entry.is_ignored;
  const size = side === "left" ? entry.left_size : entry.right_size;
  const modified = side === "left" ? entry.left_modified : entry.right_modified;
  const copyDir = side === "left" ? "left-to-right" : "right-to-left";

  return (
    <div
      data-row={entry.relative_path}
      data-side={side}
      className={clsx(
        "tree-row flex h-7 cursor-pointer items-center gap-1.5 border-b border-bc-border/30 px-2",
        selected && "bg-blue-50 dark:bg-blue-950/30",
        !selected && hovered && "bg-bc-text/[0.04]",
        ignored && present && "opacity-60"
      )}
      onClick={onSelect}
      onDoubleClick={() => (entry.is_directory ? onToggle() : onOpen())}
      onContextMenu={onContextMenu}
      title={
        entry.is_directory
          ? "Double-click to expand/collapse"
          : canOpenInDiff
            ? "Double-click to open comparison"
            : !entry.is_directory && present
              ? "Double-click to preview file"
              : ignored
                ? "Ignored by .gitignore — right-click to exclude"
                : undefined
      }
      onMouseEnter={() => onHover(entry.relative_path)}
      onMouseLeave={() => onHover(null)}
    >
      <span className="flex min-w-0 flex-1 items-center gap-1.5" style={{ paddingLeft: depth * 20 }}>
        {entry.is_directory ? (
          <button
            onClick={(e) => {
              e.stopPropagation();
              onToggle();
            }}
            className="shrink-0 rounded p-0.5 text-bc-text-muted hover:text-bc-text hover:bg-bc-border/50"
            title={expanded ? "Collapse" : "Expand"}
          >
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>
        ) : (
          <span className="w-[18px] shrink-0" />
        )}
        {present && (
          <span className={clsx("truncate inline-flex items-center gap-1", entry.is_directory && "font-medium", ignored && "italic text-bc-text-muted")}>
            {(side === "left" ? entry.left?.kind : entry.right?.kind) === "symlink" && (
              <Link2 size={12} className="shrink-0 text-bc-blue" aria-label="Symbolic link" />
            )}
            <span className="truncate">{entry.name}</span>
          </span>
        )}
        {present && ignored && (
          <span className="flex shrink-0 items-center gap-0.5 rounded border border-bc-border bg-bc-panel px-1 py-0 text-[10px] leading-3 text-bc-text-muted" title="Matched .gitignore">
            <GitBranch size={10} />gitignored
          </span>
        )}
      </span>
      {present && (
        <>
          <span className="w-20 shrink-0 text-right text-xs text-bc-text-muted tabular-nums">{formatBytes(size)}</span>
          <span className="w-32 shrink-0 text-right text-xs text-bc-text-muted">{modified !== null ? formatTimestamp(modified) : ""}</span>
        </>
      )}
      <span className="flex w-12 shrink-0 items-center justify-center gap-0.5">
        {hovered && writable && present ? (
          <>
            {!entry.is_directory && (
              <button
                onClick={(e) => { e.stopPropagation(); onCopy(copyDir); }}
                className="toolbar-btn rounded p-0.5 text-bc-text-muted hover:text-bc-text"
                title={side === "left" ? "Copy to right" : "Copy to left"}
              >
                {side === "left" ? <ArrowRight size={12} /> : <ArrowLeft size={12} />}
              </button>
            )}
            <button
              onClick={(e) => { e.stopPropagation(); onDelete(side); }}
              className="toolbar-btn rounded p-0.5 text-bc-text-muted hover:text-bc-diff"
              title={side === "left" ? "Delete left" : "Delete right"}
            >
              <Trash2 size={12} />
            </button>
          </>
        ) : null}
      </span>
    </div>
  );
}

interface FolderGutterCellProps {
  entry: FolderEntry;
  selected: boolean;
  hovered: boolean;
  onToggle: () => void;
  onSelect: () => void;
  onOpen: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
}

function FolderGutterCell({ entry, selected, hovered, onToggle, onSelect, onOpen, onContextMenu }: FolderGutterCellProps) {
  const detailTooltip = entry.detail
    ? [
        `Method: ${entry.detail.method}`,
        entry.detail.verdictSummary,
        entry.detail.error ? `${entry.detail.error.code}: ${entry.detail.error.message}` : undefined,
        entry.detail.quick.reasons.length > 0 ? entry.detail.quick.reasons.join("; ") : undefined,
      ]
        .filter(Boolean)
        .join(" | ")
    : undefined;
  return (
    <div
      className={clsx(
        "flex h-7 cursor-pointer items-center justify-center border-b border-bc-border/30",
        selected && "bg-blue-50 dark:bg-blue-950/30",
        !selected && hovered && "bg-bc-text/[0.04]"
      )}
      onClick={onSelect}
      onDoubleClick={() => (entry.is_directory ? onToggle() : onOpen())}
      onContextMenu={onContextMenu}
    >
      <StatusIcon status={entry.status} size={14} title={detailTooltip} />
    </div>
  );
}

export default FolderCompareView;
