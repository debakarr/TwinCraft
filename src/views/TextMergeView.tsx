import { useState, useEffect, useRef, useCallback, useMemo, useId } from "react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import type { LayoutPreset } from "@/lib/layout";
import { useLayoutStore, useViewLayout } from "@/stores/layoutStore";
import { useCommandHandlers } from "@/components/commands";
import { RestoreBanner } from "@/components/RestoreBanner";
import { useReportSource } from "@/components/report";
import { EmptyState, NoInputState, useSessionFeedback } from "@/components/feedback";
import { useT } from "@/lib/i18n";
import { type EditorPaneHandle } from "@/components/editor";
import {
  BulkResolveConfirmDialog,
  MergeReportDialog,
  MergeWorkspace,
  RestartMergeDialog,
  SaveMergeDialog,
} from "@/components/merge";
import {
  BookmarksMenu,
  FindReplaceBar,
  GoToDialog,
  useTextSearch,
} from "@/components/search";
import {
  MergeRowView,
  projectMergeRows,
  type MergeResolveChoice,
  type MergeRow,
  type VirtualRowsHandle,
} from "@/components/virtual";
import {
  adjustBookmarksForEdit,
  computeReplaceAll,
  computeReplaceOne,
  cycleBookmark,
  reanchorBookmarks,
  reconcilePersistedBookmarks,
  reevaluateMergeConflicts,
  serializeBookmarksState,
  toggleNumberedBookmark,
  toggleUnnumberedBookmark,
  type Bookmark,
  type SearchMatch,
  type SearchPane,
  type SearchSelections,
} from "@/lib/search";
import { pickFile, reloadFromDisk } from "@/lib/api";
import { getGrammar } from "@/lib/compare";
import { getFormat, resolveFormat } from "@/lib/formats";
import { isPathWritable } from "@/lib/fs";
import { isWorkerCrashedError, startMerge3Job, useJobRunner } from "@/lib/jobs";
import {
  applyBulkMarkReviewed,
  applyBulkResolution,
  applyResetAllResolutions,
  applySingleResolution,
  buildMergeReportData,
  buildOutputWithConflictMarkers,
  checkInputsStale,
  computeCounters,
  countManualResolutions,
  createMergeReviewState,
  deriveResolvedSegments,
  filterQueueSegments,
  fingerprintInputs,
  navigateSegments,
  planBulkResolution,
  recomputeOutputRanges,
  resetSegmentResolution,
  resolutionLines,
  saveMergeOutput,
  setLayoutPreset,
  setSegmentNote,
  toggleManualResolved,
  toggleSegmentReviewed,
  type ConflictMarkerLabels,
  type InputFileFingerprint,
  type MergeEncoding,
  type MergeLayoutPreset,
  type MergeLineEnding,
  type MergeReportOptions,
  type MergeReviewState,
  type MergeSaveMode,
  type QueueFilter,
  type Resolution,
  type SaveMergeOutputResult,
  type SegmentReview,
  type StaleCheckResult,
} from "@/lib/merge";
import { useUnsavedGuard } from "@/lib/useUnsavedGuard";
import { aliveOrEmpty, deadDisplayNames, displayName } from "@/lib/fileStore";
import { commitChildMergeResult, type ParentFolderMergeRef } from "@/lib/folder";
import {
  makeSessionInput,
  readPersistedMergeVisibility,
  type MergeVisibility,
  type ViewProps,
} from "@/lib/views";
import { assertSessionUnlocked, registerTabSaveHandler } from "@/lib/sessions";
import {
  applySegmentTakeToDoc,
  buildConflictMarkerLines,
  buildInitialMergeOutput,
  buildMergeOutputDecorations,
  computeLineStarts,
  countDocLines,
  digestDoc,
  getLineText,
  isDocDirty,
  lineColToOffset,
  offsetToLineCol,
  remapSegmentRanges,
  UndoStack,
  type BookmarkDecoration,
  type DocDigest,
  type EditorSelection,
  type InlineDecorationRange,
  type MergeSegmentRange,
  type TextChange,
} from "@/lib/editor";
import { useAppStore } from "@/stores/appStore";
import { useSetting } from "@/stores/settingsStore";
import type { MergeResult, MergeSegment } from "@/types";
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  FileText,
  FoldVertical,
  GitMerge,
  ListChecks,
  Navigation,
  Redo2,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Undo2,
  WrapText,
} from "lucide-react";
import { clsx } from "clsx";

interface MergeUndoMeta {
  reviewSegments: SegmentReview[];
  cursor: number;
  ranges: MergeSegmentRange[];
}

interface RestartBackup {
  reviewState: MergeReviewState;
  outputDoc: string;
  ranges: MergeSegmentRange[];
}

interface PendingBulkAction {
  scope: "filter" | "selected" | "filter-unresolved";
  scopeLabel: string;
  resolution: Resolution;
}

function splitLogicalLines(doc: string): string[] {
  if (!doc) return [];
  const stripped = doc.endsWith("\n") ? doc.slice(0, -1) : doc;
  if (!stripped && !doc.endsWith("\n")) return [];
  return stripped.split("\n");
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function computeMinimalChange(prevDoc: string, nextDoc: string): TextChange {
  let p = 0;
  const minLen = Math.min(prevDoc.length, nextDoc.length);
  while (p < minLen && prevDoc.charCodeAt(p) === nextDoc.charCodeAt(p)) p++;
  let oldE = prevDoc.length;
  let newE = nextDoc.length;
  while (oldE > p && newE > p && prevDoc.charCodeAt(oldE - 1) === nextDoc.charCodeAt(newE - 1)) {
    oldE--;
    newE--;
  }
  return {
    from: p,
    to: oldE,
    insert: nextDoc.slice(p, newE),
  };
}

export function TextMergeView({ session, onUpdateSession }: ViewProps) {
  const tr = useT();
  const fontSize = useAppStore((s) => s.fontSize);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const setTabDirty = useAppStore((s) => s.setTabDirty);
  const backupBeforeSave = useSetting<boolean>("backups.beforeSave");
  const initialLeft = session.inputs.left?.path;
  const initialRight = session.inputs.right?.path;
  const initialBase = session.inputs.base?.path;

  const [leftPath, setLeftPath] = useState(() => aliveOrEmpty(initialLeft));
  const [rightPath, setRightPath] = useState(() => aliveOrEmpty(initialRight));
  const [basePath, setBasePath] = useState(() => aliveOrEmpty(initialBase));
  const [unrestorable, setUnrestorable] = useState(() =>
    deadDisplayNames([initialLeft, initialBase, initialRight])
  );
  const sessionKey = useId();
  const job = useJobRunner();
  const jobTrack = job.track;

  // Immutable engine result + separate review layer.
  const [baseResult, setBaseResult] = useState<MergeResult | null>(null);
  const baseResultRef = useRef<MergeResult | null>(null);
  baseResultRef.current = baseResult;

  const [reviewState, setReviewState] = useState<MergeReviewState | null>(null);
  const reviewStateRef = useRef<MergeReviewState | null>(null);
  reviewStateRef.current = reviewState;

  const recoveryRef = useRef<{
    retry?: () => void | Promise<void>;
    reload?: () => void | Promise<void>;
    repick?: () => void | Promise<void>;
    resetView?: () => void;
  }>({});
  const { error, statusMsg, setError, setStatusMsg } = useSessionFeedback({
    sessionId: session.id,
    category: "merge",
    operation: "merge.compare",
    onRetry: () => recoveryRef.current.retry?.(),
    onReload: () => recoveryRef.current.reload?.(),
    onRepick: () => recoveryRef.current.repick?.(),
    onResetView: () => recoveryRef.current.resetView?.(),
  });
  const [liveActionAnnouncement, setLiveActionAnnouncement] = useState<string>("");
  const [activeRow, setActiveRow] = useState(-1);
  const [wordWrap, setWordWrap] = useState(() => Boolean(session.options?.wordWrap));
  const [mergeVisibility, setMergeVisibility] = useState<MergeVisibility>(() =>
    readPersistedMergeVisibility(session.options)
  );
  const [layoutApproximate, setLayoutApproximate] = useState(false);
  const [forceMarkers, setForceMarkers] = useState(false);
  const forceMarkersRef = useRef(false);
  forceMarkersRef.current = forceMarkers;

  // Layout store integration (#37) for merge presets, output split ratio, and column ratios.
  const mergeLayout = useViewLayout("merge", session.id);
  const setLayoutPresetStore = useLayoutStore((s) => s.setPreset);
  const setMergeOutputRatio = useLayoutStore((s) => s.setMergeOutputRatio);
  const setMergeColumns = useLayoutStore((s) => s.setMergeColumns);

  // Sync shell layout-menu preset changes into merge reviewState without losing resolutions.
  useEffect(() => {
    const mapped: MergeLayoutPreset | null =
      mergeLayout.preset === "merge-three-pane"
        ? "three-pane"
        : mergeLayout.preset === "merge-four-pane"
          ? "four-pane"
          : mergeLayout.preset === "review"
            ? "review"
            : null;
    if (!mapped) return;
    setReviewState((prev) => {
      if (!prev || prev.layoutPreset === mapped) return prev;
      return setLayoutPreset(prev, mapped);
    });
  }, [mergeLayout.preset]);

  // Side panel state (self-contained; #37 layout primitives not on main yet).
  const [showQueue, setShowQueue] = useState(true);
  const [queueDock, setQueueDock] = useState<"left" | "right">("left");
  const lastSelectionAnchorRef = useRef<number | null>(null);

  // Save/report/stale state.
  const [fingerprints, setFingerprints] = useState<
    Record<"base" | "left" | "right", InputFileFingerprint | null>
  >({ base: null, left: null, right: null });
  const fingerprintsRef = useRef(fingerprints);
  fingerprintsRef.current = fingerprints;

  const [staleInputs, setStaleInputs] = useState<StaleCheckResult>({ stale: false, changed: [] });
  const [saveEncoding, setSaveEncoding] = useState<MergeEncoding>("utf-8");
  const [saveLineEnding, setSaveLineEnding] = useState<MergeLineEnding>("lf");
  const [lastSaveResult, setLastSaveResult] = useState<SaveMergeOutputResult | null>(null);
  const [hasSavedCurrentOutput, setHasSavedCurrentOutput] = useState(false);

  // Dialogs.
  const [pendingBulk, setPendingBulk] = useState<PendingBulkAction | null>(null);
  const [saveDialogMode, setSaveDialogMode] = useState<MergeSaveMode | null>(null);
  const [reportDialogOpen, setReportDialogOpen] = useState(false);
  const [restartDialogOpen, setRestartDialogOpen] = useState(false);
  const [restartBackup, setRestartBackup] = useState<RestartBackup | null>(null);

  // Authoritative editable output document, dynamic segment ranges, and unified undo/redo stack.
  const [outputDoc, setOutputDoc] = useState("");
  const outputDocRef = useRef("");
  outputDocRef.current = outputDoc;
  const [outputDocKey, setOutputDocKey] = useState(0);
  const [segmentRanges, setSegmentRanges] = useState<MergeSegmentRange[]>([]);
  const segmentRangesRef = useRef<MergeSegmentRange[]>([]);
  segmentRangesRef.current = segmentRanges;
  const savedOutputDigestRef = useRef<DocDigest | null>(null);
  const mergeUndoRef = useRef<UndoStack<MergeUndoMeta>>(new UndoStack({ maxDepth: 100 }));
  const [, setHistoryTick] = useState(0);

  const [dirty, setDirty] = useState(false);
  const confirmDiscard = useUnsavedGuard(dirty);
  const virtualRef = useRef<VirtualRowsHandle>(null);
  const outputEditorRef = useRef<EditorPaneHandle>(null);
  const onUpdateSessionRef = useRef(onUpdateSession);
  onUpdateSessionRef.current = onUpdateSession;
  const sessionBookmarksRef = useRef(session.options?.bookmarks);
  sessionBookmarksRef.current = session.options?.bookmarks;

  const [findFocusToken, setFindFocusToken] = useState(0);
  const [replaceFocusToken, setReplaceFocusToken] = useState(0);
  const [goToOpen, setGoToOpen] = useState(false);
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const bookmarksRef = useRef<Bookmark[]>(bookmarks);
  bookmarksRef.current = bookmarks;
  const [bookmarkChordActive, setBookmarkChordActive] = useState(false);
  const bookmarkChordRef = useRef(false);
  bookmarkChordRef.current = bookmarkChordActive;
  const bookmarkChordTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [outputSelection, setOutputSelection] = useState<EditorSelection>({ anchor: 0, head: 0 });

  const activeFormat = useMemo(() => {
    if (session.formatId) {
      const found = getFormat(session.formatId);
      if (found) return found;
    }
    const name = session.inputs.right?.displayName ?? session.inputs.left?.displayName ?? "";
    return name ? resolveFormat({ path: name }) : getFormat("text.plain");
  }, [session.formatId, session.inputs.right?.displayName, session.inputs.left?.displayName]);
  const activeGrammar = useMemo(
    () => (activeFormat?.grammarId ? getGrammar(activeFormat.grammarId) : undefined),
    [activeFormat?.grammarId]
  );
  const tabWidth = activeFormat?.tabWidth ?? 4;
  const lineHeight = fontSize * 1.5;

  // Derived effective segments & counters (keeps `baseResult` immutable).
  const effectiveSegments = useMemo<MergeSegment[]>(() => {
    if (!baseResult || !reviewState) return [];
    return deriveResolvedSegments(baseResult, reviewState.segments);
  }, [baseResult, reviewState]);

  const counters = useMemo(
    () =>
      reviewState
        ? computeCounters(reviewState)
        : {
            totalSegments: 0,
            nonStableCount: 0,
            stableCount: 0,
            totalConflicts: 0,
            unresolvedCount: 0,
            resolvedCount: 0,
            autoResolvedCount: 0,
            userResolvedCount: 0,
            reviewedCount: 0,
            currentSegmentNumber: 0,
            currentConflictNumber: 0,
          },
    [reviewState]
  );

  const queueItems = useMemo(() => {
    if (!baseResult || !reviewState) return [];
    return filterQueueSegments(baseResult, reviewState);
  }, [baseResult, reviewState]);

  const mergeBundle = useMemo(() => {
    if (!baseResult || !reviewState) return null;
    return projectMergeRows(effectiveSegments, mergeVisibility, lineHeight, Math.max(lineHeight, 56), {
      collapseStable: reviewState.collapseStable,
      contextLines: reviewState.contextLines,
      expandedStable: reviewState.expandedStable,
      reviews: reviewState.segments,
    });
  }, [baseResult, reviewState, effectiveSegments, mergeVisibility, lineHeight]);

  const rows = mergeBundle?.rows ?? [];
  const hiddenUnresolvedConflicts = mergeBundle?.hiddenUnresolvedConflicts ?? 0;

  const updateMergeVisibility = useCallback(
    (next: MergeVisibility) => {
      setMergeVisibility(next);
      onUpdateSession({ options: { mergeVisibility: next } });
    },
    [onUpdateSession]
  );

  const leftMergeDoc = useMemo(() => {
    if (!baseResult) return "";
    return baseResult.segments.flatMap((s) => s.left_lines).join("\n");
  }, [baseResult]);

  const rightMergeDoc = useMemo(() => {
    if (!baseResult) return "";
    return baseResult.segments.flatMap((s) => s.right_lines).join("\n");
  }, [baseResult]);

  const searchDocs = useMemo(
    () => ({ left: leftMergeDoc, right: rightMergeDoc, output: outputDoc }),
    [leftMergeDoc, rightMergeDoc, outputDoc]
  );

  const searchSelections = useMemo<SearchSelections>(() => {
    if (outputSelection.anchor === outputSelection.head) return {};
    return {
      output: {
        from: Math.min(outputSelection.anchor, outputSelection.head),
        to: Math.max(outputSelection.anchor, outputSelection.head),
      },
    };
  }, [outputSelection]);

  const jumpToMergeLocation = useCallback(
    (pane: SearchPane, line: number, column = 1) => {
      if (pane === "output") {
        const doc = outputDocRef.current;
        const starts = computeLineStarts(doc);
        const offset = lineColToOffset(doc, starts, line, Math.max(0, column - 1));
        outputEditorRef.current?.scrollToLine(line);
        outputEditorRef.current?.setSelection({ anchor: offset, head: offset });
        outputEditorRef.current?.focus();
        return;
      }
      const idx = rows.findIndex((r) =>
        pane === "left" ? r.leftLineNo === line : r.rightLineNo === line
      );
      if (idx >= 0) {
        setActiveRow(idx);
        virtualRef.current?.scrollToIndex(idx, "center");
      }
    },
    [rows]
  );

  const handleNavigateMatch = useCallback(
    (match: SearchMatch) => {
      if (match.pane === "output") {
        outputEditorRef.current?.scrollToLine(match.line);
        outputEditorRef.current?.setSelection({ anchor: match.from, head: match.to });
        return;
      }
      const idx = rows.findIndex((r) =>
        match.pane === "left" ? r.leftLineNo === match.line : r.rightLineNo === match.line
      );
      if (idx >= 0) {
        setActiveRow(idx);
        virtualRef.current?.scrollToIndex(idx, "center");
      }
    },
    [rows]
  );

  const search = useTextSearch({
    sessionKey: `merge:${sessionKey}`,
    docs: searchDocs,
    selections: searchSelections,
    defaultScope: "output",
    allowedScopes: ["output", "left", "right", "both"],
    onNavigateMatch: handleNavigateMatch,
  });

  const persistBookmarks = useCallback(
    (next: Bookmark[], docsOverride?: { left: string; right: string; output: string }) => {
      setBookmarks(next);
      const d = docsOverride ?? {
        left: leftMergeDoc,
        right: rightMergeDoc,
        output: outputDocRef.current,
      };
      onUpdateSessionRef.current({
        options: {
          bookmarks: serializeBookmarksState(next, d),
        },
      });
    },
    [leftMergeDoc, rightMergeDoc]
  );

  const cursor = reviewState?.cursor ?? -1;

  const outputDecorations = useMemo(() => {
    const base = buildMergeOutputDecorations(
      segmentRanges,
      cursor >= 0 ? cursor : undefined
    );
    const inlineRanges: InlineDecorationRange[] = [...base.inlineRanges];
    if (search.open && search.result && search.result.matches.length > 0) {
      for (let i = 0; i < search.result.matches.length; i++) {
        const m = search.result.matches[i];
        if (m.pane !== "output" || m.to <= m.from) continue;
        inlineRanges.push({
          from: m.from,
          to: m.to,
          kind: i === search.activeIndex ? "search-match-active" : "search-match",
        });
      }
    }
    const outputBookmarks = new Map<number, BookmarkDecoration>();
    for (const b of bookmarks) {
      if (b.pane === "output") {
        outputBookmarks.set(b.line, {
          slot: b.slot,
          label: b.label,
          moved: b.moved,
          preview: b.lineText,
        });
      }
    }
    return {
      ...base,
      inlineRanges,
      bookmarks: outputBookmarks.size > 0 ? outputBookmarks : undefined,
    };
  }, [segmentRanges, cursor, search.open, search.result, search.activeIndex, bookmarks]);

  const initializeFromResult = useCallback(
    (r: MergeResult, markers: boolean, preserveViewOptions?: MergeReviewState | null) => {
      const initialReview = createMergeReviewState(r, {
        layoutPreset: preserveViewOptions?.layoutPreset ?? "four-pane",
        collapseStable: preserveViewOptions?.collapseStable ?? false,
        contextLines: preserveViewOptions?.contextLines ?? 3,
        filter: preserveViewOptions?.filter ?? "all",
      });
      const initial = buildInitialMergeOutput(r, markers);
      baseResultRef.current = r;
      reviewStateRef.current = initialReview;
      outputDocRef.current = initial.doc;
      segmentRangesRef.current = initial.ranges;
      savedOutputDigestRef.current = digestDoc(initial.doc);
      mergeUndoRef.current.clear();
      setHistoryTick((t) => t + 1);
      setBaseResult(r);
      setReviewState(initialReview);
      setOutputDoc(initial.doc);
      setSegmentRanges(initial.ranges);
      setOutputDocKey((k) => k + 1);
      setDirty(false);
      setHasSavedCurrentOutput(false);
      setLastSaveResult(null);
      setActiveRow(r.segments.length > 0 ? 0 : -1);
      const reconciled = reconcilePersistedBookmarks(sessionBookmarksRef.current, {
        left: r.segments.flatMap((s) => s.left_lines).join("\n"),
        right: r.segments.flatMap((s) => s.right_lines).join("\n"),
        output: initial.doc,
      });
      setBookmarks(reconciled.bookmarks);
    },
    []
  );

  const runMerge = useCallback(
    async (force = false) => {
      if (!leftPath || !rightPath || !basePath) return;
      setError(null);
      setStatusMsg(null);
      const handle = startMerge3Job({
        baseKey: basePath,
        leftKey: leftPath,
        rightKey: rightPath,
        sessionKey: `merge:${sessionKey}`,
        bypassCache: force,
      });
      try {
        const [r, fps] = await Promise.all([
          jobTrack(handle, baseResultRef.current !== null),
          fingerprintInputs({ base: basePath, left: leftPath, right: rightPath }),
        ]);
        if (!r) return;
        setFingerprints(fps);
        fingerprintsRef.current = fps;
        setStaleInputs({ stale: false, changed: [] });
        if (fps.right) {
          setSaveEncoding(fps.right.encoding);
          setSaveLineEnding(fps.right.lineEnding);
        }
        initializeFromResult(r, forceMarkersRef.current, reviewStateRef.current);
      } catch (e) {
        if (isWorkerCrashedError(e)) {
          setError("Comparison worker stopped unexpectedly. Click Refresh to retry.");
        } else {
          setError(e instanceof Error ? e.message : String(e));
          setBaseResult(null);
          setReviewState(null);
        }
      }
    },
    [basePath, leftPath, rightPath, sessionKey, jobTrack, initializeFromResult]
  );

  useEffect(() => {
    if (leftPath && rightPath && basePath) void runMerge(false);
  }, [runMerge]);

  // Check for externally modified/missing input files when window regains focus.
  useEffect(() => {
    const onFocus = () => {
      if (!baseResultRef.current) return;
      void checkInputsStale(fingerprintsRef.current).then((res) => {
        setStaleInputs(res);
      });
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  const handleRefresh = useCallback(async () => {
    if (!confirmDiscard()) return;
    setRestartBackup(null);
    await Promise.all([basePath, leftPath, rightPath].map((k) => reloadFromDisk(k)));
    await runMerge(true);
  }, [confirmDiscard, basePath, leftPath, rightPath, runMerge]);

  const handleRepickMissing = useCallback(async () => {
    const nextInputs = { ...session.inputs };
    if (!leftPath) {
      const picked = await pickFile("Select Left File");
      if (picked) {
        setLeftPath(picked);
        nextInputs.left = makeSessionInput("left", picked, undefined, "file");
      }
    }
    if (!basePath) {
      const picked = await pickFile("Select Base File");
      if (picked) {
        setBasePath(picked);
        nextInputs.base = makeSessionInput("base", picked, undefined, "file");
      }
    }
    if (!rightPath) {
      const picked = await pickFile("Select Right File");
      if (picked) {
        setRightPath(picked);
        nextInputs.right = makeSessionInput("right", picked, undefined, "file");
      }
    }
    onUpdateSession({ inputs: nextInputs });
    setUnrestorable([]);
  }, [leftPath, basePath, rightPath, onUpdateSession, session.inputs]);

  recoveryRef.current = {
    retry: () => runMerge(true),
    reload: () => handleRefresh(),
    repick: handleRepickMissing,
    resetView: () => {
      setActiveRow(-1);
    },
  };

  const handleRestartMerge = useCallback(async () => {
    const rev = reviewStateRef.current;
    if (rev) {
      setRestartBackup({
        reviewState: rev,
        outputDoc: outputDocRef.current,
        ranges: segmentRangesRef.current,
      });
    }
    setRestartDialogOpen(false);
    await Promise.all([basePath, leftPath, rightPath].map((k) => reloadFromDisk(k)));
    await runMerge(true);
    setStatusMsg("Merge restarted.");
    setLiveActionAnnouncement("Merge restarted. Previous resolutions backed up for one step.");
  }, [basePath, leftPath, rightPath, runMerge]);

  const handleRestoreRestartBackup = useCallback(() => {
    if (!restartBackup || !baseResultRef.current) return;
    reviewStateRef.current = restartBackup.reviewState;
    outputDocRef.current = restartBackup.outputDoc;
    segmentRangesRef.current = restartBackup.ranges;
    setReviewState(restartBackup.reviewState);
    setOutputDoc(restartBackup.outputDoc);
    setSegmentRanges(restartBackup.ranges);
    setOutputDocKey((k) => k + 1);
    setDirty(isDocDirty(restartBackup.outputDoc, savedOutputDigestRef.current));
    setRestartBackup(null);
    setStatusMsg("Restored previous merge resolutions.");
    setLiveActionAnnouncement("Restored previous merge resolutions.");
  }, [restartBackup]);

  const guardedPath =
    (slot: "left" | "right" | "base", set: (v: string) => void) => (v: string) => {
      if (confirmDiscard()) {
        set(v);
        onUpdateSession({
          inputs: {
            ...session.inputs,
            ...(v ? { [slot]: makeSessionInput(slot, v, undefined, "file") } : { [slot]: undefined }),
          },
        });
      }
    };

  const toggleWordWrap = useCallback(() => {
    setWordWrap((prev) => {
      const next = !prev;
      onUpdateSession({ options: { wordWrap: next } });
      return next;
    });
  }, [onUpdateSession]);

  const scrollToSegment = useCallback(
    (segIdx: number, focusOutput = false) => {
      if (segIdx < 0) return;
      setReviewState((prev) => (prev ? { ...prev, cursor: segIdx } : prev));
      const rowIdx = mergeBundle?.segmentFirstRow[segIdx];
      if (rowIdx !== undefined && rowIdx >= 0) {
        setActiveRow(rowIdx);
        virtualRef.current?.scrollToIndex(rowIdx, "center");
      }
      const segRange = segmentRangesRef.current.find((r) => r.segIdx === segIdx);
      if (segRange) {
        outputEditorRef.current?.scrollToLine(segRange.startLine + 1);
        if (focusOutput) {
          const doc = outputDocRef.current;
          const starts = computeLineStarts(doc);
          const offset = lineColToOffset(doc, starts, segRange.startLine + 1, 0);
          outputEditorRef.current?.setSelection({ anchor: offset, head: offset });
          outputEditorRef.current?.focus();
        }
      }
    },
    [mergeBundle]
  );

  // Commit a review state transition that also updates affected output segments atomically.
  const commitReviewTransition = useCallback(
    (
      nextState: MergeReviewState,
      changedSegIndices: number[],
      message: string
    ) => {
      const base = baseResultRef.current;
      const prevReview = reviewStateRef.current;
      if (!base || !prevReview) return;

      const prevDoc = outputDocRef.current;
      const prevRanges = segmentRangesRef.current;
      let workingDoc = prevDoc;
      let workingRanges = prevRanges;

      // Sort indices descending or ascending — `applySegmentTakeToDoc` updates subsequent ranges cleanly.
      const sorted = [...new Set(changedSegIndices)].sort((a, b) => a - b);
      for (const segIdx of sorted) {
        const seg = base.segments[segIdx];
        const nextRev = nextState.segments[segIdx];
        if (!seg || !nextRev) continue;
        const isResolved = nextRev.resolution.kind !== "unresolved";
        const replacement =
          !isResolved && forceMarkersRef.current
            ? buildConflictMarkerLines(seg)
            : resolutionLines(seg, nextRev.resolution);
        const applied = applySegmentTakeToDoc(
          workingDoc,
          workingRanges,
          segIdx,
          replacement,
          base.trailing_newline
        );
        if (!applied) continue;
        workingDoc = applied.doc;
        workingRanges = applied.ranges.map((r) =>
          r.segIdx === segIdx ? { ...r, resolved: isResolved } : r
        );
      }

      const change = computeMinimalChange(prevDoc, workingDoc);
      mergeUndoRef.current.record({
        change,
        deleted: prevDoc.slice(change.from, change.to),
        selectionBefore: { anchor: change.from, head: change.from },
        selectionAfter: {
          anchor: change.from + change.insert.length,
          head: change.from + change.insert.length,
        },
        coalescable: false,
        metaBefore: {
          reviewSegments: prevReview.segments,
          cursor: prevReview.cursor,
          ranges: prevRanges,
        },
        metaAfter: {
          reviewSegments: nextState.segments,
          cursor: nextState.cursor,
          ranges: workingRanges,
        },
      });
      setHistoryTick((t) => t + 1);
      setRestartBackup(null);

      reviewStateRef.current = nextState;
      outputDocRef.current = workingDoc;
      segmentRangesRef.current = workingRanges;
      setReviewState(nextState);
      setOutputDoc(workingDoc);
      setSegmentRanges(workingRanges);
      if (workingDoc !== prevDoc) {
        outputEditorRef.current?.applyExternalChange(
          change,
          workingDoc,
          { anchor: change.from + change.insert.length, head: change.from + change.insert.length },
          false
        );
        setHasSavedCurrentOutput(false);
      }
      setDirty(isDocDirty(workingDoc, savedOutputDigestRef.current) || workingDoc !== prevDoc);

      const nextCounters = computeCounters(nextState);
      const announce =
        nextCounters.unresolvedCount === 0
          ? `${message}. All conflicts resolved.`
          : `${message}. ${nextCounters.unresolvedCount} unresolved ${
              nextCounters.unresolvedCount === 1 ? "conflict" : "conflicts"
            } remaining.`;
      setStatusMsg(message);
      setLiveActionAnnouncement(announce);
    },
    []
  );

  const handleResolveResolution = useCallback(
    (segIdx: number, resolution: Resolution) => {
      const base = baseResultRef.current;
      const rev = reviewStateRef.current;
      if (!base || !rev) return;
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      const label =
        resolution.kind === "left"
          ? `Took left for segment ${segIdx + 1}`
          : resolution.kind === "right"
            ? `Took right for segment ${segIdx + 1}`
            : resolution.kind === "base"
              ? `Took base for segment ${segIdx + 1}`
              : resolution.kind === "both"
                ? `Took both (${resolution.order === "left-right" ? "L+R" : "R+L"}) for segment ${segIdx + 1}`
                : `Updated segment ${segIdx + 1}`;
      const next = applySingleResolution(rev, base, segIdx, resolution, label);
      commitReviewTransition(next, [segIdx], label);
    },
    [session.readOnly, commitReviewTransition]
  );

  const handleResolveChoice = useCallback(
    (segIdx: number, choice: MergeResolveChoice, bothOrder: "left-right" | "right-left" = "left-right") => {
      const resolution: Resolution =
        choice === "both" ? { kind: "both", order: bothOrder } : { kind: choice };
      handleResolveResolution(segIdx, resolution);
    },
    [handleResolveResolution]
  );

  const handleResetSegment = useCallback(
    (segIdx: number) => {
      const base = baseResultRef.current;
      const rev = reviewStateRef.current;
      if (!base || !rev) return;
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      const next = resetSegmentResolution(rev, base, segIdx);
      commitReviewTransition(next, [segIdx], `Reset segment ${segIdx + 1}`);
    },
    [session.readOnly, commitReviewTransition]
  );

  const handleToggleManualResolved = useCallback(
    (segIdx: number) => {
      const base = baseResultRef.current;
      const rev = reviewStateRef.current;
      if (!base || !rev) return;
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      const wasUnresolved = rev.segments[segIdx]?.resolution.kind === "unresolved";
      const next = toggleManualResolved(rev, base, segIdx);
      commitReviewTransition(
        next,
        [segIdx],
        wasUnresolved ? `Marked segment ${segIdx + 1} resolved` : `Marked segment ${segIdx + 1} unresolved`
      );
    },
    [session.readOnly, commitReviewTransition]
  );

  const handleToggleReviewed = useCallback(
    (segIdx: number) => {
      const rev = reviewStateRef.current;
      if (!rev) return;
      const next = toggleSegmentReviewed(rev, segIdx);
      if (next === rev) return;
      const nowReviewed = next.segments[segIdx]?.reviewed;
      commitReviewTransition(
        next,
        [],
        nowReviewed ? `Marked segment ${segIdx + 1} reviewed` : `Unmarked segment ${segIdx + 1} reviewed`
      );
    },
    [commitReviewTransition]
  );

  const handleNoteChange = useCallback((segIdx: number, note: string) => {
    setReviewState((prev) => (prev ? setSegmentNote(prev, segIdx, note) : prev));
  }, []);

  const handleToggleForceMarkers = useCallback(() => {
    const base = baseResultRef.current;
    const rev = reviewStateRef.current;
    if (!base || !rev) {
      setForceMarkers((v) => !v);
      return;
    }
    try {
      assertSessionUnlocked(session.readOnly);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return;
    }
    const nextMarkers = !forceMarkersRef.current;
    forceMarkersRef.current = nextMarkers;
    setForceMarkers(nextMarkers);

    const derivedResult: MergeResult = {
      ...base,
      segments: deriveResolvedSegments(base, rev.segments),
    };
    const next = buildInitialMergeOutput(derivedResult, nextMarkers);
    const prevDoc = outputDocRef.current;
    const prevRanges = segmentRangesRef.current;
    const change = computeMinimalChange(prevDoc, next.doc);
    mergeUndoRef.current.record({
      change,
      deleted: prevDoc.slice(change.from, change.to),
      selectionBefore: { anchor: 0, head: 0 },
      selectionAfter: { anchor: 0, head: 0 },
      coalescable: false,
      metaBefore: { reviewSegments: rev.segments, cursor: rev.cursor, ranges: prevRanges },
      metaAfter: { reviewSegments: rev.segments, cursor: rev.cursor, ranges: next.ranges },
    });
    setHistoryTick((t) => t + 1);
    outputDocRef.current = next.doc;
    segmentRangesRef.current = next.ranges;
    setOutputDoc(next.doc);
    setSegmentRanges(next.ranges);
    outputEditorRef.current?.applyExternalChange(change, next.doc, { anchor: 0, head: 0 }, false);
    setDirty(isDocDirty(next.doc, savedOutputDigestRef.current));
  }, [session.readOnly]);

  const handleOutputDocChange = useCallback((nextDoc: string, change?: TextChange) => {
    const base = baseResultRef.current;
    const rev = reviewStateRef.current;
    const prevDoc = outputDocRef.current;
    const effectiveChange: TextChange = change ?? {
      from: 0,
      to: prevDoc.length,
      insert: nextDoc,
    };
    const prevRanges = segmentRangesRef.current;
    const nextRanges = remapSegmentRanges(prevRanges, prevDoc, effectiveChange);

    let nextReviewSegments = rev?.segments ?? [];
    if (base && rev) {
      const prevLines = splitLogicalLines(prevDoc);
      const nextLines = splitLogicalLines(nextDoc);
      const updated = rev.segments.slice();
      let reviewChanged = false;

      for (let i = 0; i < nextRanges.length; i++) {
        const nr = nextRanges[i];
        const pr = prevRanges[i];
        const curSegRev = updated[nr.segIdx];
        if (!curSegRev || curSegRev.changeType === "stable") continue;

        const beforeSegLines = pr ? prevLines.slice(pr.startLine, pr.endLine) : [];
        const afterSegLines = nextLines.slice(nr.startLine, nr.endLine);

        if (!arraysEqual(beforeSegLines, afterSegLines)) {
          updated[nr.segIdx] = {
            ...curSegRev,
            resolution: { kind: "custom", lines: afterSegLines },
            auto: false,
          };
          nextRanges[i] = { ...nr, resolved: true };
          reviewChanged = true;
        }
      }

      if (reviewChanged) {
        nextReviewSegments = recomputeOutputRanges(base, updated);
      }

      mergeUndoRef.current.record({
        change: effectiveChange,
        deleted: prevDoc.slice(effectiveChange.from, effectiveChange.to),
        selectionBefore: { anchor: effectiveChange.from, head: effectiveChange.from },
        selectionAfter: {
          anchor: effectiveChange.from + effectiveChange.insert.length,
          head: effectiveChange.from + effectiveChange.insert.length,
        },
        coalescable: false,
        metaBefore: {
          reviewSegments: rev.segments,
          cursor: rev.cursor,
          ranges: prevRanges,
        },
        metaAfter: {
          reviewSegments: nextReviewSegments,
          cursor: rev.cursor,
          ranges: nextRanges,
        },
      });
      setHistoryTick((t) => t + 1);
      setRestartBackup(null);

      if (reviewChanged) {
        const nextState = { ...rev, segments: nextReviewSegments };
        reviewStateRef.current = nextState;
        setReviewState(nextState);
      }
    }

    outputDocRef.current = nextDoc;
    segmentRangesRef.current = nextRanges;
    setOutputDoc(nextDoc);
    setSegmentRanges(nextRanges);
    setHasSavedCurrentOutput(false);
    setDirty(isDocDirty(nextDoc, savedOutputDigestRef.current));
  }, []);

  const handleMergeUndo = useCallback((): boolean => {
    const rev = reviewStateRef.current;
    if (!rev) return false;
    try {
      assertSessionUnlocked(session.readOnly);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    }
    const undone = mergeUndoRef.current.undo(outputDocRef.current);
    if (!undone) return false;

    setHistoryTick((t) => t + 1);
    const prevDoc = outputDocRef.current;
    outputDocRef.current = undone.doc;
    setOutputDoc(undone.doc);
    if (undone.doc !== prevDoc) {
      outputEditorRef.current?.applyExternalChange(
        undone.change,
        undone.doc,
        undone.selection,
        false
      );
      setHasSavedCurrentOutput(false);
    }

    if (undone.meta) {
      segmentRangesRef.current = undone.meta.ranges;
      setSegmentRanges(undone.meta.ranges);
      const nextState: MergeReviewState = {
        ...rev,
        segments: undone.meta.reviewSegments,
        cursor: undone.meta.cursor,
      };
      reviewStateRef.current = nextState;
      setReviewState(nextState);
      const nextCounters = computeCounters(nextState);
      setLiveActionAnnouncement(
        `Undid last action. ${nextCounters.unresolvedCount} unresolved remaining.`
      );
    }
    setDirty(isDocDirty(undone.doc, savedOutputDigestRef.current));
    setStatusMsg("Undid merge action.");
    return true;
  }, [session.readOnly]);

  const handleMergeRedo = useCallback((): boolean => {
    const rev = reviewStateRef.current;
    if (!rev) return false;
    try {
      assertSessionUnlocked(session.readOnly);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    }
    const redone = mergeUndoRef.current.redo(outputDocRef.current);
    if (!redone) return false;

    setHistoryTick((t) => t + 1);
    const prevDoc = outputDocRef.current;
    outputDocRef.current = redone.doc;
    setOutputDoc(redone.doc);
    if (redone.doc !== prevDoc) {
      outputEditorRef.current?.applyExternalChange(
        redone.change,
        redone.doc,
        redone.selection,
        false
      );
      setHasSavedCurrentOutput(false);
    }

    if (redone.meta) {
      segmentRangesRef.current = redone.meta.ranges;
      setSegmentRanges(redone.meta.ranges);
      const nextState: MergeReviewState = {
        ...rev,
        segments: redone.meta.reviewSegments,
        cursor: redone.meta.cursor,
      };
      reviewStateRef.current = nextState;
      setReviewState(nextState);
      const nextCounters = computeCounters(nextState);
      setLiveActionAnnouncement(
        `Redid action. ${nextCounters.unresolvedCount} unresolved remaining.`
      );
    }
    setDirty(isDocDirty(redone.doc, savedOutputDigestRef.current));
    setStatusMsg("Redid merge action.");
    return true;
  }, [session.readOnly]);

  const applyOutputReplaceTransaction = useCallback(
    (nextDoc: string, change: TextChange, nextSelection: EditorSelection, message: string) => {
      const base = baseResultRef.current;
      const rev = reviewStateRef.current;
      if (!base || !rev) return;
      const prevDoc = outputDocRef.current;
      const prevRanges = segmentRangesRef.current;
      const currentEffective = deriveResolvedSegments(base, rev.segments);
      const remapped = remapSegmentRanges(prevRanges, prevDoc, change);
      const reeval = reevaluateMergeConflicts(prevDoc, nextDoc, currentEffective, remapped);

      const nextReviewSegs = rev.segments.map((sr, i) => {
        const eff = reeval.segments[i];
        if (!eff || sr.changeType === "stable") return sr;
        if (!eff.resolved) {
          return { ...sr, resolution: { kind: "unresolved" as const }, auto: false };
        }
        if (sr.resolution.kind === "unresolved" && eff.resolved) {
          return { ...sr, resolution: { kind: "custom" as const, lines: eff.output }, auto: false };
        }
        return sr;
      });
      const recomputedSegs = recomputeOutputRanges(base, nextReviewSegs);
      const nextState: MergeReviewState = { ...rev, segments: recomputedSegs };

      mergeUndoRef.current.record({
        change,
        deleted: prevDoc.slice(change.from, change.to),
        selectionBefore: outputEditorRef.current?.getSelection() ?? { anchor: change.from, head: change.from },
        selectionAfter: nextSelection,
        coalescable: false,
        metaBefore: { reviewSegments: rev.segments, cursor: rev.cursor, ranges: prevRanges },
        metaAfter: { reviewSegments: recomputedSegs, cursor: nextState.cursor, ranges: reeval.ranges },
      });
      setHistoryTick((t) => t + 1);

      reviewStateRef.current = nextState;
      outputDocRef.current = nextDoc;
      segmentRangesRef.current = reeval.ranges;
      setReviewState(nextState);
      setOutputDoc(nextDoc);
      setSegmentRanges(reeval.ranges);
      outputEditorRef.current?.applyExternalChange(change, nextDoc, nextSelection, false);

      const shiftedBms = adjustBookmarksForEdit(bookmarksRef.current, "output", prevDoc, change, nextDoc);
      if (shiftedBms !== bookmarksRef.current) {
        persistBookmarks(shiftedBms, {
          left: leftMergeDoc,
          right: rightMergeDoc,
          output: nextDoc,
        });
      }

      setHasSavedCurrentOutput(false);
      setDirty(isDocDirty(nextDoc, savedOutputDigestRef.current));
      setStatusMsg(message);
      search.recomputeNow({ left: leftMergeDoc, right: rightMergeDoc, output: nextDoc });
    },
    [leftMergeDoc, rightMergeDoc, persistBookmarks, search]
  );

  const handleReplaceOne = useCallback(() => {
    try {
      assertSessionUnlocked(session.readOnly);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return;
    }
    const match = search.activeMatch ?? search.result?.matches[0];
    if (!match || match.pane !== "output") return;
    const rep = computeReplaceOne(outputDocRef.current, match, search.query, search.replacement);
    if (!rep) return;
    const nextPos = rep.change.from + rep.change.insert.length;
    search.followOffset("output", nextPos);
    applyOutputReplaceTransaction(
      rep.nextDoc,
      rep.change,
      { anchor: nextPos, head: nextPos },
      "Replaced match in merge output."
    );
  }, [session.readOnly, search, applyOutputReplaceTransaction]);

  const handleReplaceAll = useCallback(() => {
    try {
      assertSessionUnlocked(session.readOnly);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return;
    }
    if (search.query.scope !== "output") return;
    const sel = search.query.inSelection ? searchSelections.output : undefined;
    const rep = computeReplaceAll(outputDocRef.current, search.query, search.replacement, sel);
    if (!rep) return;
    const nextPos = rep.change.from + rep.change.insert.length;
    applyOutputReplaceTransaction(
      rep.nextDoc,
      rep.change,
      { anchor: nextPos, head: nextPos },
      `Replaced ${rep.count.toLocaleString()} ${rep.count === 1 ? "match" : "matches"} in merge output.`
    );
  }, [session.readOnly, search, searchSelections.output, applyOutputReplaceTransaction]);

  const currentOutputLine = useCallback((): { line: number; lineText: string } => {
    const doc = outputDocRef.current;
    const starts = computeLineStarts(doc);
    const sel = outputEditorRef.current?.getSelection() ?? { anchor: 0, head: 0 };
    const { line } = offsetToLineCol(starts, sel.head);
    return { line, lineText: getLineText(doc, starts, line).slice(0, 200) };
  }, []);

  const handleToggleBookmarkCurrent = useCallback(
    (slot?: number) => {
      const { line, lineText } = currentOutputLine();
      const next =
        slot !== undefined
          ? toggleNumberedBookmark(bookmarksRef.current, "output", line, slot, lineText)
          : toggleUnnumberedBookmark(bookmarksRef.current, "output", line, lineText);
      persistBookmarks(next);
      setStatusMsg(
        slot !== undefined
          ? `Toggled bookmark #${slot} at output:${line}.`
          : `Toggled bookmark at output:${line}.`
      );
    },
    [currentOutputLine, persistBookmarks]
  );

  const handleCycleBookmark = useCallback(
    (dir: "next" | "prev") => {
      const { line } = currentOutputLine();
      const nextBm = cycleBookmark(bookmarksRef.current, "output", line, dir);
      if (!nextBm) {
        setStatusMsg("No bookmarks in this session.");
        return;
      }
      jumpToMergeLocation(nextBm.pane, nextBm.line, 1);
      setStatusMsg(
        `Jumped to bookmark${nextBm.slot !== undefined ? ` #${nextBm.slot}` : ""} (${nextBm.pane}:${nextBm.line}).`
      );
    },
    [currentOutputLine, jumpToMergeLocation]
  );

  const handleReanchorBookmarks = useCallback(() => {
    const res = reanchorBookmarks(bookmarksRef.current, {
      left: leftMergeDoc,
      right: rightMergeDoc,
      output: outputDocRef.current,
    });
    persistBookmarks(res.bookmarks);
    setStatusMsg(
      res.reanchoredCount > 0
        ? `Re-anchored ${res.reanchoredCount} bookmark(s).`
        : "No moved bookmarks could be matched automatically."
    );
  }, [leftMergeDoc, rightMergeDoc, persistBookmarks]);

  const handleClearBookmarks = useCallback(() => {
    persistBookmarks([]);
    setStatusMsg("Cleared all bookmarks.");
  }, [persistBookmarks]);

  const goToSegmentMode = useCallback(
    (dir: "next" | "prev", mode: "unresolved" | "filtered" | "auto") => {
      const base = baseResultRef.current;
      const rev = reviewStateRef.current;
      if (!base || !rev) return;
      const nextIdx = navigateSegments(base, rev, dir, mode);
      if (nextIdx >= 0) {
        scrollToSegment(nextIdx, false);
      }
    },
    [scrollToSegment]
  );

  const goToConflict = useCallback(
    (dir: "next" | "prev") => {
      const rev = reviewStateRef.current;
      if (rev?.filter === "auto") {
        goToSegmentMode(dir, "auto");
        return;
      }
      goToSegmentMode(dir, "unresolved");
    },
    [goToSegmentMode]
  );

  // Bulk actions: always show count + preview confirmation & operate on filter/selection.
  const handleRequestBulkResolve = useCallback(
    (scope: "filter" | "selected" | "filter-unresolved", resolution: Resolution) => {
      const base = baseResultRef.current;
      const rev = reviewStateRef.current;
      if (!base || !rev) return;
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      const plan = planBulkResolution(base, rev, scope);
      if (plan.totalCount === 0) {
        setStatusMsg("No matching segments to resolve in current scope.");
        return;
      }
      const scopeLabel =
        scope === "selected"
          ? `${plan.totalCount} selected segment(s)`
          : scope === "filter-unresolved"
            ? `Unresolved in "${rev.filter}" filter`
            : `All segments in "${rev.filter}" filter`;
      setPendingBulk({ scope, scopeLabel, resolution });
    },
    [session.readOnly]
  );

  const handleConfirmBulkResolve = useCallback(() => {
    const base = baseResultRef.current;
    const rev = reviewStateRef.current;
    if (!base || !rev || !pendingBulk) return;
    const plan = planBulkResolution(base, rev, pendingBulk.scope);
    const label = `Resolved ${plan.totalCount} segment(s) with ${pendingBulk.resolution.kind}`;
    const next = applyBulkResolution(rev, base, plan.targetIndices, pendingBulk.resolution, label);
    setPendingBulk(null);
    commitReviewTransition(next, plan.targetIndices, label);
  }, [pendingBulk, commitReviewTransition]);

  const handleBulkMarkReviewed = useCallback(
    (scope: "filter" | "selected") => {
      const base = baseResultRef.current;
      const rev = reviewStateRef.current;
      if (!base || !rev) return;
      const plan = planBulkResolution(base, rev, scope);
      if (plan.totalCount === 0) return;
      const next = applyBulkMarkReviewed(rev, plan.targetIndices, true);
      commitReviewTransition(next, [], `Marked ${plan.totalCount} segment(s) reviewed`);
    },
    [commitReviewTransition]
  );

  const handleRequestResetAll = useCallback(() => {
    const base = baseResultRef.current;
    const rev = reviewStateRef.current;
    if (!base || !rev) return;
    try {
      assertSessionUnlocked(session.readOnly);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return;
    }
    const { manualCount, customCount } = countManualResolutions(rev);
    if (
      !window.confirm(
        `Reset all resolutions back to engine defaults? (${manualCount} manual resolution(s)${
          customCount > 0 ? `, including ${customCount} custom edit(s)` : ""
        }). This can be undone in one step.`
      )
    ) {
      return;
    }
    const next = applyResetAllResolutions(rev, base);
    const changed: number[] = [];
    for (let i = 0; i < next.segments.length; i++) {
      if (next.segments[i].resolution !== rev.segments[i].resolution) changed.push(i);
    }
    commitReviewTransition(next, changed, "Reset all resolutions to engine defaults");
  }, [session.readOnly, commitReviewTransition]);

  // Multi-selection in queue.
  const handleToggleMultiSelect = useCallback(
    (segIdx: number, shiftKey: boolean) => {
      setReviewState((prev) => {
        if (!prev) return prev;
        const selected = new Set(prev.selectedIndices);
        if (shiftKey && lastSelectionAnchorRef.current !== null) {
          const anchor = lastSelectionAnchorRef.current;
          const visible = queueItems.map((it) => it.index);
          const aPos = visible.indexOf(anchor);
          const bPos = visible.indexOf(segIdx);
          if (aPos >= 0 && bPos >= 0) {
            const [lo, hi] = aPos <= bPos ? [aPos, bPos] : [bPos, aPos];
            for (let i = lo; i <= hi; i++) selected.add(visible[i]);
            return { ...prev, selectedIndices: [...selected] };
          }
        }
        if (selected.has(segIdx)) selected.delete(segIdx);
        else selected.add(segIdx);
        lastSelectionAnchorRef.current = segIdx;
        return { ...prev, selectedIndices: [...selected] };
      });
    },
    [queueItems]
  );

  // Guarded Save path via `@/lib/fs` (`writePath`) & `saveMergeOutput`.
  const executeSave = useCallback(
    async (params: {
      mode: MergeSaveMode;
      encoding: MergeEncoding;
      lineEnding: MergeLineEnding;
      backupBeforeOverwrite: boolean;
      saveWithMarkers: boolean;
      markerLabels?: ConflictMarkerLabels;
      allowEmptyOverwrite: boolean;
    }): Promise<boolean> => {
      const base = baseResultRef.current;
      const rev = reviewStateRef.current;
      if (!base || !rev) return false;

      // Always re-check inputs on disk before saving.
      const freshStale = await checkInputsStale(fingerprintsRef.current);
      setStaleInputs(freshStale);

      const curCounters = computeCounters(rev);
      const content =
        params.saveWithMarkers && curCounters.unresolvedCount > 0 && !forceMarkersRef.current
          ? buildOutputWithConflictMarkers(
              base,
              rev.segments,
              params.markerLabels,
              outputDocRef.current,
              segmentRangesRef.current
            )
          : outputDocRef.current;

      const suggestedName = rightPath ? displayName(rightPath) : "merged.txt";
      const parentFolderMerge = session.options?.parentFolderMerge as
        | ParentFolderMergeRef
        | undefined;
      if (parentFolderMerge && params.mode === "save") {
        assertSessionUnlocked(session.readOnly);
        if (curCounters.unresolvedCount > 0 && !params.saveWithMarkers) {
          throw new Error(
            `Resolve ${curCounters.unresolvedCount} remaining conflict(s) before saving back to Folder Merge.`
          );
        }
        commitChildMergeResult(parentFolderMerge, {
          mergedText: content,
          encoding: params.encoding === "utf-8-bom" ? "utf-8" : params.encoding,
          bom: params.encoding === "utf-8-bom" || params.encoding === "utf-16le" || params.encoding === "utf-16be",
          lineEnding: params.lineEnding === "crlf" ? "\r\n" : params.lineEnding === "cr" ? "\r" : "\n",
          finalNewline: content.endsWith("\n") || content.endsWith("\r"),
          hasConflictMarkers: curCounters.unresolvedCount > 0,
          resolved: curCounters.unresolvedCount === 0,
        });
        setError(null);
        savedOutputDigestRef.current = digestDoc(outputDocRef.current);
        setDirty(false);
        setHasSavedCurrentOutput(true);
        setStatusMsg(`Saved merge resolution back to Folder Merge (${parentFolderMerge.relPath}).`);
        setLiveActionAnnouncement(
          `Saved resolution back to Folder Merge for ${parentFolderMerge.relPath}.`
        );
        return true;
      }

      const targetHadContent = (fingerprintsRef.current.right?.size ?? 1) > 0;

      const res = await saveMergeOutput({
        mode: params.mode,
        targetPath: rightPath || null,
        suggestedName,
        content,
        encoding: params.encoding,
        lineEnding: params.lineEnding,
        locked: Boolean(session.readOnly),
        unresolvedCount: curCounters.unresolvedCount,
        allowConflicts: params.saveWithMarkers,
        backupBeforeOverwrite: params.backupBeforeOverwrite,
        stale: freshStale,
        targetHadContent,
        allowEmptyOverwrite: params.allowEmptyOverwrite,
        originalTargetText: rightMergeDoc,
      });

      if (!res.saved || res.cancelled) return false;

      setError(null);
      setLastSaveResult(res);
      if (res.clearsDirty) {
        savedOutputDigestRef.current = digestDoc(outputDocRef.current);
        setDirty(false);
        setHasSavedCurrentOutput(true);
        // Refresh right fingerprint so our own save does not immediately trigger stale warning.
        if (rightPath) {
          const updatedFps = await fingerprintInputs({
            base: basePath,
            left: leftPath,
            right: rightPath,
          });
          setFingerprints(updatedFps);
          fingerprintsRef.current = updatedFps;
        }
      }
      setStatusMsg(
        res.mode === "download"
          ? `Downloaded ${res.displayName} (${res.bytesWritten.toLocaleString()} bytes)`
          : params.mode === "save-copy"
            ? `Saved copy to ${res.displayName} (${res.bytesWritten.toLocaleString()} bytes)`
            : `Saved ${res.displayName} (${res.bytesWritten.toLocaleString()} bytes)`
      );
      setLiveActionAnnouncement(`Write complete for ${res.displayName}, ${res.bytesWritten} bytes.`);
      return true;
    },
    [basePath, leftPath, rightPath, rightMergeDoc, session.options?.parentFolderMerge, session.readOnly]
  );

  // Quick Save Output (toolbar button & Ctrl+S).
  const performQuickSave = useCallback(
    async (allowUnresolved: boolean): Promise<boolean> => {
      const base = baseResultRef.current;
      const rev = reviewStateRef.current;
      if (!base || !rev) return false;
      const curCounters = computeCounters(rev);
      if (curCounters.unresolvedCount > 0 && !allowUnresolved) {
        setError(`Resolve ${curCounters.unresolvedCount} remaining conflict(s) before saving.`);
        return false;
      }
      if (curCounters.unresolvedCount > 0 && allowUnresolved) {
        if (
          !window.confirm(
            `${curCounters.unresolvedCount} unresolved conflict(s) remain. Save output with conflicts anyway?`
          )
        ) {
          return false;
        }
      }
      const targetHadContent = (fingerprintsRef.current.right?.size ?? 1) > 0;
      let allowEmptyOverwrite = false;
      if (outputDocRef.current.length === 0 && targetHadContent) {
        if (!window.confirm("Merged output is empty while the target file has content. Overwrite anyway?")) {
          return false;
        }
        allowEmptyOverwrite = true;
      }
      try {
        return await executeSave({
          mode: "save",
          encoding: saveEncoding,
          lineEnding: saveLineEnding,
          backupBeforeOverwrite: backupBeforeSave,
          saveWithMarkers: allowUnresolved,
          allowEmptyOverwrite,
        });
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return false;
      }
    },
    [executeSave, saveEncoding, saveLineEnding, backupBeforeSave]
  );

  const handleSave = useCallback(() => performQuickSave(false), [performQuickSave]);

  const handleDownloadBackupSnapshot = useCallback(() => {
    const bytes = lastSaveResult?.backupBytes;
    if (!bytes) return;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = new Blob([copy], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${rightPath ? displayName(rightPath) : "merged.txt"}.bak`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }, [lastSaveResult, rightPath]);

  const handleGenerateReport = useCallback(
    async (options: MergeReportOptions) => {
      const base = baseResultRef.current!;
      const rev = reviewStateRef.current!;
      return buildMergeReportData({
        result: base,
        reviewState: rev,
        outputDoc: outputDocRef.current,
        encoding: saveEncoding,
        lineEnding: saveLineEnding,
        saved: hasSavedCurrentOutput && !dirty,
        savedPath: hasSavedCurrentOutput && !dirty ? (lastSaveResult?.path ?? rightPath) : null,
        savedAt: hasSavedCurrentOutput && !dirty ? (lastSaveResult?.savedAt ?? null) : null,
        sources: {
          base: { fp: fingerprints.base, displayName: basePath ? displayName(basePath) : "base", path: basePath },
          left: { fp: fingerprints.left, displayName: leftPath ? displayName(leftPath) : "left", path: leftPath },
          right: { fp: fingerprints.right, displayName: rightPath ? displayName(rightPath) : "right", path: rightPath },
        },
        options,
      });
    },
    [saveEncoding, saveLineEnding, hasSavedCurrentOutput, dirty, lastSaveResult, fingerprints, basePath, leftPath, rightPath]
  );

  useEffect(() => {
    if (!activeTabId) return;
    setTabDirty(activeTabId, dirty);
  }, [activeTabId, dirty, setTabDirty]);

  useEffect(() => {
    if (!activeTabId) return;
    return registerTabSaveHandler(activeTabId, handleSave);
  }, [activeTabId, handleSave]);

  useReportSource(session.id, async () => {
    if (!baseResultRef.current || !reviewStateRef.current) return null;
    const data = await handleGenerateReport({
      includeUnchanged: true,
      includePreviews: true,
      maxPreviewLines: 4,
      includeHashes: true,
    });
    return {
      kind: "merge",
      input: {
        data,
        sessionName: session.title,
      },
    };
  });

  // Modal second-key capture only while the bookmark chord (Mod+K) is awaiting its follow-up key.
  useEffect(() => {
    if (!bookmarkChordActive) return;
    const clearChord = () => {
      setBookmarkChordActive(false);
      if (bookmarkChordTimerRef.current) {
        clearTimeout(bookmarkChordTimerRef.current);
        bookmarkChordTimerRef.current = null;
      }
    };

    const handler = (e: KeyboardEvent) => {
      if (!bookmarkChordRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      clearChord();
      if (e.key === "Escape") return;
      if (e.key >= "0" && e.key <= "9") {
        handleToggleBookmarkCurrent(Number(e.key));
        return;
      }
      if (e.key === "Enter") {
        handleToggleBookmarkCurrent();
        return;
      }
      const lowerChord = e.key.toLowerCase();
      if (lowerChord === "j" || e.key === "ArrowDown") {
        handleCycleBookmark("next");
        return;
      }
      if (lowerChord === "k" || e.key === "ArrowUp") {
        handleCycleBookmark("prev");
      }
    };
    window.addEventListener("keydown", handler, true);
    return () => {
      window.removeEventListener("keydown", handler, true);
    };
  }, [bookmarkChordActive, handleToggleBookmarkCurrent, handleCycleBookmark]);

  useEffect(() => {
    return () => {
      if (bookmarkChordTimerRef.current) {
        clearTimeout(bookmarkChordTimerRef.current);
        bookmarkChordTimerRef.current = null;
      }
    };
  }, []);

  // Wire Text Merge shortcuts & actions through the shared CommandRegistry
  useCommandHandlers(
    {
      "search.find": {
        run: () => {
          search.openFind(false);
          setFindFocusToken((t) => t + 1);
        },
      },
      "search.replace": {
        run: () => {
          search.openFind(true);
          setFindFocusToken((t) => t + 1);
          setReplaceFocusToken((t) => t + 1);
        },
      },
      "search.goto": {
        run: () => setGoToOpen(true),
      },
      "search.nextMatch": {
        run: () => search.nextMatch(),
      },
      "search.prevMatch": {
        run: () => search.prevMatch(),
      },
      "search.bookmarkChord": {
        run: () => {
          setBookmarkChordActive(true);
          setStatusMsg("Bookmark chord: press 0–9 or Enter to toggle, J/K to cycle.");
          if (bookmarkChordTimerRef.current) clearTimeout(bookmarkChordTimerRef.current);
          bookmarkChordTimerRef.current = setTimeout(() => {
            setBookmarkChordActive(false);
            bookmarkChordTimerRef.current = null;
          }, 2500);
        },
      },
      "compare.nextDiff": {
        run: () => goToConflict("next"),
      },
      "compare.prevDiff": {
        run: () => goToConflict("prev"),
      },
      "edit.undo": {
        enabled: () => (session.readOnly ? "commands.reason.readOnly" : true),
        run: () => {
          handleMergeUndo();
        },
      },
      "edit.redo": {
        enabled: () => (session.readOnly ? "commands.reason.readOnly" : true),
        run: () => {
          handleMergeRedo();
        },
      },
      "file.saveMerged": {
        enabled: () => (session.readOnly ? "commands.reason.readOnly" : true),
        run: async () => {
          await handleSave();
        },
      },
      "merge.takeLeft": {
        enabled: () => {
          if (session.readOnly) return "commands.reason.readOnly";
          const rev = reviewStateRef.current;
          const seg = rev && rev.cursor >= 0 ? rev.segments[rev.cursor] : null;
          return seg && seg.changeType !== "stable" ? true : "Select a merge conflict or change";
        },
        run: () => {
          const rev = reviewStateRef.current;
          const seg = rev && rev.cursor >= 0 ? rev.segments[rev.cursor] : null;
          if (seg && seg.changeType !== "stable") {
            handleResolveResolution(seg.index, { kind: "left" });
          }
        },
      },
      "merge.takeRight": {
        enabled: () => {
          if (session.readOnly) return "commands.reason.readOnly";
          const rev = reviewStateRef.current;
          const seg = rev && rev.cursor >= 0 ? rev.segments[rev.cursor] : null;
          return seg && seg.changeType !== "stable" ? true : "Select a merge conflict or change";
        },
        run: () => {
          const rev = reviewStateRef.current;
          const seg = rev && rev.cursor >= 0 ? rev.segments[rev.cursor] : null;
          if (seg && seg.changeType !== "stable") {
            handleResolveResolution(seg.index, { kind: "right" });
          }
        },
      },
      "merge.takeBase": {
        enabled: () => {
          if (session.readOnly) return "commands.reason.readOnly";
          const rev = reviewStateRef.current;
          const seg = rev && rev.cursor >= 0 ? rev.segments[rev.cursor] : null;
          return seg && seg.changeType !== "stable" ? true : "Select a merge conflict or change";
        },
        run: () => {
          const rev = reviewStateRef.current;
          const seg = rev && rev.cursor >= 0 ? rev.segments[rev.cursor] : null;
          if (seg && seg.changeType !== "stable") {
            handleResolveResolution(seg.index, { kind: "base" });
          }
        },
      },
      "merge.takeBoth": {
        enabled: () => {
          if (session.readOnly) return "commands.reason.readOnly";
          const rev = reviewStateRef.current;
          const seg = rev && rev.cursor >= 0 ? rev.segments[rev.cursor] : null;
          return seg && seg.changeType !== "stable" ? true : "Select a merge conflict or change";
        },
        run: () => {
          const rev = reviewStateRef.current;
          const seg = rev && rev.cursor >= 0 ? rev.segments[rev.cursor] : null;
          if (seg && seg.changeType !== "stable") {
            handleResolveResolution(seg.index, { kind: "both", order: "left-right" });
          }
        },
      },
      "merge.toggleReviewed": {
        enabled: () => {
          const rev = reviewStateRef.current;
          const seg = rev && rev.cursor >= 0 ? rev.segments[rev.cursor] : null;
          return seg && seg.changeType !== "stable" ? true : "Select a merge conflict or change";
        },
        run: () => {
          const rev = reviewStateRef.current;
          const seg = rev && rev.cursor >= 0 ? rev.segments[rev.cursor] : null;
          if (seg && seg.changeType !== "stable") {
            handleToggleReviewed(seg.index);
          }
        },
      },
      "merge.editSegment": {
        enabled: () => {
          if (session.readOnly) return "commands.reason.readOnly";
          const rev = reviewStateRef.current;
          const seg = rev && rev.cursor >= 0 ? rev.segments[rev.cursor] : null;
          return seg && seg.changeType !== "stable" ? true : "Select a merge conflict or change";
        },
        run: () => {
          const rev = reviewStateRef.current;
          const seg = rev && rev.cursor >= 0 ? rev.segments[rev.cursor] : null;
          if (seg && seg.changeType !== "stable") {
            scrollToSegment(seg.index, true);
          }
        },
      },
    },
    { view: "merge", priority: 10 }
  );

  const handleSelectRow = useCallback(
    (rowIndex: number) => {
      setActiveRow(rowIndex);
      const row = rows[rowIndex];
      if (row) {
        setReviewState((prev) => (prev ? { ...prev, cursor: row.segIdx } : prev));
      }
    },
    [rows]
  );

  const handleExpandStable = useCallback((segIdx: number) => {
    setReviewState((prev) =>
      prev
        ? {
            ...prev,
            expandedStable: { ...prev.expandedStable, [segIdx]: true },
          }
        : prev
    );
  }, []);

  const showBase = reviewState?.showBase ?? true;

  const renderMergeRow = useCallback(
    (row: MergeRow, index: number, meta: { isActive: boolean }, hScrollLeft: number) => (
      <MergeRowView
        row={row}
        index={index}
        fontSize={fontSize}
        lineHeight={lineHeight}
        wordWrap={wordWrap}
        isCurrentConflict={cursor === row.segIdx && !row.resolved}
        isCurrentSegment={cursor === row.segIdx && row.changeType !== "stable"}
        isActive={meta.isActive}
        showBase={showBase}
        readOnly={Boolean(session.readOnly)}
        horizontalScrollLeft={hScrollLeft}
        onResolve={handleResolveChoice}
        onSelectRow={handleSelectRow}
        onEditSegmentOutput={(segIdx) => scrollToSegment(segIdx, true)}
        onToggleReviewed={handleToggleReviewed}
        onToggleManualResolved={handleToggleManualResolved}
        onResetSegment={handleResetSegment}
        onExpandStable={handleExpandStable}
      />
    ),
    [
      fontSize,
      lineHeight,
      wordWrap,
      cursor,
      showBase,
      session.readOnly,
      handleResolveChoice,
      handleSelectRow,
      scrollToSegment,
      handleToggleReviewed,
      handleToggleManualResolved,
      handleResetSegment,
      handleExpandStable,
    ]
  );

  const liveAnnouncement =
    liveActionAnnouncement ||
    (!baseResult
      ? ""
      : counters.unresolvedCount === 0
        ? "All conflicts resolved"
        : `Conflict ${counters.currentConflictNumber} of ${counters.unresolvedCount}`);

  const canUndo = mergeUndoRef.current.canUndo();
  const canRedo = mergeUndoRef.current.canRedo();
  const outputLineCount = useMemo(() => countDocLines(outputDoc), [outputDoc]);
  const activeReview = reviewState && cursor >= 0 ? (reviewState.segments[cursor] ?? null) : null;
  const parentFolderMerge = session.options?.parentFolderMerge as ParentFolderMergeRef | undefined;
  const targetWritable = Boolean(parentFolderMerge) || !rightPath || isPathWritable(rightPath);

  const pendingBulkPlan = useMemo(() => {
    if (!pendingBulk || !baseResult || !reviewState) return null;
    return planBulkResolution(baseResult, reviewState, pendingBulk.scope);
  }, [pendingBulk, baseResult, reviewState]);

  const manualCounts = useMemo(
    () => (reviewState ? countManualResolutions(reviewState) : { manualCount: 0, customCount: 0 }),
    [reviewState]
  );

  return (
    <ComparisonShell
      type="merge"
      sessionId={session.id}
      onResetLayout={() => {
        setReviewState((prev) => (prev ? setLayoutPreset(prev, "four-pane") : prev));
      }}
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={guardedPath("left", setLeftPath)}
      onRightPathChange={guardedPath("right", setRightPath)}
      basePath={basePath}
      onBasePathChange={guardedPath("base", setBasePath)}
      readOnly={session.readOnly}
      onRefresh={handleRefresh}
      loading={job.running}
      progress={job.visibleProgress}
      onCancel={job.cancel}
      stale={job.stale || staleInputs.stale}
      confirmLeave={confirmDiscard}
      toolbar={
        <>
          <ToolButton
            title={showQueue ? "Hide conflict queue" : "Show conflict queue"}
            active={showQueue}
            onClick={() => setShowQueue((v) => !v)}
          >
            <ListChecks size={15} /> Queue
          </ToolButton>
          <ToolSeparator />
          <ToolButton
            title="Previous unresolved (Alt+↑)"
            onClick={() => goToConflict("prev")}
            disabled={counters.unresolvedCount === 0 && reviewState?.filter !== "auto"}
          >
            <ChevronUp size={16} />
          </ToolButton>
          <ToolButton
            title="Next unresolved (Alt+↓)"
            onClick={() => goToConflict("next")}
            disabled={counters.unresolvedCount === 0 && reviewState?.filter !== "auto"}
          >
            <ChevronDown size={16} />
          </ToolButton>
          <span
            data-testid="merge-toolbar-counter"
            className="text-xs text-bc-text-muted px-1 tabular-nums"
          >
            {counters.unresolvedCount > 0
              ? `${counters.currentConflictNumber}/${counters.unresolvedCount} unresolved`
              : "No unresolved conflicts"}
          </span>
          {counters.autoResolvedCount > 0 && (
            <ToolButton
              title="Step through engine auto-resolved changes"
              active={reviewState?.filter === "auto"}
              onClick={() => {
                setShowQueue(true);
                setReviewState((prev) => (prev ? { ...prev, filter: "auto" } : prev));
                goToSegmentMode("next", "auto");
              }}
            >
              <Sparkles size={13} /> Auto ({counters.autoResolvedCount})
            </ToolButton>
          )}
          <ToolSeparator />
          <select
            aria-label="Merge display filter"
            title="Filter merge segments"
            data-testid="merge-visibility-select"
            value={mergeVisibility}
            onChange={(e) => updateMergeVisibility(e.target.value as MergeVisibility)}
            className="rounded-md border border-bc-border bg-bc-bg px-1.5 py-1 text-xs text-bc-text"
          >
            <option value="all">All segments</option>
            <option value="changes">Changes only</option>
            <option value="conflicts">Conflicts only</option>
            <option value="left">Left changes</option>
            <option value="right">Right changes</option>
            <option value="mergeable">Mergeable</option>
            <option value="unchanged">Unchanged</option>
          </select>
          <select
            aria-label="Merge layout preset"
            title="Layout preset"
            data-testid="merge-layout-select"
            value={reviewState?.layoutPreset ?? "four-pane"}
            onChange={(e) => {
              const nextPreset = e.target.value as MergeLayoutPreset;
              setReviewState((prev) => (prev ? setLayoutPreset(prev, nextPreset) : prev));
              const layoutPreset: LayoutPreset | null =
                nextPreset === "three-pane"
                  ? "merge-three-pane"
                  : nextPreset === "four-pane"
                    ? "merge-four-pane"
                    : nextPreset === "review"
                      ? "review"
                      : null;
              if (layoutPreset) {
                setLayoutPresetStore("merge", layoutPreset, session.id);
              }
            }}
            className="rounded-md border border-bc-border bg-bc-bg px-1.5 py-1 text-xs text-bc-text"
          >
            <option value="four-pane">4-pane</option>
            <option value="three-pane">3-pane (no Base)</option>
            <option value="focus-output">Focus Output</option>
            <option value="review">Review Cards</option>
          </select>
          <ToolButton
            title="Collapse unchanged stable segments"
            active={Boolean(reviewState?.collapseStable)}
            onClick={() =>
              setReviewState((prev) =>
                prev ? { ...prev, collapseStable: !prev.collapseStable, expandedStable: {} } : prev
              )
            }
            disabled={!baseResult}
          >
            <FoldVertical size={14} /> Collapse
          </ToolButton>
          {reviewState?.collapseStable && (
            <label className="inline-flex items-center gap-1 text-xs text-bc-text-muted px-1">
              <span>Ctx</span>
              <input
                type="number"
                min={0}
                max={20}
                data-testid="merge-context-lines-input"
                aria-label="Context lines around changes"
                value={reviewState.contextLines}
                onChange={(e) => {
                  const val = Math.max(0, Math.min(20, Number(e.target.value) || 0));
                  setReviewState((prev) => (prev ? { ...prev, contextLines: val } : prev));
                }}
                className="w-11 rounded border border-bc-border bg-bc-bg px-1 py-0.5 text-xs text-bc-text tabular-nums"
              />
            </label>
          )}
          {hiddenUnresolvedConflicts > 0 && (
            <button
              type="button"
              data-testid="hidden-conflicts-badge"
              onClick={() => updateMergeVisibility("conflicts")}
              title="Click to show hidden unresolved conflicts"
              className="inline-flex items-center gap-1 rounded-md border border-amber-400/60 bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300 hover:bg-amber-500/25"
            >
              <AlertTriangle size={12} />
              {hiddenUnresolvedConflicts} hidden{" "}
              {hiddenUnresolvedConflicts === 1 ? "conflict" : "conflicts"}
            </button>
          )}
          <ToolSeparator />
          <ToolButton
            title="Resolve unresolved conflicts in current filter with left"
            onClick={() => handleRequestBulkResolve("filter-unresolved", { kind: "left" })}
            disabled={counters.unresolvedCount === 0 || Boolean(session.readOnly)}
          >
            All → Left
          </ToolButton>
          <ToolButton
            title="Resolve unresolved conflicts in current filter with right"
            onClick={() => handleRequestBulkResolve("filter-unresolved", { kind: "right" })}
            disabled={counters.unresolvedCount === 0 || Boolean(session.readOnly)}
          >
            All → Right
          </ToolButton>
          <ToolSeparator />
          <ToolButton
            title="Undo merge output (Ctrl+Z)"
            onClick={() => handleMergeUndo()}
            disabled={!canUndo || Boolean(session.readOnly)}
          >
            <Undo2 size={16} />
          </ToolButton>
          <ToolButton
            title="Redo merge output (Ctrl+Shift+Z)"
            onClick={() => handleMergeRedo()}
            disabled={!canRedo || Boolean(session.readOnly)}
          >
            <Redo2 size={16} />
          </ToolButton>
          <ToolButton
            title="Insert conflict markers in output text"
            active={forceMarkers}
            onClick={handleToggleForceMarkers}
            disabled={!baseResult || Boolean(session.readOnly)}
          >
            <GitMerge size={16} /> Markers
          </ToolButton>
          <ToolButton
            title="Restart merge from source files"
            onClick={() => {
              if (manualCounts.manualCount > 0) setRestartDialogOpen(true);
              else void handleRestartMerge();
            }}
            disabled={!baseResult || Boolean(session.readOnly)}
          >
            <RotateCcw size={14} /> Restart
          </ToolButton>
          <ToolSeparator />
          <ToolButton title="Toggle word wrap" active={wordWrap} onClick={toggleWordWrap}>
            <WrapText size={16} />
          </ToolButton>
          <ToolButton
            title="Find / Replace (Ctrl+F)"
            active={search.open}
            onClick={() => {
              search.openFind(false);
              setFindFocusToken((t) => t + 1);
            }}
            disabled={!baseResult}
          >
            <Search size={15} />
          </ToolButton>
          <ToolButton
            title="Go to line (Ctrl+G)"
            active={goToOpen}
            onClick={() => setGoToOpen((v) => !v)}
            disabled={!baseResult}
          >
            <Navigation size={15} />
          </ToolButton>
          <BookmarksMenu
            bookmarks={bookmarks}
            chordActive={bookmarkChordActive}
            onToggleCurrent={() => handleToggleBookmarkCurrent()}
            onJump={(bm) => jumpToMergeLocation(bm.pane, bm.line, 1)}
            onReanchor={handleReanchorBookmarks}
            onClearAll={handleClearBookmarks}
          />
          <ToolSeparator />
          <ToolButton
            title="Generate merge report"
            onClick={() => setReportDialogOpen(true)}
            disabled={!baseResult}
          >
            <FileText size={15} /> Report
          </ToolButton>
          <ToolButton
            title={
              counters.unresolvedCount > 0
                ? "Resolve all conflicts before saving"
                : !targetWritable
                  ? "Target is read-only — use Save As"
                  : staleInputs.stale
                    ? "Inputs changed on disk — reload before saving"
                    : "Save merged output over the Right file"
            }
            onClick={() => void handleSave()}
            disabled={
              !baseResult ||
              counters.unresolvedCount > 0 ||
              Boolean(session.readOnly) ||
              !targetWritable ||
              staleInputs.stale
            }
          >
            <Save size={16} /> Save Output{dirty ? " •" : ""}
          </ToolButton>
          <ToolButton
            title="Save options, Save As, encoding, and backup"
            onClick={() => setSaveDialogMode("save-as")}
            disabled={!baseResult || Boolean(session.readOnly) || staleInputs.stale}
          >
            Save As…
          </ToolButton>
          {baseResult && counters.unresolvedCount > 0 && (
            <ToolButton
              title="Save output despite unresolved conflicts"
              onClick={() => void performQuickSave(true)}
              disabled={Boolean(session.readOnly) || staleInputs.stale}
            >
              <AlertTriangle size={14} className="text-amber-500" /> Save with conflicts
            </ToolButton>
          )}
        </>
      }
      footer={
        <div className="flex flex-wrap items-center gap-4">
          {baseResult && (
            <>
              <span>Segments: {counters.totalSegments}</span>
              <span className={clsx(counters.unresolvedCount > 0 ? "text-bc-diff" : "text-bc-equal")}>
                Unresolved: {counters.unresolvedCount}
              </span>
              <span>Auto: {counters.autoResolvedCount}</span>
              <span>User: {counters.userResolvedCount}</span>
              <span>Reviewed: {counters.reviewedCount}/{counters.nonStableCount}</span>
              <span>Output lines: {outputLineCount}</span>
              {baseResult.degraded && (
                <span className="text-amber-600 dark:text-amber-400">Approximate diff</span>
              )}
              {layoutApproximate && (
                <span
                  data-testid="layout-approximate-hint"
                  className="text-amber-600 dark:text-amber-400"
                >
                  Layout approximate while scrolling
                </span>
              )}
            </>
          )}
          {statusMsg && <span className="text-bc-equal">{statusMsg}</span>}
          {error && <span className="text-bc-diff">Error: {error}</span>}
        </div>
      }
    >
      <div className="flex h-full flex-col">
        <span className="sr-only" aria-live="polite" data-testid="merge-live-region">
          {liveAnnouncement}
        </span>
        <RestoreBanner
          names={unrestorable}
          sessionId={session.id}
          onRepick={() => void handleRepickMissing()}
        />
        {search.open && baseResult && (
          <FindReplaceBar
            query={search.query}
            replacement={search.replacement}
            result={search.result}
            error={search.error}
            searching={search.searching}
            activeIndex={search.activeIndex}
            showReplace={search.showReplace}
            readOnly={Boolean(session.readOnly)}
            replaceDisabledReason={
              search.query.scope !== "output"
                ? "Switch scope to Output to replace in merged text."
                : undefined
            }
            allowedScopes={["output", "left", "right", "both"]}
            focusToken={findFocusToken}
            focusReplaceToken={replaceFocusToken}
            onQueryChange={search.updateQuery}
            onReplacementChange={search.setReplacement}
            onToggleReplace={search.setShowReplace}
            onNext={search.nextMatch}
            onPrev={search.prevMatch}
            onReplaceOne={handleReplaceOne}
            onReplaceAll={handleReplaceAll}
            onClose={() => {
              search.closeFind();
              outputEditorRef.current?.focus();
            }}
          />
        )}
        {goToOpen && baseResult && (
          <GoToDialog
            docs={searchDocs}
            availablePanes={["output", "left", "right"]}
            defaultPane="output"
            onJump={(pane, line, column) => jumpToMergeLocation(pane, line, column)}
            onClose={() => setGoToOpen(false)}
          />
        )}
        <div className="flex-1 overflow-hidden">
          {error && !baseResult ? (
            <div className="flex items-center justify-center h-full text-bc-diff p-4 text-center">
              {error}
            </div>
          ) : !baseResult || !reviewState ? (
            job.running ? (
              <EmptyState kind="loading" title={tr("empty.loading.merging")} />
            ) : (
              <NoInputState mode="merge" />
            )
          ) : (
            <MergeWorkspace
              result={baseResult}
              rows={rows}
              maxPaneChars={mergeBundle?.maxPaneChars ?? 0}
              queueItems={queueItems}
              counters={counters}
              cursor={cursor}
              activeReview={activeReview}
              filter={reviewState.filter}
              searchQuery={reviewState.searchQuery}
              selectedIndices={reviewState.selectedIndices}
              showQueue={showQueue}
              queueDock={queueDock}
              layoutPreset={reviewState.layoutPreset}
              showBase={showBase}
              wordWrap={wordWrap}
              fontSize={fontSize}
              lineHeight={lineHeight}
              activeRow={activeRow}
              readOnly={Boolean(session.readOnly)}
              dirty={dirty}
              forceMarkers={forceMarkers}
              staleInputs={staleInputs}
              hasRestartBackup={restartBackup !== null}
              outputDoc={outputDoc}
              outputDocKey={outputDocKey}
              outputLineCount={outputLineCount}
              outputDecorations={outputDecorations}
              tabWidth={tabWidth}
              activeGrammar={activeGrammar}
              virtualRef={virtualRef}
              outputEditorRef={outputEditorRef}
              renderMergeRow={renderMergeRow}
              onActiveRowChange={handleSelectRow}
              onApproximateChange={setLayoutApproximate}
              onFilterChange={(f: QueueFilter) =>
                setReviewState((prev) => (prev ? { ...prev, filter: f } : prev))
              }
              onSearchChange={(q) =>
                setReviewState((prev) => (prev ? { ...prev, searchQuery: q } : prev))
              }
              onSelectSegment={(segIdx, focusTarget) => scrollToSegment(segIdx, Boolean(focusTarget && reviewState.layoutPreset === "focus-output"))}
              onToggleMultiSelect={handleToggleMultiSelect}
              onClearSelection={() =>
                setReviewState((prev) => (prev ? { ...prev, selectedIndices: [] } : prev))
              }
              onToggleReviewed={handleToggleReviewed}
              onQuickResolve={handleResolveResolution}
              onResolveChoice={handleResolveChoice}
              onEditSegmentOutput={(segIdx) => scrollToSegment(segIdx, true)}
              onResetSegment={handleResetSegment}
              onNoteChange={handleNoteChange}
              onPrevInFilter={() => goToSegmentMode("prev", "filtered")}
              onNextInFilter={() => goToSegmentMode("next", "filtered")}
              onRequestBulkResolve={handleRequestBulkResolve}
              onBulkMarkReviewed={handleBulkMarkReviewed}
              onRequestResetAll={handleRequestResetAll}
              onToggleQueueDock={() => setQueueDock((d) => (d === "left" ? "right" : "left"))}
              onCloseQueue={() => setShowQueue(false)}
              onReloadStale={() => void handleRefresh()}
              onRestoreRestartBackup={handleRestoreRestartBackup}
              onOutputChange={handleOutputDocChange}
              onOutputSelectionChange={setOutputSelection}
              onOutputUndo={handleMergeUndo}
              onOutputRedo={handleMergeRedo}
              onSaveShortcut={() => void handleSave()}
              mergeOutputRatio={mergeLayout.mergeOutputRatio}
              mergeColumns={mergeLayout.mergeColumns}
              onCommitMergeOutputRatio={(ratio) => setMergeOutputRatio(ratio, session.id)}
              onCommitMergeColumns={(cols) => setMergeColumns(cols, session.id)}
            />
          )}
        </div>
      </div>

      {/* Modals */}
      {pendingBulk && pendingBulkPlan && (
        <BulkResolveConfirmDialog
          scopeLabel={pendingBulk.scopeLabel}
          resolution={pendingBulk.resolution}
          plan={pendingBulkPlan}
          onConfirm={handleConfirmBulkResolve}
          onCancel={() => setPendingBulk(null)}
        />
      )}

      {saveDialogMode && baseResult && (
        <SaveMergeDialog
          initialMode={saveDialogMode}
          targetName={rightPath ? displayName(rightPath) : "merged.txt"}
          targetWritable={targetWritable}
          readOnlySession={Boolean(session.readOnly)}
          unresolvedCount={counters.unresolvedCount}
          outputEmpty={outputDoc.length === 0}
          targetHadContent={(fingerprints.right?.size ?? 1) > 0}
          defaultEncoding={saveEncoding}
          defaultLineEnding={saveLineEnding}
          defaultBackupBeforeOverwrite={backupBeforeSave}
          defaultLeftLabel={leftPath ? displayName(leftPath) : "LEFT"}
          defaultBaseLabel={basePath ? displayName(basePath) : "BASE"}
          defaultRightLabel={rightPath ? displayName(rightPath) : "RIGHT"}
          lastSaveResult={lastSaveResult}
          onExecuteSave={async (p) => {
            setSaveEncoding(p.encoding);
            setSaveLineEnding(p.lineEnding);
            await executeSave(p);
          }}
          onDownloadBackup={lastSaveResult?.backupBytes ? handleDownloadBackupSnapshot : undefined}
          onClose={() => setSaveDialogMode(null)}
        />
      )}

      {reportDialogOpen && baseResult && reviewState && (
        <MergeReportDialog
          generateReport={handleGenerateReport}
          onClose={() => setReportDialogOpen(false)}
        />
      )}

      {restartDialogOpen && (
        <RestartMergeDialog
          manualCount={manualCounts.manualCount}
          customCount={manualCounts.customCount}
          onConfirm={() => void handleRestartMerge()}
          onCancel={() => setRestartDialogOpen(false)}
        />
      )}
    </ComparisonShell>
  );
}

export default TextMergeView;
