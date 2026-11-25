import { useState, useEffect, useRef, useMemo, useCallback, useId } from "react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import {
  DiffStrategyControls,
  readPersistedDiffOptions,
  type LineRangeSelection,
} from "@/components/DiffStrategyControls";
import {
  SyntaxImportanceControls,
  readPersistedSyntaxOptions,
  type SyntaxDisplayOptions,
} from "@/components/SyntaxImportanceControls";
import { RestoreBanner } from "@/components/RestoreBanner";
import { InlinePaneOverlay, type ActivePaneCell } from "@/components/editor";
import {
  BookmarksMenu,
  ClipboardCompareModal,
  FindReplaceBar,
  GoToDialog,
  useTextSearch,
} from "@/components/search";
import {
  buildDiffGroups,
  buildRowsWithMetrics,
  DiffRow,
  findDiffGroupIndex,
  VirtualRows,
  type TextRow,
  type VirtualOverlayHelpers,
  type VirtualRowsHandle,
} from "@/components/virtual";
import {
  adjustBookmarksForEdit,
  buildLineMatchMap,
  computeReplaceAll,
  computeReplaceOne,
  cycleBookmark,
  ephemeralDisplayName,
  isEphemeralKey,
  readSystemClipboardText,
  reanchorBookmarks,
  reconcilePersistedBookmarks,
  serializeBookmarksState,
  setClipboardText,
  setSelectionText,
  toggleNumberedBookmark,
  toggleUnnumberedBookmark,
  type Bookmark,
  type SearchMatch,
  type SearchPane,
  type SearchSelections,
} from "@/lib/search";
import { saveTextToFile, reloadFromDisk } from "@/lib/api";
import type { DiffOptions } from "@/lib/diff";
import {
  createDebouncedJobScheduler,
  DEBOUNCE_TEXT_MS,
  isCancelledError,
  isWorkerCrashedError,
  startTextCompareJob,
  useJobRunner,
  type DebouncedJobScheduler,
  type TextCompareJobOutput,
} from "@/lib/jobs";
import { useUnsavedGuard } from "@/lib/useUnsavedGuard";
import { copyAll, type CopyDirection } from "@/lib/textOps";
import {
  aliveOrEmpty,
  deadDisplayNames,
  displayName,
  getStoredEntry,
  getStoredFile,
} from "@/lib/fileStore";
import {
  DEFAULT_RULES,
  getGrammar,
  mergeRules,
  resolveImportanceRules,
  toTextOptions,
  type ImportanceRules,
} from "@/lib/compare";
import { getFormat, isBinarySample, resolveFormat, rulesFor } from "@/lib/formats";
import { createSession, makeSessionInput, type ViewProps } from "@/lib/views";
import { assertSessionUnlocked, registerTabSaveHandler } from "@/lib/sessions";
import {
  computeCopyAllTransaction,
  computeCopyTransaction,
  computeLineStarts,
  digestDoc,
  findRowForSideLine,
  getLineRange,
  getLineText,
  hasExternalFileChange,
  isDocDirty,
  offsetToLineCol,
  reconstructSideText,
  UndoStack,
  type BookmarkDecoration,
  type DocDigest,
  type EditorSelection,
  type FileStatSnapshot,
  type TextChange,
} from "@/lib/editor";
import { useAppStore } from "@/stores/appStore";
import type { CompareResult, DiffLine, TextCompareOptions } from "@/types";
import {
  ChevronUp,
  ChevronDown,
  WrapText,
  Save,
  ArrowLeft,
  ArrowRight,
  ArrowLeftToLine,
  ArrowRightToLine,
  CaseSensitive,
  Space,
  AlignJustify,
  Binary,
  Link2,
  Undo2,
  Redo2,
  RefreshCw,
  Search,
  Navigation,
  ClipboardPaste,
  Scissors,
} from "lucide-react";

async function fileIsBinary(key: string): Promise<boolean> {
  if (isEphemeralKey(key)) return false;
  const file = getStoredFile(key);
  if (!file) return false;
  const buf = await file.slice(0, 8192).arrayBuffer();
  return isBinarySample(new Uint8Array(buf));
}

function snapshotFileStat(key: string): FileStatSnapshot | null {
  const file = getStoredFile(key);
  if (!file) return null;
  return { size: file.size, lastModified: file.lastModified ?? 0 };
}

async function statStoredFileSilently(key: string): Promise<FileStatSnapshot | null> {
  if (!key) return null;
  const entry = getStoredEntry(key);
  if (!entry || entry.kind !== "file" || !entry.handle) return null;
  try {
    const h = entry.handle as unknown as {
      queryPermission?: (d: { mode: "read" }) => Promise<string>;
      getFile: () => Promise<File>;
    };
    if (typeof h.queryPermission === "function") {
      if ((await h.queryPermission({ mode: "read" })) !== "granted") return null;
    }
    const file = await h.getFile();
    return { size: file.size, lastModified: file.lastModified ?? 0 };
  } catch {
    return null;
  }
}

function applyOptimisticLineEdit(
  prev: CompareResult,
  side: "left" | "right",
  rowIndex: number,
  lineNumber: number,
  oldLine: string,
  newText: string
): CompareResult {
  if (rowIndex < 0 || rowIndex >= prev.lines.length) return prev;
  const row = prev.lines[rowIndex];
  const hasNewline = newText.includes("\n") || oldLine.includes("\n");

  if (!hasNewline) {
    const nextLines = prev.lines.slice();
    nextLines[rowIndex] =
      side === "left"
        ? { ...row, left_content: newText, content: newText }
        : { ...row, right_content: newText };
    return { ...prev, lines: nextLines };
  }

  // Multi-line split (e.g. Enter or multi-line paste): splice optimistic rows until debounced diff reconciles.
  const parts = newText.split("\n");
  const insertedRows: DiffLine[] = parts.map((part, idx) => {
    if (idx === 0) {
      return side === "left"
        ? { ...row, left_content: part, content: part }
        : { ...row, right_content: part };
    }
    return side === "left"
      ? {
          line_number_left: lineNumber + idx,
          line_number_right: null,
          left_content: part,
          right_content: null,
          content: part,
          change_type: "deleted",
          inline_diffs: [],
        }
      : {
          line_number_left: null,
          line_number_right: lineNumber + idx,
          left_content: null,
          right_content: part,
          content: part,
          change_type: "inserted",
          inline_diffs: [],
        };
  });

  const delta = parts.length - 1;
  const nextLines = prev.lines.slice(0, rowIndex).concat(insertedRows);
  for (let i = rowIndex + 1; i < prev.lines.length; i++) {
    const l = prev.lines[i];
    if (side === "left" && l.line_number_left !== null) {
      nextLines.push({ ...l, line_number_left: l.line_number_left + delta });
    } else if (side === "right" && l.line_number_right !== null) {
      nextLines.push({ ...l, line_number_right: l.line_number_right + delta });
    } else {
      nextLines.push(l);
    }
  }
  return { ...prev, lines: nextLines };
}

export function TextCompareView({ session, onUpdateSession, onOpen }: ViewProps) {
  const fontSize = useAppStore((s) => s.fontSize);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const setTabDirty = useAppStore((s) => s.setTabDirty);
  const initialLeft = session.inputs.left?.path;
  const initialRight = session.inputs.right?.path;
  // Keys from a previous session that didn't survive a reload are reset to
  // "" so the pickers show a placeholder (instead of a stale filename) and
  // the banner below tells the user to just Browse again.
  const [leftPath, setLeftPath] = useState(() => aliveOrEmpty(initialLeft));
  const [rightPath, setRightPath] = useState(() => aliveOrEmpty(initialRight));
  const [unrestorable] = useState(() => deadDisplayNames([initialLeft, initialRight]));
  const sessionKey = useId();
  const job = useJobRunner();
  const jobTrack = job.track;
  const [result, setResult] = useState<CompareResult | null>(null);
  const resultRef = useRef<CompareResult | null>(null);
  resultRef.current = result;
  const [error, setError] = useState<string | null>(null);
  const [binaryBlocked, setBinaryBlocked] = useState(false);
  const [currentDiff, setCurrentDiff] = useState(-1);
  const [activeRow, setActiveRow] = useState(-1);
  // Tracked per side: saving one side must not hide the other's unsaved edits.
  const [dirty, setDirty] = useState({ left: false, right: false });
  const anyDirty = dirty.left || dirty.right;
  const confirmDiscard = useUnsavedGuard(anyDirty);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [wordWrap, setWordWrap] = useState(() => Boolean(session.options?.wordWrap));
  const [linkHScroll, setLinkHScroll] = useState(false);
  const [layoutApproximate, setLayoutApproximate] = useState(false);

  // Authoritative in-memory documents, per-pane undo stacks, dirty hashes, and live re-diff state.
  const [leftDoc, setLeftDoc] = useState("");
  const [rightDoc, setRightDoc] = useState("");
  const leftDocRef = useRef("");
  const rightDocRef = useRef("");
  leftDocRef.current = leftDoc;
  rightDocRef.current = rightDoc;

  const savedDigestRef = useRef<{ left: DocDigest | null; right: DocDigest | null }>({
    left: null,
    right: null,
  });
  const fileStatRef = useRef<{ left: FileStatSnapshot | null; right: FileStatSnapshot | null }>({
    left: null,
    right: null,
  });
  const leftUndoRef = useRef<UndoStack>(new UndoStack());
  const rightUndoRef = useRef<UndoStack>(new UndoStack());
  const [, setHistoryTick] = useState(0);
  const [lastEditedSide, setLastEditedSide] = useState<"left" | "right">("left");
  const [activeCell, setActiveCell] = useState<ActivePaneCell | null>(null);
  const activeCellRef = useRef<ActivePaneCell | null>(null);
  activeCellRef.current = activeCell;
  const [focusRequestToken, setFocusRequestToken] = useState(0);
  const pendingColRef = useRef<number | null>(null);
  const [diffStale, setDiffStale] = useState(false);
  const [externalChangedSides, setExternalChangedSides] = useState<Array<"left" | "right">>([]);
  const editRevisionRef = useRef(0);
  const composingRef = useRef(false);
  const debouncedDiffRef = useRef<DebouncedJobScheduler<TextCompareJobOutput> | null>(null);
  if (!debouncedDiffRef.current) {
    debouncedDiffRef.current = createDebouncedJobScheduler<TextCompareJobOutput>(DEBOUNCE_TEXT_MS);
  }

  // Search, Go-to, Bookmarks, and Clipboard Compare state.
  const openTab = useAppStore((s) => s.openTab);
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
  const [charSelections, setCharSelections] = useState<Partial<Record<"left" | "right", EditorSelection>>>({});
  const [clipboardFallback, setClipboardFallback] = useState<{
    message: string;
    mode: "file" | "selection";
    selectionText?: string;
  } | null>(null);

  const activeFormat = useMemo(() => {
    if (session.formatId) {
      const found = getFormat(session.formatId);
      if (found) return found;
    }
    const name = session.inputs.left?.displayName ?? session.inputs.right?.displayName ?? "";
    return name ? resolveFormat({ path: name }) : getFormat("text.plain");
  }, [session.formatId, session.inputs.left?.displayName, session.inputs.right?.displayName]);

  const [syntaxOptions, setSyntaxOptions] = useState<SyntaxDisplayOptions>(() =>
    readPersistedSyntaxOptions(session.options)
  );
  const ignoreUnimportantRef = useRef(syntaxOptions.ignoreUnimportant);
  ignoreUnimportantRef.current = syntaxOptions.ignoreUnimportant;
  const effectiveGrammarId = syntaxOptions.grammarId ?? activeFormat?.grammarId;
  const activeGrammar = useMemo(
    () => (effectiveGrammarId ? getGrammar(effectiveGrammarId) : undefined),
    [effectiveGrammarId]
  );
  const tabWidth = activeFormat?.tabWidth ?? 4;

  const [options, setOptions] = useState<TextCompareOptions>(() => {
    const base = activeFormat
      ? rulesFor(activeFormat, session.rules ? { rules: session.rules } : undefined)
      : mergeRules(DEFAULT_RULES, session.rules);
    return toTextOptions(base);
  });
  const [importanceRules, setImportanceRules] = useState<ImportanceRules>(() => {
    const base = activeFormat
      ? rulesFor(activeFormat, session.rules ? { rules: session.rules } : undefined)
      : mergeRules(DEFAULT_RULES, session.rules);
    return resolveImportanceRules(base);
  });
  const [diffOptions, setDiffOptions] = useState<DiffOptions>(() =>
    readPersistedDiffOptions(session.options)
  );
  const [leftSelection, setLeftSelection] = useState<LineRangeSelection | null>(null);
  const [rightSelection, setRightSelection] = useState<LineRangeSelection | null>(null);

  const trailingRef = useRef({ left: false, right: false });
  // Where each side saves to after a "Save As" created a new file. Kept out
  // of leftPath/rightPath so saving doesn't trigger a pointless recompare.
  const saveTargetRef = useRef<{ left?: string; right?: string }>({});
  useEffect(() => {
    saveTargetRef.current = {};
  }, [leftPath, rightPath]);

  const virtualRef = useRef<VirtualRowsHandle>(null);
  const gridWrapRef = useRef<HTMLDivElement>(null);
  const leftHScrollRef = useRef<HTMLDivElement>(null);
  const rightHScrollRef = useRef<HTMLDivElement>(null);
  const syncingHScroll = useRef(false);
  const restoredScrollRef = useRef(false);
  const scrollSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingScrollTopRef = useRef<number | null>(null);
  const lastScrollSaveAtRef = useRef(0);
  const onUpdateSessionRef = useRef(onUpdateSession);
  onUpdateSessionRef.current = onUpdateSession;
  const sessionBookmarksRef = useRef(session.options?.bookmarks);
  sessionBookmarksRef.current = session.options?.bookmarks;

  useEffect(() => {
    return () => {
      debouncedDiffRef.current?.cancel();
      if (scrollSaveTimerRef.current !== null) {
        clearTimeout(scrollSaveTimerRef.current);
        scrollSaveTimerRef.current = null;
      }
      if (pendingScrollTopRef.current !== null) {
        onUpdateSessionRef.current({ options: { scrollTop: pendingScrollTopRef.current } });
        pendingScrollTopRef.current = null;
      }
    };
  }, []);

  const lineHeight = fontSize * 1.5;

  const resolveCurrentRules = useCallback(() => {
    const textRulePatch = {
      whitespace: options.ignore_whitespace ? ("ignore-all" as const) : ("exact" as const),
      case: options.ignore_case ? ("insensitive" as const) : ("sensitive" as const),
      blankLines: options.ignore_blank_lines ? ("ignore" as const) : ("compare" as const),
      comments: importanceRules.comments === "ignore" ? ("ignore" as const) : ("compare" as const),
      importance: importanceRules,
    };
    return activeFormat
      ? mergeRules(
          rulesFor(activeFormat, session.rules ? { rules: session.rules } : undefined),
          textRulePatch
        )
      : mergeRules(DEFAULT_RULES, session.rules, textRulePatch);
  }, [activeFormat, session.rules, options, importanceRules]);

  const runLiveDiff = useCallback(
    (immediate = false) => {
      const rev = ++editRevisionRef.current;
      const lt = leftDocRef.current;
      const rt = rightDocRef.current;
      const resolvedRules = resolveCurrentRules();

      const startJob = () =>
        startTextCompareJob({
          leftText: lt,
          rightText: rt,
          rules: resolvedRules,
          options: {
            ...(activeFormat ? { formatId: activeFormat.id } : {}),
            ...(effectiveGrammarId ? { grammarId: effectiveGrammarId } : {}),
            diffOptions,
          },
          sessionKey: `text:${sessionKey}`,
        });

      const applyDiffResult = (out: TextCompareJobOutput) => {
        if (rev !== editRevisionRef.current) return;
        trailingRef.current = out.trailing;
        setResult(out.result);
        setDiffStale(false);
        const curCell = activeCellRef.current;
        if (curCell) {
          const mappedRow = findRowForSideLine(out.result.lines, curCell.side, curCell.lineNumber);
          if (mappedRow >= 0 && mappedRow !== curCell.rowIndex) {
            setActiveCell({ ...curCell, rowIndex: mappedRow });
          }
        }
        setCurrentDiff((prev) => {
          if (out.result.lines.length === 0) return -1;
          const isRealDiff = (l: DiffLine) =>
            l.change_type !== "equal" && !(ignoreUnimportantRef.current && l.unimportant);
          if (prev >= 0 && prev < out.result.lines.length && isRealDiff(out.result.lines[prev])) {
            return prev;
          }
          return out.result.lines.findIndex(isRealDiff);
        });
      };

      const handleDiffError = (err: unknown) => {
        if (rev !== editRevisionRef.current) return;
        if (isCancelledError(err)) {
          setDiffStale(true);
          return;
        }
        setDiffStale(true);
        setError(
          isWorkerCrashedError(err)
            ? "Comparison worker stopped unexpectedly. Click Refresh to retry."
            : err instanceof Error
              ? err.message
              : String(err)
        );
      };

      if (immediate) {
        debouncedDiffRef.current?.cancel();
        const handle = startJob();
        void jobTrack(handle, resultRef.current !== null)
          .then((out) => {
            if (!out) {
              if (rev === editRevisionRef.current) setDiffStale(true);
              return;
            }
            applyDiffResult(out);
          })
          .catch(handleDiffError);
      } else {
        void debouncedDiffRef.current!
          .schedule(startJob)
          .then(applyDiffResult)
          .catch(handleDiffError);
      }
    },
    [resolveCurrentRules, activeFormat, effectiveGrammarId, diffOptions, sessionKey, jobTrack]
  );

  const runCompare = useCallback(
    async (force = false) => {
      if (!leftPath || !rightPath) return;
      debouncedDiffRef.current?.cancel();
      editRevisionRef.current++;
      setError(null);
      setBinaryBlocked(false);
      setStatusMsg(null);
      setDiffStale(false);
      setExternalChangedSides([]);
      try {
        const [leftBin, rightBin] = await Promise.all([
          fileIsBinary(leftPath),
          fileIsBinary(rightPath),
        ]);
        if (leftBin || rightBin) {
          setBinaryBlocked(true);
          setError("Binary file detected. Text Compare will not display binary bytes as text.");
          setResult(null);
          return;
        }
        const resolvedRules = resolveCurrentRules();
        const handle = startTextCompareJob({
          leftKey: leftPath,
          rightKey: rightPath,
          rules: resolvedRules,
          options: {
            ...(activeFormat ? { formatId: activeFormat.id } : {}),
            ...(effectiveGrammarId ? { grammarId: effectiveGrammarId } : {}),
            diffOptions,
          },
          sessionKey: `text:${sessionKey}`,
          bypassCache: force,
        });
        const out = await jobTrack(handle, resultRef.current !== null);
        if (!out) return; // Cancelled or superseded; preserve existing pane.
        trailingRef.current = out.trailing;
        const initLeft = reconstructSideText(out.result.lines, "left", out.trailing.left);
        const initRight = reconstructSideText(out.result.lines, "right", out.trailing.right);
        leftDocRef.current = initLeft;
        rightDocRef.current = initRight;
        setLeftDoc(initLeft);
        setRightDoc(initRight);
        savedDigestRef.current = {
          left: digestDoc(initLeft),
          right: digestDoc(initRight),
        };
        fileStatRef.current = {
          left: snapshotFileStat(leftPath),
          right: snapshotFileStat(rightPath),
        };
        leftUndoRef.current.clear();
        rightUndoRef.current.clear();
        setHistoryTick((t) => t + 1);
        setActiveCell(null);
        setResult(out.result);
        setDirty({ left: false, right: false });
        // Reconcile persisted bookmarks against loaded document hashes.
        const reconciled = reconcilePersistedBookmarks(sessionBookmarksRef.current, {
          left: initLeft,
          right: initRight,
        });
        setBookmarks(reconciled.bookmarks);
        const first = out.result.lines.findIndex(
          (l) => l.change_type !== "equal" && !(ignoreUnimportantRef.current && l.unimportant)
        );
        setCurrentDiff(first);
        setActiveRow(first >= 0 ? first : out.result.lines.length > 0 ? 0 : -1);
        if (out.memoryWarning) setStatusMsg(out.memoryWarning);
      } catch (e) {
        if (isWorkerCrashedError(e)) {
          setError("Comparison worker stopped unexpectedly. Click Refresh to retry.");
        } else {
          setError(e instanceof Error ? e.message : String(e));
          setResult(null);
        }
      }
    },
    [
      leftPath,
      rightPath,
      resolveCurrentRules,
      effectiveGrammarId,
      diffOptions,
      activeFormat,
      sessionKey,
      jobTrack,
    ]
  );

  useEffect(() => {
    if (leftPath && rightPath) void runCompare(false);
  }, [runCompare]);

  // External file change detection on window focus.
  useEffect(() => {
    if (!leftPath || !rightPath) return;
    const checkExternal = async () => {
      const [lStat, rStat] = await Promise.all([
        statStoredFileSilently(saveTargetRef.current.left ?? leftPath),
        statStoredFileSilently(saveTargetRef.current.right ?? rightPath),
      ]);
      const changed: Array<"left" | "right"> = [];
      if (hasExternalFileChange(fileStatRef.current.left, lStat)) changed.push("left");
      if (hasExternalFileChange(fileStatRef.current.right, rStat)) changed.push("right");
      if (changed.length > 0) {
        setExternalChangedSides(changed);
      }
    };
    const onFocus = () => {
      void checkExternal();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [leftPath, rightPath]);

  const handleReloadExternal = useCallback(async () => {
    await Promise.all([reloadFromDisk(leftPath), reloadFromDisk(rightPath)]);
    setExternalChangedSides([]);
    await runCompare(true);
  }, [leftPath, rightPath, runCompare]);

  const handleKeepEditorContents = useCallback(async () => {
    const [lStat, rStat] = await Promise.all([
      statStoredFileSilently(saveTargetRef.current.left ?? leftPath),
      statStoredFileSilently(saveTargetRef.current.right ?? rightPath),
    ]);
    if (lStat) fileStatRef.current.left = lStat;
    if (rStat) fileStatRef.current.right = rStat;
    setExternalChangedSides([]);
  }, [leftPath, rightPath]);

  // Restore scroll position saved in `session.options.scrollTop` (e.g. after Back/Forward).
  useEffect(() => {
    if (!result || restoredScrollRef.current) return;
    restoredScrollRef.current = true;
    const saved = session.options?.scrollTop;
    if (typeof saved === "number" && saved > 0) {
      requestAnimationFrame(() => {
        virtualRef.current?.scrollToOffset(saved);
      });
    }
  }, [result, session.options?.scrollTop]);

  const handleScrollTopChange = useCallback(
    (scrollTop: number) => {
      if (!restoredScrollRef.current) return;
      const now = performance.now();
      if (now - lastScrollSaveAtRef.current >= 120) {
        lastScrollSaveAtRef.current = now;
        pendingScrollTopRef.current = null;
        onUpdateSession({ options: { scrollTop } });
        return;
      }
      pendingScrollTopRef.current = scrollTop;
      if (scrollSaveTimerRef.current === null) {
        scrollSaveTimerRef.current = setTimeout(() => {
          scrollSaveTimerRef.current = null;
          if (pendingScrollTopRef.current !== null) {
            const val = pendingScrollTopRef.current;
            pendingScrollTopRef.current = null;
            lastScrollSaveAtRef.current = performance.now();
            onUpdateSessionRef.current({ options: { scrollTop: val } });
          }
        }, 120);
      }
    },
    [onUpdateSession]
  );

  // Horizontal scroll via CSS custom properties (zero React re-renders).
  const applyHorizontalScroll = useCallback(
    (side: "left" | "right", scrollLeft: number) => {
      const wrap = gridWrapRef.current;
      if (wrap) {
        wrap.style.setProperty(side === "left" ? "--left-scroll-x" : "--right-scroll-x", `${-scrollLeft}px`);
        if (linkHScroll) {
          wrap.style.setProperty(
            side === "left" ? "--right-scroll-x" : "--left-scroll-x",
            `${-scrollLeft}px`
          );
        }
      }
      if (linkHScroll && !syncingHScroll.current) {
        syncingHScroll.current = true;
        const other = side === "left" ? rightHScrollRef.current : leftHScrollRef.current;
        if (other && Math.abs(other.scrollLeft - scrollLeft) >= 1) {
          other.scrollLeft = scrollLeft;
        }
        requestAnimationFrame(() => {
          syncingHScroll.current = false;
        });
      }
    },
    [linkHScroll]
  );

  const handleHorizontalBarScroll = useCallback(
    (side: "left" | "right", e: React.UIEvent<HTMLDivElement>) => {
      applyHorizontalScroll(side, e.currentTarget.scrollLeft);
    },
    [applyHorizontalScroll]
  );

  const handleGridWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      if (wordWrap) return;
      const dx = e.deltaX !== 0 ? e.deltaX : e.shiftKey ? e.deltaY : 0;
      if (dx === 0) return;
      const paneEl = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-pane]");
      const side: "left" | "right" = paneEl?.dataset.pane === "right" ? "right" : "left";
      const bar = side === "left" ? leftHScrollRef.current : rightHScrollRef.current;
      if (!bar) return;
      const next = Math.max(0, Math.min(bar.scrollWidth - bar.clientWidth, bar.scrollLeft + dx));
      if (next !== bar.scrollLeft) {
        bar.scrollLeft = next;
        applyHorizontalScroll(side, next);
      }
    },
    [wordWrap, applyHorizontalScroll]
  );

  // Reset horizontal scroll offsets when word wrap turns on.
  useEffect(() => {
    if (wordWrap && gridWrapRef.current) {
      gridWrapRef.current.style.setProperty("--left-scroll-x", "0px");
      gridWrapRef.current.style.setProperty("--right-scroll-x", "0px");
    }
  }, [wordWrap]);

  const updateLeftPath = useCallback(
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

  const updateRightPath = useCallback(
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

  const updateTextOptions = useCallback(
    (updater: (prev: TextCompareOptions) => TextCompareOptions) => {
      setOptions((prev) => {
        const next = updater(prev);
        onUpdateSession({
          rules: {
            ...(session.rules ?? {}),
            whitespace: next.ignore_whitespace ? "ignore-all" : "exact",
            case: next.ignore_case ? "insensitive" : "sensitive",
            blankLines: next.ignore_blank_lines ? "ignore" : "compare",
          },
        });
        return next;
      });
    },
    [onUpdateSession, session.rules]
  );

  const updateImportanceRules = useCallback(
    (next: ImportanceRules) => {
      setImportanceRules(next);
      onUpdateSession({
        rules: {
          ...(session.rules ?? {}),
          importance: next,
          comments: next.comments === "ignore" ? "ignore" : "compare",
        },
      });
    },
    [onUpdateSession, session.rules]
  );

  const updateSyntaxOptions = useCallback(
    (next: SyntaxDisplayOptions) => {
      setSyntaxOptions(next);
      onUpdateSession({
        options: {
          syntaxHighlighting: next.syntaxHighlighting,
          highlightChangedLines: next.highlightChangedLines,
          ignoreUnimportant: next.ignoreUnimportant,
          grammarId: next.grammarId ?? "",
        },
      });
    },
    [onUpdateSession]
  );

  const updateDiffOptions = useCallback(
    (next: DiffOptions) => {
      setDiffOptions(next);
      onUpdateSession({
        options: {
          diffOptions: next,
          alignments: next.alignments,
        },
      });
    },
    [onUpdateSession]
  );

  const handleSelectLine = useCallback(
    (side: "left" | "right", lineNo: number, extend: boolean) => {
      const setter = side === "left" ? setLeftSelection : setRightSelection;
      setter((prev) => {
        if (extend && prev) {
          return { start: Math.min(prev.start, lineNo), end: Math.max(prev.end, lineNo) };
        }
        return { start: lineNo, end: lineNo };
      });
    },
    []
  );

  const toggleWordWrap = useCallback(() => {
    setWordWrap((prev) => {
      const next = !prev;
      onUpdateSession({ options: { wordWrap: next } });
      return next;
    });
  }, [onUpdateSession]);

  // Every action that recompares throws away in-memory edits, so it asks first.
  const guarded = useCallback(
    <A extends unknown[]>(fn: (...args: A) => void) =>
      (...args: A) => {
        if (confirmDiscard()) fn(...args);
      },
    [confirmDiscard]
  );

  const handleRefresh = useCallback(async () => {
    if (!confirmDiscard()) return;
    // Re-read through the retained handles so edits made outside the app show up.
    await Promise.all([reloadFromDisk(leftPath), reloadFromDisk(rightPath)]);
    await runCompare(true);
  }, [confirmDiscard, leftPath, rightPath, runCompare]);

  const rowsBundle = useMemo(
    () => (result ? buildRowsWithMetrics(result.lines, lineHeight) : null),
    [result, lineHeight]
  );
  const rows = rowsBundle?.rows ?? [];

  const diffGroups = useMemo(
    () =>
      result
        ? buildDiffGroups(result.lines, { ignoreUnimportant: syntaxOptions.ignoreUnimportant })
        : [],
    [result, syntaxOptions.ignoreUnimportant]
  );
  const currentGroupIdx = useMemo(
    () => findDiffGroupIndex(diffGroups, currentDiff),
    [diffGroups, currentDiff]
  );
  const currentGroup = currentGroupIdx >= 0 ? diffGroups[currentGroupIdx] : null;

  const searchDocs = useMemo(() => ({ left: leftDoc, right: rightDoc }), [leftDoc, rightDoc]);

  const searchSelections = useMemo<SearchSelections>(() => {
    const out: SearchSelections = {};
    const deriveForSide = (
      side: "left" | "right",
      doc: string,
      charSel: EditorSelection | undefined,
      lineSel: LineRangeSelection | null
    ) => {
      if (charSel && charSel.anchor !== charSel.head) {
        out[side] = {
          from: Math.min(charSel.anchor, charSel.head),
          to: Math.max(charSel.anchor, charSel.head),
        };
        return;
      }
      if (lineSel && doc.length > 0) {
        const starts = computeLineStarts(doc);
        const startRange = getLineRange(doc, starts, lineSel.start);
        const endRange = getLineRange(doc, starts, lineSel.end);
        out[side] = { from: startRange.from, to: endRange.to };
      }
    };
    deriveForSide("left", leftDoc, charSelections.left, leftSelection);
    deriveForSide("right", rightDoc, charSelections.right, rightSelection);
    return out;
  }, [leftDoc, rightDoc, charSelections, leftSelection, rightSelection]);

  const handleNavigateMatch = useCallback((match: SearchMatch) => {
    const cur = resultRef.current;
    if (!cur || (match.pane !== "left" && match.pane !== "right")) return;
    const rowIdx = findRowForSideLine(cur.lines, match.pane, match.line);
    if (rowIdx >= 0) {
      setActiveRow(rowIdx);
      virtualRef.current?.scrollToIndex(rowIdx, "center");
    }
  }, []);

  const search = useTextSearch({
    sessionKey: `text:${sessionKey}`,
    docs: searchDocs,
    selections: searchSelections,
    defaultScope: "both",
    allowedScopes: ["both", "left", "right"],
    onNavigateMatch: handleNavigateMatch,
  });

  const leftSearchByLine = useMemo(() => {
    if (!search.open || !search.result || search.result.matches.length === 0) return null;
    return buildLineMatchMap(leftDoc, search.result.matches, "left", search.activeIndex);
  }, [search.open, search.result, search.activeIndex, leftDoc]);

  const rightSearchByLine = useMemo(() => {
    if (!search.open || !search.result || search.result.matches.length === 0) return null;
    return buildLineMatchMap(rightDoc, search.result.matches, "right", search.activeIndex);
  }, [search.open, search.result, search.activeIndex, rightDoc]);

  const persistBookmarks = useCallback(
    (next: Bookmark[], docsOverride?: { left: string; right: string }) => {
      setBookmarks(next);
      const d = docsOverride ?? { left: leftDocRef.current, right: rightDocRef.current };
      onUpdateSessionRef.current({
        options: {
          bookmarks: serializeBookmarksState(next, d),
        },
      });
    },
    []
  );

  const leftBookmarkMap = useMemo(() => {
    const map = new Map<number, BookmarkDecoration>();
    for (const b of bookmarks) {
      if (b.pane === "left") {
        map.set(b.line, { slot: b.slot, label: b.label, moved: b.moved, preview: b.lineText });
      }
    }
    return map;
  }, [bookmarks]);

  const rightBookmarkMap = useMemo(() => {
    const map = new Map<number, BookmarkDecoration>();
    for (const b of bookmarks) {
      if (b.pane === "right") {
        map.set(b.line, { slot: b.slot, label: b.label, moved: b.moved, preview: b.lineText });
      }
    }
    return map;
  }, [bookmarks]);

  const currentBookmarkTarget = useCallback((): { pane: "left" | "right"; line: number; lineText: string } => {
    const curCell = activeCellRef.current;
    if (curCell) {
      const doc = curCell.side === "left" ? leftDocRef.current : rightDocRef.current;
      const starts = computeLineStarts(doc);
      return {
        pane: curCell.side,
        line: curCell.lineNumber,
        lineText: getLineText(doc, starts, curCell.lineNumber).slice(0, 200),
      };
    }
    const curRes = resultRef.current;
    const row = curRes && activeRow >= 0 && activeRow < curRes.lines.length ? curRes.lines[activeRow] : null;
    if (row) {
      const preferred: "left" | "right" = lastEditedSide;
      const preferredLine = preferred === "left" ? row.line_number_left : row.line_number_right;
      const side: "left" | "right" =
        preferredLine !== null ? preferred : row.line_number_left !== null ? "left" : "right";
      const line = (side === "left" ? row.line_number_left : row.line_number_right) ?? 1;
      const doc = side === "left" ? leftDocRef.current : rightDocRef.current;
      const starts = computeLineStarts(doc);
      return {
        pane: side,
        line,
        lineText: getLineText(doc, starts, line).slice(0, 200),
      };
    }
    const doc = leftDocRef.current;
    const starts = computeLineStarts(doc);
    return { pane: "left", line: 1, lineText: getLineText(doc, starts, 1).slice(0, 200) };
  }, [activeRow, lastEditedSide]);

  const jumpToPaneLocation = useCallback((pane: SearchPane, line: number, column = 1) => {
    const side: "left" | "right" = pane === "right" ? "right" : "left";
    const cur = resultRef.current;
    if (!cur) return;
    const rowIndex = findRowForSideLine(cur.lines, side, line);
    if (rowIndex < 0) return;
    pendingColRef.current = Math.max(0, column - 1);
    setActiveRow(rowIndex);
    setLastEditedSide(side);
    setActiveCell({ side, lineNumber: line, rowIndex });
    setFocusRequestToken((t) => t + 1);
    virtualRef.current?.scrollToIndex(rowIndex, "center");
  }, []);

  const handleToggleBookmarkCurrent = useCallback(
    (slot?: number) => {
      const target = currentBookmarkTarget();
      const next =
        slot !== undefined
          ? toggleNumberedBookmark(bookmarksRef.current, target.pane, target.line, slot, target.lineText)
          : toggleUnnumberedBookmark(bookmarksRef.current, target.pane, target.line, target.lineText);
      persistBookmarks(next);
      setStatusMsg(
        slot !== undefined
          ? `Toggled bookmark #${slot} at ${target.pane}:${target.line}.`
          : `Toggled bookmark at ${target.pane}:${target.line}.`
      );
    },
    [currentBookmarkTarget, persistBookmarks]
  );

  const handleCycleBookmark = useCallback(
    (dir: "next" | "prev") => {
      const target = currentBookmarkTarget();
      const nextBm = cycleBookmark(bookmarksRef.current, target.pane, target.line, dir);
      if (!nextBm) {
        setStatusMsg("No bookmarks in this session.");
        return;
      }
      jumpToPaneLocation(nextBm.pane, nextBm.line, 1);
      setStatusMsg(
        `Jumped to bookmark${nextBm.slot !== undefined ? ` #${nextBm.slot}` : ""} (${nextBm.pane}:${nextBm.line}).`
      );
    },
    [currentBookmarkTarget, jumpToPaneLocation]
  );

  const handleReanchorBookmarks = useCallback(() => {
    const res = reanchorBookmarks(bookmarksRef.current, {
      left: leftDocRef.current,
      right: rightDocRef.current,
    });
    persistBookmarks(res.bookmarks);
    setStatusMsg(
      res.reanchoredCount > 0
        ? `Re-anchored ${res.reanchoredCount} bookmark(s).`
        : "No moved bookmarks could be matched automatically."
    );
  }, [persistBookmarks]);

  const handleClearBookmarks = useCallback(() => {
    persistBookmarks([]);
    setStatusMsg("Cleared all bookmarks.");
  }, [persistBookmarks]);

  const handleReplaceOne = useCallback(() => {
    try {
      assertSessionUnlocked(session.readOnly);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return;
    }
    const match = search.activeMatch ?? search.result?.matches[0];
    if (!match || (match.pane !== "left" && match.pane !== "right")) return;
    const side = match.pane;
    const prevDoc = side === "left" ? leftDocRef.current : rightDocRef.current;
    const rep = computeReplaceOne(prevDoc, match, search.query, search.replacement);
    if (!rep) return;

    const stack = side === "left" ? leftUndoRef.current : rightUndoRef.current;
    stack.record({
      change: rep.change,
      deleted: prevDoc.slice(rep.change.from, rep.change.to),
      selectionBefore: { anchor: match.from, head: match.to },
      selectionAfter: {
        anchor: rep.change.from + rep.change.insert.length,
        head: rep.change.from + rep.change.insert.length,
      },
      coalescable: false,
    });
    setHistoryTick((t) => t + 1);
    setLastEditedSide(side);

    const nextLeft = side === "left" ? rep.nextDoc : leftDocRef.current;
    const nextRight = side === "right" ? rep.nextDoc : rightDocRef.current;
    if (side === "left") {
      leftDocRef.current = nextLeft;
      setLeftDoc(nextLeft);
      trailingRef.current.left = nextLeft.endsWith("\n");
    } else {
      rightDocRef.current = nextRight;
      setRightDoc(nextRight);
      trailingRef.current.right = nextRight.endsWith("\n");
    }

    const adjustedBms = adjustBookmarksForEdit(bookmarksRef.current, side, prevDoc, rep.change, rep.nextDoc);
    if (adjustedBms !== bookmarksRef.current) {
      persistBookmarks(adjustedBms, { left: nextLeft, right: nextRight });
    }

    const sideDirty = isDocDirty(rep.nextDoc, savedDigestRef.current[side]);
    setDirty((d) => ({ ...d, [side]: sideDirty }));
    setStatusMsg(`Replaced match in ${side} pane.`);
    search.followOffset(side, rep.change.from + rep.change.insert.length);
    search.recomputeNow({ left: nextLeft, right: nextRight });
    runLiveDiff(true);
  }, [session.readOnly, search, persistBookmarks, runLiveDiff]);

  const handleReplaceAll = useCallback(
    (target: "left" | "right" | "output" | "both") => {
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      const sides: Array<"left" | "right"> =
        target === "both" ? ["left", "right"] : target === "left" || target === "right" ? [target] : [];
      let nextLeft = leftDocRef.current;
      let nextRight = rightDocRef.current;
      let totalReplaced = 0;
      const changedSides: Array<"left" | "right"> = [];
      let nextBms = bookmarksRef.current;

      for (const side of sides) {
        const prevDoc = side === "left" ? nextLeft : nextRight;
        const sel = search.query.inSelection ? searchSelections[side] : undefined;
        const rep = computeReplaceAll(prevDoc, search.query, search.replacement, sel);
        if (!rep) continue;

        const stack = side === "left" ? leftUndoRef.current : rightUndoRef.current;
        stack.record({
          change: rep.change,
          deleted: prevDoc.slice(rep.change.from, rep.change.to),
          selectionBefore: { anchor: rep.change.from, head: rep.change.from },
          selectionAfter: {
            anchor: rep.change.from + rep.change.insert.length,
            head: rep.change.from + rep.change.insert.length,
          },
          coalescable: false,
        });
        if (side === "left") {
          nextLeft = rep.nextDoc;
          leftDocRef.current = nextLeft;
          setLeftDoc(nextLeft);
          trailingRef.current.left = nextLeft.endsWith("\n");
        } else {
          nextRight = rep.nextDoc;
          rightDocRef.current = nextRight;
          setRightDoc(nextRight);
          trailingRef.current.right = nextRight.endsWith("\n");
        }
        nextBms = adjustBookmarksForEdit(nextBms, side, prevDoc, rep.change, rep.nextDoc);
        totalReplaced += rep.count;
        changedSides.push(side);
      }

      if (totalReplaced === 0) return;

      setHistoryTick((t) => t + 1);
      setLastEditedSide(changedSides[changedSides.length - 1]);
      if (nextBms !== bookmarksRef.current) {
        persistBookmarks(nextBms, { left: nextLeft, right: nextRight });
      }
      setDirty({
        left: isDocDirty(nextLeft, savedDigestRef.current.left),
        right: isDocDirty(nextRight, savedDigestRef.current.right),
      });
      setStatusMsg(
        `Replaced ${totalReplaced.toLocaleString()} ${totalReplaced === 1 ? "match" : "matches"} in ${changedSides.join(" and ")}.`
      );
      search.recomputeNow({ left: nextLeft, right: nextRight });
      runLiveDiff(true);
    },
    [session.readOnly, search, searchSelections, persistBookmarks, runLiveDiff]
  );

  const openClipboardSession = useCallback(
    (clipText: string, mode: "file" | "selection", selectionText?: string) => {
      const clipKey = setClipboardText(clipText);
      if (mode === "selection" && selectionText !== undefined) {
        const selKey = setSelectionText(selectionText);
        const desc = createSession(
          {
            left: { slot: "left", path: selKey, displayName: "Selection", kind: "file" },
            right: { slot: "right", path: clipKey, displayName: "Clipboard", kind: "file" },
          },
          { view: "text", title: "Selection ↔ Clipboard" }
        );
        openTab(desc, { title: "Selection ↔ Clipboard" });
        return;
      }
      const targetPath = rightPath || leftPath;
      const targetName = targetPath
        ? isEphemeralKey(targetPath)
          ? ephemeralDisplayName(targetPath)
          : displayName(targetPath)
        : "Untitled";
      const desc = createSession(
        {
          left: { slot: "left", path: clipKey, displayName: "Clipboard", kind: "file" },
          ...(targetPath
            ? { right: { slot: "right", path: targetPath, displayName: targetName, kind: "file" } }
            : {}),
        },
        { view: "text", title: `Clipboard ↔ ${targetName}` }
      );
      openTab(desc, { title: `Clipboard ↔ ${targetName}` });
    },
    [leftPath, rightPath, openTab]
  );

  const handleCompareWithClipboard = useCallback(async () => {
    const res = await readSystemClipboardText();
    if (res.ok) {
      openClipboardSession(res.text, "file");
    } else {
      setClipboardFallback({ message: res.message, mode: "file" });
    }
  }, [openClipboardSession]);

  const handleCompareSelectionToClipboard = useCallback(async () => {
    let selectedText = "";
    const side = activeCellRef.current?.side ?? lastEditedSide;
    const doc = side === "left" ? leftDocRef.current : rightDocRef.current;
    const sel = searchSelections[side] ?? searchSelections.left ?? searchSelections.right;
    if (sel && sel.to > sel.from) {
      const selDoc =
        searchSelections[side] !== undefined
          ? doc
          : searchSelections.left !== undefined
            ? leftDocRef.current
            : rightDocRef.current;
      selectedText = selDoc.slice(sel.from, sel.to);
    } else if (typeof window !== "undefined") {
      selectedText = window.getSelection()?.toString() ?? "";
    }
    if (!selectedText) {
      setStatusMsg("Select text or lines first to compare selection with clipboard.");
      return;
    }
    const res = await readSystemClipboardText();
    if (res.ok) {
      openClipboardSession(res.text, "selection", selectedText);
    } else {
      setClipboardFallback({
        message: res.message,
        mode: "selection",
        selectionText: selectedText,
      });
    }
  }, [lastEditedSide, searchSelections, openClipboardSession]);

  const goToDiff = useCallback(
    (dir: "next" | "prev") => {
      if (diffGroups.length === 0) return;
      let targetIdx: number;
      if (dir === "next") {
        const next = diffGroups.find((g) => g.start > currentDiff);
        targetIdx = next ? next.start : diffGroups[0].start;
      } else {
        let prevIdx = diffGroups[diffGroups.length - 1].start;
        for (let i = diffGroups.length - 1; i >= 0; i--) {
          if (diffGroups[i].start < currentDiff) {
            prevIdx = diffGroups[i].start;
            break;
          }
        }
        targetIdx = prevIdx;
      }
      setCurrentDiff(targetIdx);
      setActiveRow(targetIdx);
      virtualRef.current?.scrollToIndex(targetIdx, "center");
      // Keep active search match anchored near the newly focused diff row.
      const curRes = resultRef.current;
      if (search.open && curRes && curRes.lines[targetIdx]) {
        const row = curRes.lines[targetIdx];
        const pane: "left" | "right" = row.line_number_left !== null ? "left" : "right";
        const lineNo = (pane === "left" ? row.line_number_left : row.line_number_right) ?? 1;
        const doc = pane === "left" ? leftDocRef.current : rightDocRef.current;
        const { from } = getLineRange(doc, computeLineStarts(doc), lineNo);
        search.followOffset(pane, from);
      }
    },
    [diffGroups, currentDiff, search]
  );

  const handleCommitEdit = useCallback(
    (
      side: "left" | "right",
      nextDoc: string,
      change: TextChange,
      selBefore: EditorSelection,
      selAfter: EditorSelection,
      opts: { coalescable: boolean; nextLineNumber: number; nextCol: number }
    ) => {
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      setError(null);
      const prevDoc = side === "left" ? leftDocRef.current : rightDocRef.current;
      const deleted = prevDoc.slice(change.from, change.to);
      const stack = side === "left" ? leftUndoRef.current : rightUndoRef.current;
      stack.record({
        change,
        deleted,
        selectionBefore: selBefore,
        selectionAfter: selAfter,
        coalescable: opts.coalescable,
      });
      setHistoryTick((t) => t + 1);
      setLastEditedSide(side);

      if (side === "left") {
        leftDocRef.current = nextDoc;
        setLeftDoc(nextDoc);
        trailingRef.current.left = nextDoc.endsWith("\n");
      } else {
        rightDocRef.current = nextDoc;
        setRightDoc(nextDoc);
        trailingRef.current.right = nextDoc.endsWith("\n");
      }

      const sideDirty = isDocDirty(nextDoc, savedDigestRef.current[side]);
      setDirty((d) => (d[side] === sideDirty ? d : { ...d, [side]: sideDirty }));

      const shiftedBms = adjustBookmarksForEdit(bookmarksRef.current, side, prevDoc, change, nextDoc);
      if (shiftedBms !== bookmarksRef.current) {
        persistBookmarks(shiftedBms, {
          left: side === "left" ? nextDoc : leftDocRef.current,
          right: side === "right" ? nextDoc : rightDocRef.current,
        });
      }

      const curCell = activeCellRef.current;
      const curResult = resultRef.current;
      if (curResult && curCell && curCell.side === side) {
        const lineChangedCount = deleted.includes("\n") || change.insert.includes("\n");
        if (!lineChangedCount) {
          // On large files (> 5k rows), skip rebuilding 100k TextRows on every single-line keystroke:
          // the active <textarea> overlay already renders the live edited line on top of that row,
          // and the debounced worker diff reconciles the grid cleanly.
          if (curResult.lines.length <= 5_000) {
            const oldRowText =
              (side === "left"
                ? curResult.lines[curCell.rowIndex]?.left_content
                : curResult.lines[curCell.rowIndex]?.right_content) ?? "";
            const nextStarts = computeLineStarts(nextDoc);
            const lineIdx = Math.max(0, Math.min(nextStarts.length - 1, opts.nextLineNumber - 1));
            const lineStart = nextStarts[lineIdx];
            const lineEnd =
              lineIdx + 1 < nextStarts.length ? nextStarts[lineIdx + 1] - 1 : nextDoc.length;
            const updatedLine = nextDoc.slice(lineStart, lineEnd);
            setResult((prev) =>
              prev
                ? applyOptimisticLineEdit(prev, side, curCell.rowIndex, curCell.lineNumber, oldRowText, updatedLine)
                : prev
            );
          }
        } else if (change.insert.includes("\n") && !deleted.includes("\n")) {
          const oldRowText =
            (side === "left"
              ? curResult.lines[curCell.rowIndex]?.left_content
              : curResult.lines[curCell.rowIndex]?.right_content) ?? "";
          const nextStarts = computeLineStarts(nextDoc);
          // Optimistic split so newly inserted line appears immediately at next row.
          const oldLineIdx = Math.max(0, curCell.lineNumber - 1);
          const lineStart = nextStarts[oldLineIdx] ?? 0;
          const nextLineIdx = Math.min(nextStarts.length - 1, opts.nextLineNumber - 1);
          const endOffset =
            nextLineIdx + 1 < nextStarts.length ? nextStarts[nextLineIdx + 1] - 1 : nextDoc.length;
          const chunk = nextDoc.slice(lineStart, endOffset);
          setResult((prev) =>
            prev
              ? applyOptimisticLineEdit(prev, side, curCell.rowIndex, curCell.lineNumber, oldRowText, chunk)
              : prev
          );
          const nextRowIdx = curCell.rowIndex + (opts.nextLineNumber - curCell.lineNumber);
          setActiveCell({ side, lineNumber: opts.nextLineNumber, rowIndex: Math.max(0, nextRowIdx) });
          setActiveRow(Math.max(0, nextRowIdx));
        } else {
          // Line join (Backspace/Delete across newline): update line number and let immediate/debounced diff align.
          const nextRowIdx = Math.max(0, curCell.rowIndex + (opts.nextLineNumber - curCell.lineNumber));
          setActiveCell({ side, lineNumber: opts.nextLineNumber, rowIndex: nextRowIdx });
          setActiveRow(nextRowIdx);
        }
      }

      pendingColRef.current = opts.nextCol;
      if (!composingRef.current) {
        runLiveDiff(false);
      }
    },
    [session.readOnly, runLiveDiff, persistBookmarks]
  );

  const handleUndo = useCallback(
    (side: "left" | "right") => {
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      const stack = side === "left" ? leftUndoRef.current : rightUndoRef.current;
      const curDoc = side === "left" ? leftDocRef.current : rightDocRef.current;
      const undone = stack.undo(curDoc);
      if (!undone) return;

      setHistoryTick((t) => t + 1);
      setLastEditedSide(side);
      if (side === "left") {
        leftDocRef.current = undone.doc;
        setLeftDoc(undone.doc);
        trailingRef.current.left = undone.doc.endsWith("\n");
      } else {
        rightDocRef.current = undone.doc;
        setRightDoc(undone.doc);
        trailingRef.current.right = undone.doc.endsWith("\n");
      }

      const sideDirty = isDocDirty(undone.doc, savedDigestRef.current[side]);
      setDirty((d) => ({ ...d, [side]: sideDirty }));

      if (activeCellRef.current?.side === side) {
        const lc = offsetToLineCol(computeLineStarts(undone.doc), undone.selection.head);
        pendingColRef.current = lc.col;
        setActiveCell((prev) =>
          prev && prev.side === side ? { ...prev, lineNumber: lc.line } : prev
        );
      }
      setStatusMsg(`Undid edit in ${side} pane.`);
      runLiveDiff(true);
    },
    [session.readOnly, runLiveDiff, persistBookmarks]
  );

  const handleRedo = useCallback(
    (side: "left" | "right") => {
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      const stack = side === "left" ? leftUndoRef.current : rightUndoRef.current;
      const curDoc = side === "left" ? leftDocRef.current : rightDocRef.current;
      const redone = stack.redo(curDoc);
      if (!redone) return;

      setHistoryTick((t) => t + 1);
      setLastEditedSide(side);
      if (side === "left") {
        leftDocRef.current = redone.doc;
        setLeftDoc(redone.doc);
        trailingRef.current.left = redone.doc.endsWith("\n");
      } else {
        rightDocRef.current = redone.doc;
        setRightDoc(redone.doc);
        trailingRef.current.right = redone.doc.endsWith("\n");
      }

      const sideDirty = isDocDirty(redone.doc, savedDigestRef.current[side]);
      setDirty((d) => ({ ...d, [side]: sideDirty }));

      if (activeCellRef.current?.side === side) {
        const lc = offsetToLineCol(computeLineStarts(redone.doc), redone.selection.head);
        pendingColRef.current = lc.col;
        setActiveCell((prev) =>
          prev && prev.side === side ? { ...prev, lineNumber: lc.line } : prev
        );
      }
      setStatusMsg(`Redid edit in ${side} pane.`);
      runLiveDiff(true);
    },
    [session.readOnly, runLiveDiff, persistBookmarks]
  );

  const activeUndoSide: "left" | "right" = activeCell?.side ?? lastEditedSide;
  const canUndoActive =
    activeUndoSide === "left" ? leftUndoRef.current.canUndo() : rightUndoRef.current.canUndo();
  const canRedoActive =
    activeUndoSide === "left" ? leftUndoRef.current.canRedo() : rightUndoRef.current.canRedo();

  // Listen to Electron menu actions (Edit > Find, Edit > Go to Line, File > Compare with Clipboard).
  useEffect(() => {
    const off = window.bcDesktop?.onMenuAction?.((action) => {
      if (action === "find") {
        search.openFind(false);
        setFindFocusToken((t) => t + 1);
      } else if (action === "goto") {
        setGoToOpen(true);
      } else if (action === "compare-clipboard") {
        void handleCompareWithClipboard();
      }
    });
    return () => {
      off?.();
    };
  }, [search, handleCompareWithClipboard]);

  useEffect(() => {
    const clearChord = () => {
      setBookmarkChordActive(false);
      if (bookmarkChordTimerRef.current) {
        clearTimeout(bookmarkChordTimerRef.current);
        bookmarkChordTimerRef.current = null;
      }
    };

    const handler = (e: KeyboardEvent) => {
      if (bookmarkChordRef.current) {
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
          return;
        }
        return;
      }

      if (e.altKey && e.key === "ArrowDown") {
        e.preventDefault();
        goToDiff("next");
        return;
      }
      if (e.altKey && e.key === "ArrowUp") {
        e.preventDefault();
        goToDiff("prev");
        return;
      }

      const mod = e.metaKey || e.ctrlKey;
      const lower = e.key.toLowerCase();

      if (mod && !e.altKey && lower === "f") {
        e.preventDefault();
        search.openFind(false);
        setFindFocusToken((t) => t + 1);
        return;
      }
      if (mod && !e.altKey && lower === "h") {
        e.preventDefault();
        search.openFind(true);
        setFindFocusToken((t) => t + 1);
        setReplaceFocusToken((t) => t + 1);
        return;
      }
      if (mod && !e.altKey && lower === "g") {
        e.preventDefault();
        setGoToOpen(true);
        return;
      }
      if (mod && !e.altKey && lower === "k") {
        e.preventDefault();
        setBookmarkChordActive(true);
        setStatusMsg("Bookmark chord: press 0–9 or Enter to toggle, J/K to cycle.");
        if (bookmarkChordTimerRef.current) clearTimeout(bookmarkChordTimerRef.current);
        bookmarkChordTimerRef.current = setTimeout(() => {
          setBookmarkChordActive(false);
          bookmarkChordTimerRef.current = null;
        }, 2500);
        return;
      }
      if (e.key === "F3") {
        e.preventDefault();
        if (e.shiftKey) search.prevMatch();
        else search.nextMatch();
        return;
      }

      // View-level Undo/Redo when focus is not inside a text input/textarea.
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.isContentEditable)
      ) {
        return;
      }
      if (mod && lower === "z") {
        e.preventDefault();
        if (e.shiftKey) handleRedo(activeUndoSide);
        else handleUndo(activeUndoSide);
      } else if (mod && lower === "y" && !e.shiftKey) {
        e.preventDefault();
        handleRedo(activeUndoSide);
      }
    };
    window.addEventListener("keydown", handler);
    return () => {
      window.removeEventListener("keydown", handler);
      if (bookmarkChordTimerRef.current) {
        clearTimeout(bookmarkChordTimerRef.current);
        bookmarkChordTimerRef.current = null;
      }
    };
  }, [
    goToDiff,
    handleUndo,
    handleRedo,
    activeUndoSide,
    search,
    handleToggleBookmarkCurrent,
    handleCycleBookmark,
  ]);

  const handleCopyRows = useCallback(
    (dir: CopyDirection, rowIndexes: number[], msg: string) => {
      const current = resultRef.current;
      if (!current) return;
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      const targetSide: "left" | "right" = dir === "left-to-right" ? "right" : "left";
      const targetDoc = targetSide === "left" ? leftDocRef.current : rightDocRef.current;
      const tx = computeCopyTransaction(
        current.lines,
        rowIndexes,
        current.stats,
        dir,
        targetDoc,
        trailingRef.current[targetSide]
      );
      if (!tx) return;

      const stack = targetSide === "left" ? leftUndoRef.current : rightUndoRef.current;
      stack.record({
        change: tx.change,
        deleted: targetDoc.slice(tx.change.from, tx.change.to),
        selectionBefore: { anchor: tx.change.from, head: tx.change.from },
        selectionAfter: {
          anchor: tx.change.from + tx.change.insert.length,
          head: tx.change.from + tx.change.insert.length,
        },
        coalescable: false,
      });
      setHistoryTick((t) => t + 1);
      setLastEditedSide(targetSide);

      if (targetSide === "left") {
        leftDocRef.current = tx.nextDoc;
        setLeftDoc(tx.nextDoc);
      } else {
        rightDocRef.current = tx.nextDoc;
        setRightDoc(tx.nextDoc);
      }

      setResult((prev) => (prev ? { ...prev, lines: tx.lines, stats: tx.stats } : prev));
      const nextDirty = isDocDirty(tx.nextDoc, savedDigestRef.current[targetSide]);
      setDirty((d) => ({ ...d, [targetSide]: nextDirty }));
      setStatusMsg(msg);
      runLiveDiff(true);
    },
    [session.readOnly, runLiveDiff, persistBookmarks]
  );

  const handleCopyRow = useCallback(
    (dir: CopyDirection, rowIndex: number) => {
      handleCopyRows(dir, [rowIndex], "Line copied. Save the modified side to persist.");
    },
    [handleCopyRows]
  );

  const handleActivateRow = useCallback(
    (index: number, row: TextRow) => {
      if (row.kind === "equal" || row.kind === "spacer") return;
      if (row.left !== null) {
        handleCopyRow("left-to-right", index);
      } else if (row.right !== null) {
        handleCopyRow("right-to-left", index);
      }
    },
    [handleCopyRow]
  );

  const handleCopyBlock = useCallback(
    (dir: CopyDirection) => {
      if (!currentGroup || !result) return;
      const indexes: number[] = [];
      for (let i = currentGroup.start; i <= currentGroup.end; i++) indexes.push(i);
      handleCopyRows(dir, indexes, "Block copied. Save the modified side to persist.");
    },
    [currentGroup, result, handleCopyRows]
  );

  const handleCopyAll = useCallback(
    (dir: CopyDirection) => {
      const current = resultRef.current;
      if (!current) return;
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      const targetSide: "left" | "right" = dir === "left-to-right" ? "right" : "left";
      if (dirty[targetSide]) {
        if (!window.confirm("Target pane has unsaved edits. Replace the entire pane?")) return;
      }
      const sourceDoc = dir === "left-to-right" ? leftDocRef.current : rightDocRef.current;
      const targetDoc = targetSide === "left" ? leftDocRef.current : rightDocRef.current;
      const tx = computeCopyAllTransaction(sourceDoc, targetDoc);
      if (tx) {
        const stack = targetSide === "left" ? leftUndoRef.current : rightUndoRef.current;
        stack.record({
          change: tx.change,
          deleted: targetDoc.slice(tx.change.from, tx.change.to),
          selectionBefore: { anchor: 0, head: 0 },
          selectionAfter: { anchor: 0, head: 0 },
          coalescable: false,
        });
        setHistoryTick((t) => t + 1);
      }
      setLastEditedSide(targetSide);

      if (targetSide === "left") {
        leftDocRef.current = sourceDoc;
        setLeftDoc(sourceDoc);
        trailingRef.current.left = trailingRef.current.right;
      } else {
        rightDocRef.current = sourceDoc;
        setRightDoc(sourceDoc);
        trailingRef.current.right = trailingRef.current.left;
      }

      setResult((prev) => (prev ? copyAll(prev.lines, prev.stats, dir) : prev));
      const nextDirty = isDocDirty(sourceDoc, savedDigestRef.current[targetSide]);
      setDirty((d) => ({ ...d, [targetSide]: nextDirty }));
      setStatusMsg(
        dir === "left-to-right"
          ? "Whole file copied left → right. Save right to persist."
          : "Whole file copied right → left. Save left to persist."
      );
      runLiveDiff(true);
    },
    [dirty, session.readOnly, runLiveDiff]
  );

  const handleSave = useCallback(
    async (side: "left" | "right"): Promise<boolean> => {
      const pathKey = saveTargetRef.current[side] ?? (side === "left" ? leftPath : rightPath);
      if (!pathKey || !resultRef.current) return false;
      const content = side === "left" ? leftDocRef.current : rightDocRef.current;
      try {
        const name = displayName(pathKey);
        const res = await saveTextToFile(pathKey, name, content, {
          locked: Boolean(session.readOnly),
        });
        if (res.mode === "cancelled") return false;
        setStatusMsg(res.mode === "download" ? `Downloaded ${name}` : `Saved ${name}`);
        if (res.key) {
          savedDigestRef.current[side] = digestDoc(content);
          fileStatRef.current[side] = snapshotFileStat(res.key);
          const currentDoc = side === "left" ? leftDocRef.current : rightDocRef.current;
          setDirty((d) => ({
            ...d,
            [side]: isDocDirty(currentDoc, savedDigestRef.current[side]),
          }));
          setExternalChangedSides((prev) => prev.filter((s) => s !== side));
          if (res.key !== pathKey) saveTargetRef.current[side] = res.key;
        }
        return true;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return false;
      }
    },
    [leftPath, rightPath, session.readOnly]
  );

  // Sync runtime dirty state and save handler with the active tab.
  useEffect(() => {
    if (!activeTabId) return;
    setTabDirty(activeTabId, anyDirty);
  }, [activeTabId, anyDirty, setTabDirty]);

  useEffect(() => {
    if (!activeTabId) return;
    return registerTabSaveHandler(activeTabId, async () => {
      if (dirty.left && !(await handleSave("left"))) return false;
      if (dirty.right && !(await handleSave("right"))) return false;
      return true;
    });
  }, [activeTabId, dirty.left, dirty.right, handleSave]);

  const handleSelectRow = useCallback((rowIndex: number) => {
    setActiveRow(rowIndex);
  }, []);

  const handleStartEdit = useCallback(
    (side: "left" | "right", rowIndex: number, lineNo: number) => {
      setActiveRow(rowIndex);
      setLastEditedSide(side);
      setActiveCell({ side, lineNumber: lineNo, rowIndex });
      setFocusRequestToken((t) => t + 1);
    },
    []
  );

  const handleActivateSide = useCallback((side: "left" | "right") => {
    const curResult = resultRef.current;
    if (!curResult || curResult.lines.length === 0) return;
    const preferredRow = activeRow >= 0 && activeRow < curResult.lines.length ? activeRow : 0;
    const row = curResult.lines[preferredRow];
    const directLine = side === "left" ? row.line_number_left : row.line_number_right;
    if (directLine !== null) {
      setLastEditedSide(side);
      setActiveCell({ side, lineNumber: directLine, rowIndex: preferredRow });
      setFocusRequestToken((t) => t + 1);
      return;
    }
    const fallbackRow = findRowForSideLine(curResult.lines, side, 1);
    if (fallbackRow >= 0) {
      const ln =
        (side === "left"
          ? curResult.lines[fallbackRow].line_number_left
          : curResult.lines[fallbackRow].line_number_right) ?? 1;
      setLastEditedSide(side);
      setActiveCell({ side, lineNumber: ln, rowIndex: fallbackRow });
      setFocusRequestToken((t) => t + 1);
    }
  }, [activeRow]);

  const handleMoveToLine = useCallback(
    (side: "left" | "right", lineNumber: number, preferredCol?: number) => {
      const curResult = resultRef.current;
      if (!curResult) return;
      const rowIndex = findRowForSideLine(curResult.lines, side, lineNumber);
      if (rowIndex < 0) return;
      if (preferredCol !== undefined) pendingColRef.current = preferredCol;
      setActiveRow(rowIndex);
      setActiveCell({ side, lineNumber, rowIndex });
      virtualRef.current?.scrollToIndex(rowIndex, "nearest");
    },
    []
  );

  const handleEscapeEditor = useCallback(() => {
    setActiveCell(null);
    const gridEl = gridWrapRef.current?.querySelector<HTMLElement>('[data-testid="text-compare-grid"]');
    gridEl?.focus();
  }, []);

  const renderDiffRow = useCallback(
    (row: TextRow, index: number, meta: { isActive: boolean }) => (
      <DiffRow
        row={row}
        index={index}
        fontSize={fontSize}
        lineHeight={lineHeight}
        wordWrap={wordWrap}
        inCurrentGroup={
          currentGroup !== null && index >= currentGroup.start && index <= currentGroup.end
        }
        isActive={meta.isActive}
        syntaxHighlighting={syntaxOptions.syntaxHighlighting}
        highlightChangedLines={syntaxOptions.highlightChangedLines}
        ignoreUnimportant={syntaxOptions.ignoreUnimportant}
        leftSelection={leftSelection}
        rightSelection={rightSelection}
        leftSearchRanges={
          row.leftLineNo !== null && leftSearchByLine ? leftSearchByLine.get(row.leftLineNo) : undefined
        }
        rightSearchRanges={
          row.rightLineNo !== null && rightSearchByLine ? rightSearchByLine.get(row.rightLineNo) : undefined
        }
        leftBookmark={row.leftLineNo !== null ? leftBookmarkMap.get(row.leftLineNo) : undefined}
        rightBookmark={row.rightLineNo !== null ? rightBookmarkMap.get(row.rightLineNo) : undefined}
        onSelectLine={handleSelectLine}
        onCopyRow={handleCopyRow}
        onSelectRow={handleSelectRow}
        onStartEdit={handleStartEdit}
      />
    ),
    [
      fontSize,
      lineHeight,
      wordWrap,
      currentGroup,
      syntaxOptions.syntaxHighlighting,
      syntaxOptions.highlightChangedLines,
      syntaxOptions.ignoreUnimportant,
      leftSelection,
      rightSelection,
      leftSearchByLine,
      rightSearchByLine,
      leftBookmarkMap,
      rightBookmarkMap,
      handleSelectLine,
      handleCopyRow,
      handleSelectRow,
      handleStartEdit,
    ]
  );

  const renderInlineOverlay = useCallback(
    (helpers: VirtualOverlayHelpers) => (
      <InlinePaneOverlay
        helpers={helpers}
        activeCell={activeCell}
        leftDoc={leftDoc}
        rightDoc={rightDoc}
        readOnly={Boolean(session.readOnly)}
        fontSize={fontSize}
        lineHeight={lineHeight}
        wordWrap={wordWrap}
        tabWidth={tabWidth}
        grammar={activeGrammar}
        focusRequestToken={focusRequestToken}
        pendingColRef={pendingColRef}
        onActivateSide={handleActivateSide}
        onMoveToLine={handleMoveToLine}
        onCommitEdit={handleCommitEdit}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onSaveShortcut={(side) => {
          void handleSave(side);
        }}
        onEscape={handleEscapeEditor}
        onCompositionChange={(composing) => {
          composingRef.current = composing;
        }}
        onSelectionChange={(side, sel) => {
          setCharSelections((prev) => ({ ...prev, [side]: sel }));
        }}
      />
    ),
    [
      activeCell,
      leftDoc,
      rightDoc,
      session.readOnly,
      fontSize,
      lineHeight,
      wordWrap,
      tabWidth,
      activeGrammar,
      focusRequestToken,
      handleActivateSide,
      handleMoveToLine,
      handleCommitEdit,
      handleUndo,
      handleRedo,
      handleSave,
      handleEscapeEditor,
    ]
  );

  const stats = result?.stats;
  const charWidth = fontSize * 0.62;
  const leftContentWidth = Math.ceil((rowsBundle?.maxLeftChars ?? 0) * charWidth + 80);
  const rightContentWidth = Math.ceil((rowsBundle?.maxRightChars ?? 0) * charWidth + 80);

  const liveAnnouncement =
    diffGroups.length === 0
      ? result
        ? "No differences"
        : ""
      : currentGroupIdx >= 0
        ? `Difference ${currentGroupIdx + 1} of ${diffGroups.length}, row ${currentDiff + 1}`
        : `${diffGroups.length} differences`;

  return (
    <ComparisonShell
      type="text"
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={guarded(updateLeftPath)}
      onRightPathChange={guarded(updateRightPath)}
      onRefresh={handleRefresh}
      loading={job.running}
      readOnly={session.readOnly}
      progress={job.visibleProgress}
      onCancel={job.cancel}
      stale={job.stale || diffStale}
      confirmLeave={confirmDiscard}
      centerActions={
        <>
          <button
            title="Copy whole file left to right"
            onClick={() => handleCopyAll("left-to-right")}
            disabled={!result}
            className="toolbar-btn rounded-md p-1.5 text-bc-text-muted hover:text-bc-text disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ArrowRightToLine size={16} />
          </button>
          <button
            title="Copy whole file right to left"
            onClick={() => handleCopyAll("right-to-left")}
            disabled={!result}
            className="toolbar-btn rounded-md p-1.5 text-bc-text-muted hover:text-bc-text disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ArrowLeftToLine size={16} />
          </button>
        </>
      }
      toolbar={
        <>
          <ToolButton title="Previous difference (Alt+↑)" onClick={() => goToDiff("prev")}>
            <ChevronUp size={16} />
          </ToolButton>
          <ToolButton title="Next difference (Alt+↓)" onClick={() => goToDiff("next")}>
            <ChevronDown size={16} />
          </ToolButton>
          <span className="text-xs text-bc-text-muted px-1">
            {diffGroups.length > 0
              ? `${currentGroupIdx >= 0 ? currentGroupIdx + 1 : "–"}/${diffGroups.length} differences`
              : "No differences"}
          </span>
          <ToolSeparator />
          <ToolButton
            title="Copy current block left to right"
            onClick={() => handleCopyBlock("left-to-right")}
            disabled={currentDiff < 0}
          >
            <ArrowRight size={16} />
          </ToolButton>
          <ToolButton
            title="Copy current block right to left"
            onClick={() => handleCopyBlock("right-to-left")}
            disabled={currentDiff < 0}
          >
            <ArrowLeft size={16} />
          </ToolButton>
          <ToolSeparator />
          <ToolButton
            title={`Undo ${activeUndoSide} pane (Ctrl+Z)`}
            onClick={() => handleUndo(activeUndoSide)}
            disabled={!canUndoActive || Boolean(session.readOnly)}
          >
            <Undo2 size={16} />
          </ToolButton>
          <ToolButton
            title={`Redo ${activeUndoSide} pane (Ctrl+Shift+Z)`}
            onClick={() => handleRedo(activeUndoSide)}
            disabled={!canRedoActive || Boolean(session.readOnly)}
          >
            <Redo2 size={16} />
          </ToolButton>
          <ToolSeparator />
          <ToolButton title="Toggle word wrap" active={wordWrap} onClick={toggleWordWrap}>
            <WrapText size={16} />
          </ToolButton>
          {!wordWrap && (
            <ToolButton
              title="Link horizontal scroll"
              active={linkHScroll}
              onClick={() => setLinkHScroll((v) => !v)}
            >
              <Link2 size={16} />
            </ToolButton>
          )}
          <ToolButton
            title="Ignore whitespace"
            active={options.ignore_whitespace}
            onClick={guarded(() => updateTextOptions((o) => ({ ...o, ignore_whitespace: !o.ignore_whitespace })))}
          >
            <Space size={16} />
          </ToolButton>
          <ToolButton
            title="Ignore case"
            active={options.ignore_case}
            onClick={guarded(() => updateTextOptions((o) => ({ ...o, ignore_case: !o.ignore_case })))}
          >
            <CaseSensitive size={16} />
          </ToolButton>
          <ToolButton
            title="Ignore blank lines"
            active={options.ignore_blank_lines}
            onClick={guarded(() => updateTextOptions((o) => ({ ...o, ignore_blank_lines: !o.ignore_blank_lines })))}
          >
            <AlignJustify size={16} />
          </ToolButton>
          <ToolSeparator />
          <SyntaxImportanceControls
            syntaxOptions={syntaxOptions}
            onChangeSyntaxOptions={updateSyntaxOptions}
            importance={importanceRules}
            onChangeImportance={guarded(updateImportanceRules)}
            detectedGrammarLabel={
              activeFormat?.grammarId ? getGrammar(activeFormat.grammarId)?.label : undefined
            }
            disabled={!leftPath || !rightPath}
          />
          <ToolSeparator />
          <DiffStrategyControls
            diffOptions={diffOptions}
            onChangeDiffOptions={guarded(updateDiffOptions)}
            leftSelection={leftSelection}
            rightSelection={rightSelection}
            onChangeLeftSelection={setLeftSelection}
            onChangeRightSelection={setRightSelection}
            totalLeftLines={stats?.total_left ?? 0}
            totalRightLines={stats?.total_right ?? 0}
            disabled={!leftPath || !rightPath}
          />
          <ToolSeparator />
          <ToolButton
            title="Find / Replace (Ctrl+F)"
            active={search.open}
            onClick={() => {
              search.openFind(false);
              setFindFocusToken((t) => t + 1);
            }}
            disabled={!result}
          >
            <Search size={15} />
          </ToolButton>
          <ToolButton
            title="Go to line (Ctrl+G)"
            active={goToOpen}
            onClick={() => setGoToOpen((v) => !v)}
            disabled={!result}
          >
            <Navigation size={15} />
          </ToolButton>
          <BookmarksMenu
            bookmarks={bookmarks}
            chordActive={bookmarkChordActive}
            onToggleCurrent={() => handleToggleBookmarkCurrent()}
            onJump={(bm) => jumpToPaneLocation(bm.pane, bm.line, 1)}
            onReanchor={handleReanchorBookmarks}
            onClearAll={handleClearBookmarks}
          />
          <ToolButton
            title="Compare with Clipboard"
            onClick={() => void handleCompareWithClipboard()}
          >
            <ClipboardPaste size={15} />
          </ToolButton>
          <ToolButton
            title="Compare Selection to Clipboard"
            onClick={() => void handleCompareSelectionToClipboard()}
            disabled={!result}
          >
            <Scissors size={15} />
          </ToolButton>
          <ToolSeparator />
          <ToolButton title="Save left" onClick={() => handleSave("left")} disabled={!dirty.left}>
            <Save size={16} /> L{dirty.left ? " •" : ""}
          </ToolButton>
          <ToolButton title="Save right" onClick={() => handleSave("right")} disabled={!dirty.right}>
            <Save size={16} /> R{dirty.right ? " •" : ""}
          </ToolButton>
        </>
      }
      footer={
        <div className="flex items-center gap-4">
          {stats && (
            <>
              <span>Equal: {stats.equal_lines}</span>
              <span className="text-bc-diff">Modified: {stats.modified_lines}</span>
              <span className="text-bc-equal">Added: {stats.inserted_lines}</span>
              <span className="text-bc-left">Deleted: {stats.deleted_lines}</span>
              {stats.unimportant_lines !== undefined && stats.unimportant_lines > 0 && (
                <span data-testid="unimportant-lines-count" className="text-bc-blue">
                  Minor: {stats.unimportant_lines}
                </span>
              )}
              <span>
                Lines: {stats.total_left} / {stats.total_right}
              </span>
              {result?.meta && (
                <span data-testid="diff-algorithm-used" className="text-bc-text-muted">
                  Strategy: {result.meta.algorithmUsed}
                </span>
              )}
              {result?.degraded && (
                <span className="text-amber-600 dark:text-amber-400">Approximate diff</span>
              )}
              {diffStale && (
                <span data-testid="diff-stale-indicator" className="text-amber-600 dark:text-amber-400">
                  Diff stale
                </span>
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
        <span className="sr-only" aria-live="polite" data-testid="diff-live-region">
          {liveAnnouncement}
        </span>
        <RestoreBanner names={unrestorable} />
        {search.open && result && (
          <FindReplaceBar
            query={search.query}
            replacement={search.replacement}
            result={search.result}
            error={search.error}
            searching={search.searching}
            activeIndex={search.activeIndex}
            showReplace={search.showReplace}
            readOnly={Boolean(session.readOnly)}
            allowedScopes={["both", "left", "right"]}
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
              handleEscapeEditor();
            }}
          />
        )}
        {goToOpen && result && (
          <GoToDialog
            docs={searchDocs}
            availablePanes={["left", "right"]}
            defaultPane={activeCell?.side ?? lastEditedSide}
            onJump={(pane, line, column) => jumpToPaneLocation(pane, line, column)}
            onClose={() => {
              setGoToOpen(false);
            }}
          />
        )}
        {clipboardFallback && (
          <ClipboardCompareModal
            message={clipboardFallback.message}
            targetDescription={
              clipboardFallback.mode === "selection"
                ? "current selection"
                : rightPath
                  ? displayName(rightPath)
                  : leftPath
                    ? displayName(leftPath)
                    : undefined
            }
            onConfirm={(pasted) => {
              const fb = clipboardFallback;
              setClipboardFallback(null);
              openClipboardSession(pasted, fb.mode, fb.selectionText);
            }}
            onClose={() => setClipboardFallback(null)}
          />
        )}
        {externalChangedSides.length > 0 && (
          <div
            role="status"
            data-testid="external-change-banner"
            className="flex items-center justify-between gap-2 border-b border-amber-300/60 bg-amber-50 px-4 py-1.5 text-xs text-amber-900 dark:border-amber-700/40 dark:bg-amber-950/40 dark:text-amber-200"
          >
            <span>
              {externalChangedSides.map((s) => (s === "left" ? displayName(leftPath) : displayName(rightPath))).join(" and ")} changed on disk.
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleReloadExternal()}
                className="inline-flex items-center gap-1 rounded border border-amber-500/50 bg-amber-500/15 px-2 py-0.5 font-medium hover:bg-amber-500/25"
              >
                <RefreshCw size={12} /> Reload from disk
              </button>
              <button
                type="button"
                onClick={() => void handleKeepEditorContents()}
                className="rounded border border-bc-border px-2 py-0.5 hover:bg-bc-panel"
              >
                Keep editor contents
              </button>
            </div>
          </div>
        )}
        <div className="flex-1 overflow-hidden">
          {error && !result ? (
            <div className="flex flex-col items-center justify-center gap-3 h-full text-bc-diff p-4 text-center">
              <div>{error}</div>
              {binaryBlocked && (
                <button
                  onClick={() =>
                    onOpen(createSession(session.inputs, { view: "hex", formatId: "hex.binary" }))
                  }
                  className="btn-primary inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium text-white"
                >
                  <Binary size={14} /> Open in Hex Compare
                </button>
              )}
            </div>
          ) : !result ? (
            <div className="flex items-center justify-center h-full text-bc-text-muted">
              {job.running ? "Comparing..." : "Select files to compare"}
            </div>
          ) : (
            <div
              ref={gridWrapRef}
              onWheel={handleGridWheel}
              className="flex h-full flex-col overflow-hidden bg-bc-bg"
              style={{ fontFamily: "var(--font-mono)" }}
            >
              <div className="flex flex-1 min-h-0 overflow-hidden">
                <VirtualRows
                  ref={virtualRef}
                  rows={rows}
                  rowHeight={lineHeight}
                  overscan={8}
                  variableHeight={wordWrap}
                  measureResetKey={fontSize}
                  renderRow={renderDiffRow}
                  renderOverlay={renderInlineOverlay}
                  onScrollTopChange={handleScrollTopChange}
                  onApproximateChange={setLayoutApproximate}
                  colCount={2}
                  ariaLabel="Text comparison"
                  activeIndex={activeRow}
                  onActiveIndexChange={setActiveRow}
                  onActivateRow={handleActivateRow}
                  className="flex-1 overflow-auto bg-bc-bg"
                  testId="text-compare-grid"
                />
              </div>
              {!wordWrap && rows.length > 0 && (
                <div className="flex shrink-0 border-t border-bc-border/40 bg-bc-panel/30">
                  <div
                    ref={leftHScrollRef}
                    data-testid="left-hscroll"
                    onScroll={(e) => handleHorizontalBarScroll("left", e)}
                    className="flex-1 min-w-0 overflow-x-auto overflow-y-hidden h-3"
                  >
                    <div style={{ width: leftContentWidth, height: 1 }} />
                  </div>
                  <div className="w-12 shrink-0 border-x border-bc-border/40" />
                  <div
                    ref={rightHScrollRef}
                    data-testid="right-hscroll"
                    onScroll={(e) => handleHorizontalBarScroll("right", e)}
                    className="flex-1 min-w-0 overflow-x-auto overflow-y-hidden h-3"
                  >
                    <div style={{ width: rightContentWidth, height: 1 }} />
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </ComparisonShell>
  );
}

export default TextCompareView;
