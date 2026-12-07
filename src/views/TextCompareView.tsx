import {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useMemo,
  useCallback,
  useDeferredValue,
  useId,
} from "react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { Splitter } from "@/components/layout";
import {
  BOTTOM_PANEL_DEFAULT,
  BOTTOM_PANEL_MIN,
  getEffectiveSplitRatio,
  SIDE_PANEL_DEFAULT,
  SIDE_PANEL_MAX,
  SIDE_PANEL_MIN,
  SPLIT_RATIO_DEFAULT,
  SPLIT_RATIO_MAX,
  SPLIT_RATIO_MIN,
} from "@/lib/layout";
import { useLayoutStore, useViewLayout } from "@/stores/layoutStore";
import { useCommandHandlers } from "@/components/commands";
import { requestConfirmation } from "@/lib/commands";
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
import { DisplayControls } from "@/components/DisplayControls";
import { DetailsPanel, type DetailsDock, type DetailsTabId } from "@/components/DetailsPanel";
import { OverviewMap } from "@/components/OverviewMap";
import {
  DEFAULT_SAVE_POLICY,
  EncodingControls,
  SaveEncodingWarningModal,
  TransformPreviewModal,
  type SaveEncodingWarningState,
  type SavePolicySettings,
  type SideDocumentState,
  type TextTransformAction,
} from "@/components/text";
import { RestoreBanner } from "@/components/RestoreBanner";
import { useReportSource } from "@/components/report";
import { EmptyState, NoInputState, useSessionFeedback } from "@/components/feedback";
import { useT } from "@/lib/i18n";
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
  buildProjectedRowsWithMetrics,
  CollapsedRow,
  DiffRow,
  findDiffGroupIndex,
  VirtualRows,
  type ProjectedRow,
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
import { pickFile, saveTextToFile, reloadFromDisk } from "@/lib/api";
import type { DiffOptions } from "@/lib/diff";
import {
  createDebouncedJobScheduler,
  DEBOUNCE_TEXT_MS,
  isCancelledError,
  isWorkerCrashedError,
  startExtractTextJob,
  startTextCompareJob,
  useJobRunner,
  type DebouncedJobScheduler,
  type TextCompareJobOutput,
} from "@/lib/jobs";
import {
  ReadOnlyEncodingError,
  UnrepresentableCharacterError,
  convertLineEndings,
  decodeText,
  decodeTextPreservingEndings,
  ensureFinalNewline,
  formatEncodingLabel,
  previewTextTransform,
  spacesToTabs,
  tabsToSpaces,
  trimTrailingWhitespace,
  type LineEnding,
  type TextTransformPreview,
} from "@/lib/text";
import { useUnsavedGuard } from "@/lib/useUnsavedGuard";
import { copyAll, type CopyDirection } from "@/lib/textOps";
import {
  aliveOrEmpty,
  deadDisplayNames,
  displayName,
} from "@/lib/fileStore";
import { isFsError, readPathBytes, readPathSample, statPath } from "@/lib/fs";
import { isSnapshotPath } from "@/lib/snapshot";
import {
  DEFAULT_RULES,
  getGrammar,
  mergeRules,
  resolveImportanceRules,
  toTextOptions,
  type ImportanceRules,
} from "@/lib/compare";
import { getFormat, isBinarySample, resolveFormat, rulesFor } from "@/lib/formats";
import {
  computeAlignmentDetails,
  computeFileInfo,
  computeHexDetails,
  computeTextDetails,
  createSession,
  detectEncodingFromBytes,
  detectLineEndings,
  effectiveFontSize,
  effectiveLineHeight,
  expandCollapsedRange,
  findProjectedIndexForOriginalLine,
  makeSessionInput,
  NARROW_LAYOUT_BREAKPOINT,
  originalLineOfDisplayRow,
  projectRows,
  readPersistedDisplaySettings,
  serializeDisplaySettings,
  type LineEndingInfo,
  type TextDisplaySettings,
  type TextLayout,
  type ViewProps,
} from "@/lib/views";
import { assertSessionUnlocked, registerTabSaveHandler } from "@/lib/sessions";
import {
  computeCopyAllTransaction,
  computeCopyTransaction,
  computeLineStarts,
  diffStringToChange,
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
import { useSettingsStore } from "@/stores/settingsStore";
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
  Braces,
  X,
  ArrowUpToLine,
  ArrowDownToLine,
  ArrowLeftRight,
} from "lucide-react";
import {
  buildMoveBlocks,
  countMoves,
  findAdjacentMoveBlock,
  findMoveCounterpart,
  moveBlockAt,
} from "@/lib/diff/moveNav";
import { compareStructuredText, structureLanguageFor } from "@/lib/structure";

async function fileIsBinary(key: string): Promise<boolean> {
  if (!key || isEphemeralKey(key)) return false;
  try {
    const sample = await readPathSample(key, 8192);
    return isBinarySample(sample);
  } catch {
    return false;
  }
}

async function snapshotFileStat(key: string): Promise<FileStatSnapshot | null> {
  if (!key || isEphemeralKey(key)) return null;
  try {
    const st = await statPath(key);
    if (st.kind !== "file") return null;
    return { size: st.size, lastModified: st.mtimeMs };
  } catch {
    return null;
  }
}

async function statStoredFileSilently(key: string): Promise<FileStatSnapshot | null> {
  return snapshotFileStat(key);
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

function defaultSideDocState(): SideDocumentState {
  return {
    encoding: "utf-8",
    bom: false,
    confidence: "high",
    lineEnding: "\n",
    mixedLineEndings: false,
    lineEndingCounts: { "\n": 0, "\r\n": 0, "\r": 0 },
    finalNewline: false,
  };
}

function getBuiltinConverterId(pathKey: string): string | undefined {
  if (!pathKey || isEphemeralKey(pathKey)) return undefined;
  const fmt = resolveFormat({ path: displayName(pathKey) });
  if (fmt.conversion?.kind === "builtin" && fmt.conversion.id) {
    return fmt.conversion.id;
  }
  return undefined;
}

async function inspectStoredFileMeta(
  key: string,
  encodingHint?: string,
  forceHint?: boolean
): Promise<{
  encoding: string;
  lineEndings: LineEndingInfo;
  sampleBytes: Uint8Array;
  size: number;
  lastModified: number;
  docState: SideDocumentState;
} | null> {
  if (!key || isEphemeralKey(key)) return null;
  let st;
  try {
    st = await statPath(key);
  } catch {
    return null;
  }
  if (st.kind !== "file") return null;
  const maxFullRead = 2 * 1024 * 1024;
  const sliceLen = Math.min(st.size, st.size <= maxFullRead ? st.size : 65_536);
  const bytes =
    sliceLen > 0
      ? await readPathBytes(key, { offset: 0, length: sliceLen, maxBytes: sliceLen })
      : new Uint8Array(0);
  const decodedRaw = decodeTextPreservingEndings(bytes, encodingHint || undefined, {
    forceHint: Boolean(forceHint && encodingHint),
  });
  const doc = decodeText(bytes, encodingHint || undefined, {
    forceHint: Boolean(forceHint && encodingHint),
    source: { size: st.size, mtimeMs: st.mtimeMs ?? 0 },
  });
  const encodingLabel = encodingHint
    ? formatEncodingLabel(doc.encoding, doc.bom, "explicit")
    : doc.encoding === "utf-8" && !doc.bom
      ? detectEncodingFromBytes(bytes)
      : formatEncodingLabel(doc.encoding, doc.bom, doc.confidence);
  return {
    encoding: encodingLabel,
    lineEndings: detectLineEndings(decodedRaw.rawText),
    sampleBytes: bytes.byteLength > 8192 ? bytes.subarray(0, 8192) : bytes,
    size: st.size,
    lastModified: st.mtimeMs ?? 0,
    docState: {
      encoding: doc.encoding,
      bom: doc.bom,
      confidence: doc.confidence,
      lineEnding: doc.lineEnding,
      mixedLineEndings: doc.mixedLineEndings,
      lineEndingCounts: doc.lineEndingCounts,
      finalNewline: doc.finalNewline,
    },
  };
}

/** Skip the formatting-only check on very large documents (characters, both sides together). */
const FORMATTING_HINT_MAX_CHARS = 4_000_000;

export function TextCompareView({ session, onUpdateSession, onOpen }: ViewProps) {
  const tr = useT();
  const appFontSize = useAppStore((s) => s.fontSize);
  const theme = useAppStore((s) => s.theme);
  const textDisplayDefaults = useAppStore((s) => s.textDisplayDefaults);
  const setTextDisplayDefaults = useAppStore((s) => s.setTextDisplayDefaults);
  const formatColumnLines = useAppStore((s) => s.formatColumnLines);
  const setFormatColumnLine = useAppStore((s) => s.setFormatColumnLine);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const setTabDirty = useAppStore((s) => s.setTabDirty);
  const initialLeft = session.inputs.left?.path;
  const initialRight = session.inputs.right?.path;
  // Keys from a previous session that didn't survive a reload are reset to
  // "" so the pickers show a placeholder (instead of a stale filename) and
  // the banner below tells the user to just Browse again.
  const [leftPath, setLeftPath] = useState(() => aliveOrEmpty(initialLeft));
  const [rightPath, setRightPath] = useState(() => aliveOrEmpty(initialRight));
  const [unrestorable, setUnrestorable] = useState(() => deadDisplayNames([initialLeft, initialRight]));
  const sessionKey = useId();
  const job = useJobRunner();
  const jobTrack = job.track;
  const [result, setResult] = useState<CompareResult | null>(null);
  const resultRef = useRef<CompareResult | null>(null);
  resultRef.current = result;
  const recoveryRef = useRef<{
    retry?: () => void | Promise<void>;
    reload?: () => void | Promise<void>;
    repick?: () => void | Promise<void>;
    resetView?: () => void;
  }>({});
  const { error, statusMsg, setError, setStatusMsg } = useSessionFeedback({
    sessionId: session.id,
    category: "comparison",
    operation: "text.compare",
    onRetry: () => recoveryRef.current.retry?.(),
    onReload: () => recoveryRef.current.reload?.(),
    onRepick: () => recoveryRef.current.repick?.(),
    onResetView: () => recoveryRef.current.resetView?.(),
  });
  const [binaryBlocked, setBinaryBlocked] = useState(false);
  const [currentDiff, setCurrentDiff] = useState(-1);
  const [activeRow, setActiveRow] = useState(-1);
  // Tracked per side: saving one side must not hide the other's unsaved edits.
  const [dirty, setDirty] = useState({ left: false, right: false });
  const anyDirty = dirty.left || dirty.right;
  const confirmDiscard = useUnsavedGuard(anyDirty);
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

  const formatColLine = activeFormat ? formatColumnLines[activeFormat.id] : undefined;
  const sessionSettingOverrides = useMemo(
    () =>
      session.options && typeof session.options.settings === "object" && session.options.settings !== null
        ? (session.options.settings as Record<string, unknown>)
        : undefined,
    [session.options]
  );
  const [displaySettings, setDisplaySettings] = useState<TextDisplaySettings>(() => {
    const s = useSettingsStore.getState();
    const resolvedFontSize = s.get<number>("appearance.fontSize", "text", sessionSettingOverrides);
    const settingsDefaults: Partial<TextDisplaySettings> = {
      fontSize: resolvedFontSize !== 14 ? resolvedFontSize : appFontSize,
      showWhitespace: s.get<boolean>("fileViews.showWhitespace", "text", sessionSettingOverrides),
      showLineNumbers: s.get<boolean>("fileViews.showLineNumbers", "text", sessionSettingOverrides),
      dimInactivePane: s.get<boolean>("fileViews.dimInactivePane", "text", sessionSettingOverrides),
      crosshatchBeyondEof: s.get<boolean>("fileViews.eofCrosshatch", "text", sessionSettingOverrides),
      syntaxHighlighting: s.get<boolean>("fileViews.syntaxHighlighting", "text", sessionSettingOverrides),
      wordWrap: s.get<boolean>("fileViews.wordWrap", "text", sessionSettingOverrides),
      contextLines: s.get<number>("textEditing.contextLines", "text", sessionSettingOverrides),
      ...textDisplayDefaults,
    };
    return readPersistedDisplaySettings(session.options, settingsDefaults, formatColLine);
  });
  const wordWrap = displaySettings.wordWrap;
  const [expandedRanges, setExpandedRanges] = useState<Set<string>>(() => new Set());
  const [narrowContainer, setNarrowContainer] = useState(false);
  const textLayout = useViewLayout("text", session.id);
  const setLayoutSplitRatio = useLayoutStore((s) => s.setSplitRatio);
  const setLayoutPreset = useLayoutStore((s) => s.setPreset);
  const setLayoutRegionState = useLayoutStore((s) => s.setRegionState);
  const effectiveSplitRatio = getEffectiveSplitRatio(textLayout);
  const autoNarrowLayout = narrowContainer && !displaySettings.layoutPinned && !textLayout.presetPinned;
  const effectiveLayout: TextLayout =
    textLayout.preset === "over-under"
      ? "over-under"
      : textLayout.presetPinned
        ? "side-by-side"
        : autoNarrowLayout
          ? "over-under"
          : displaySettings.layout;
  const virtualWrapRef = useRef<HTMLDivElement>(null);
  const detailsContainerRef = useRef<HTMLDivElement>(null);
  const [liveDetailsSize, setLiveDetailsSize] = useState<number | null>(null);

  const [detailsOpen, setDetailsOpen] = useState(() => Boolean(session.options?.detailsOpen));
  const [detailsDock, setDetailsDock] = useState<DetailsDock>(() =>
    session.options?.detailsDock === "right" ? "right" : "bottom"
  );
  const [detailsTab, setDetailsTab] = useState<DetailsTabId>("text");
  const [visibleRange, setVisibleRange] = useState<{ start: number; end: number }>({
    start: 0,
    end: 40,
  });
  const [caretInfo, setCaretInfo] = useState<{
    side: "left" | "right";
    line: number | null;
    col: number | null;
    selectionLength: number;
  }>({ side: "left", line: 1, col: 1, selectionLength: 0 });
  const [fileMeta, setFileMeta] = useState<{
    left: {
      encoding: string;
      lineEndings: LineEndingInfo;
      sampleBytes: Uint8Array;
      size: number | null;
      lastModified: number | null;
    };
    right: {
      encoding: string;
      lineEndings: LineEndingInfo;
      sampleBytes: Uint8Array;
      size: number | null;
      lastModified: number | null;
    };
  }>(() => ({
    left: {
      encoding: "UTF-8",
      lineEndings: detectLineEndings(""),
      sampleBytes: new Uint8Array(0),
      size: null,
      lastModified: null,
    },
    right: {
      encoding: "UTF-8",
      lineEndings: detectLineEndings(""),
      sampleBytes: new Uint8Array(0),
      size: null,
      lastModified: null,
    },
  }));

  const [syntaxOptions, setSyntaxOptions] = useState<SyntaxDisplayOptions>(() =>
    readPersistedSyntaxOptions(session.options)
  );
  const ignoreUnimportantRef = useRef(!displaySettings.showUnimportant);
  ignoreUnimportantRef.current = !displaySettings.showUnimportant;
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
    const fromRules = toTextOptions(base);
    if (session.rules) return fromRules;
    const s = useSettingsStore.getState();
    return {
      ignore_whitespace:
        fromRules.ignore_whitespace ||
        s.get<boolean>("fileViews.ignoreWhitespace", "text", sessionSettingOverrides),
      ignore_case:
        fromRules.ignore_case ||
        s.get<boolean>("fileViews.ignoreCase", "text", sessionSettingOverrides),
      ignore_blank_lines:
        fromRules.ignore_blank_lines ||
        s.get<boolean>("fileViews.ignoreBlankLines", "text", sessionSettingOverrides),
    };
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
  const [leftEncodingOverride, setLeftEncodingOverride] = useState<string>(() =>
    typeof session.options?.leftEncoding === "string" ? session.options.leftEncoding : ""
  );
  const [rightEncodingOverride, setRightEncodingOverride] = useState<string>(() =>
    typeof session.options?.rightEncoding === "string" ? session.options.rightEncoding : ""
  );
  const [compareLineEndings, setCompareLineEndings] = useState<boolean>(() => {
    const base = activeFormat
      ? rulesFor(activeFormat, session.rules ? { rules: session.rules } : undefined)
      : mergeRules(DEFAULT_RULES, session.rules);
    return base.lineEndings === "compare";
  });
  const [savePolicy, setSavePolicy] = useState<SavePolicySettings>(DEFAULT_SAVE_POLICY);
  const [docMeta, setDocMeta] = useState<{ left: SideDocumentState; right: SideDocumentState }>(() => ({
    left: defaultSideDocState(),
    right: defaultSideDocState(),
  }));
  const docMetaRef = useRef(docMeta);
  docMetaRef.current = docMeta;
  const [saveEncodingWarning, setSaveEncodingWarning] = useState<SaveEncodingWarningState | null>(null);
  const [pendingTransform, setPendingTransform] = useState<{
    side: "left" | "right";
    title: string;
    nextDoc: string;
    nextEol?: LineEnding;
    nextFinalNewline?: boolean;
    preview: TextTransformPreview;
  } | null>(null);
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
  const sharedHScrollRef = useRef<HTMLDivElement>(null);
  const syncingHScroll = useRef(false);
  const restoredScrollRef = useRef(false);
  const scrollSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingScrollTopRef = useRef<number | null>(null);
  const lastScrollSaveAtRef = useRef(0);
  const onUpdateSessionRef = useRef(onUpdateSession);
  onUpdateSessionRef.current = onUpdateSession;
  const sessionBookmarksRef = useRef(session.options?.bookmarks);
  sessionBookmarksRef.current = session.options?.bookmarks;
  const pendingScrollAnchorRef = useRef<{ origLine: number; align: "start" | "center" } | null>(null);
  const pendingExpandScrollTopRef = useRef<number | null>(null);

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

  const fontSize = effectiveFontSize(displaySettings);
  const lineHeight = effectiveLineHeight(displaySettings);

  const resolveCurrentRules = useCallback(() => {
    const textRulePatch = {
      whitespace: options.ignore_whitespace ? ("ignore-all" as const) : ("exact" as const),
      case: options.ignore_case ? ("insensitive" as const) : ("sensitive" as const),
      blankLines: options.ignore_blank_lines ? ("ignore" as const) : ("compare" as const),
      lineEndings: compareLineEndings ? ("compare" as const) : ("ignore" as const),
      comments: importanceRules.comments === "ignore" ? ("ignore" as const) : ("compare" as const),
      importance: importanceRules,
    };
    return activeFormat
      ? mergeRules(
          rulesFor(activeFormat, session.rules ? { rules: session.rules } : undefined),
          textRulePatch
        )
      : mergeRules(DEFAULT_RULES, session.rules, textRulePatch);
  }, [activeFormat, session.rules, options, compareLineEndings, importanceRules]);

  const runLiveDiff = useCallback(
    (immediate = false) => {
      const rev = ++editRevisionRef.current;
      const resolvedRules = resolveCurrentRules();
      const lt =
        resolvedRules.lineEndings === "compare"
          ? convertLineEndings(leftDocRef.current, docMetaRef.current.left.lineEnding)
          : leftDocRef.current;
      const rt =
        resolvedRules.lineEndings === "compare"
          ? convertLineEndings(rightDocRef.current, docMetaRef.current.right.lineEnding)
          : rightDocRef.current;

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
      if (isSnapshotPath(leftPath) || isSnapshotPath(rightPath)) {
        setResult(null);
        setError(
          "Content not stored in snapshot. Snapshots capture file metadata and optional CRC-32 checksums, not file contents."
        );
        return;
      }
      try {
        const leftConvId = getBuiltinConverterId(leftPath);
        const rightConvId = getBuiltinConverterId(rightPath);

        const [leftBin, rightBin, leftMeta, rightMeta] = await Promise.all([
          leftConvId ? Promise.resolve(false) : fileIsBinary(leftPath),
          rightConvId ? Promise.resolve(false) : fileIsBinary(rightPath),
          leftConvId
            ? Promise.resolve(null)
            : inspectStoredFileMeta(leftPath, leftEncodingOverride, Boolean(leftEncodingOverride)),
          rightConvId
            ? Promise.resolve(null)
            : inspectStoredFileMeta(rightPath, rightEncodingOverride, Boolean(rightEncodingOverride)),
        ]);

        let extractedLeftText: string | undefined;
        let extractedRightText: string | undefined;
        let leftDocState = leftMeta?.docState ?? defaultSideDocState();
        let rightDocState = rightMeta?.docState ?? defaultSideDocState();

        if (leftConvId || rightConvId) {
          const [lExt, rExt, lSt, rSt] = await Promise.all([
            leftConvId
              ? startExtractTextJob({
                  path: leftPath,
                  displayName: session.inputs.left?.displayName ?? displayName(leftPath),
                  extractorId: leftConvId,
                  sessionKey: `extract-l:${sessionKey}`,
                  bypassCache: force,
                }).promise
              : Promise.resolve(null),
            rightConvId
              ? startExtractTextJob({
                  path: rightPath,
                  displayName: session.inputs.right?.displayName ?? displayName(rightPath),
                  extractorId: rightConvId,
                  sessionKey: `extract-r:${sessionKey}`,
                  bypassCache: force,
                }).promise
              : Promise.resolve(null),
            leftConvId ? snapshotFileStat(leftPath) : Promise.resolve(null),
            rightConvId ? snapshotFileStat(rightPath) : Promise.resolve(null),
          ]);
          if (lExt) {
            extractedLeftText = lExt.text;
            leftDocState = {
              ...defaultSideDocState(),
              finalNewline: lExt.text.endsWith("\n"),
              convertedFrom: lExt.extractorLabel,
              extractorId: lExt.extractorId,
              conversionWarnings: lExt.warnings,
            };
            setFileMeta((prev) => ({
              ...prev,
              left: {
                encoding: `UTF-8 (${lExt.extractorLabel})`,
                lineEndings: detectLineEndings(lExt.text),
                sampleBytes: new TextEncoder().encode(lExt.text.slice(0, 8192)),
                size: lSt?.size ?? lExt.text.length,
                lastModified: lSt?.lastModified ?? null,
              },
            }));
          }
          if (rExt) {
            extractedRightText = rExt.text;
            rightDocState = {
              ...defaultSideDocState(),
              finalNewline: rExt.text.endsWith("\n"),
              convertedFrom: rExt.extractorLabel,
              extractorId: rExt.extractorId,
              conversionWarnings: rExt.warnings,
            };
            setFileMeta((prev) => ({
              ...prev,
              right: {
                encoding: `UTF-8 (${rExt.extractorLabel})`,
                lineEndings: detectLineEndings(rExt.text),
                sampleBytes: new TextEncoder().encode(rExt.text.slice(0, 8192)),
                size: rSt?.size ?? rExt.text.length,
                lastModified: rSt?.lastModified ?? null,
              },
            }));
          }
        }

        if (leftMeta || rightMeta) {
          setFileMeta((prev) => ({
            left: leftMeta
              ? {
                  encoding: leftMeta.encoding,
                  lineEndings: leftMeta.lineEndings,
                  sampleBytes: leftMeta.sampleBytes,
                  size: leftMeta.size,
                  lastModified: leftMeta.lastModified,
                }
              : prev.left,
            right: rightMeta
              ? {
                  encoding: rightMeta.encoding,
                  lineEndings: rightMeta.lineEndings,
                  sampleBytes: rightMeta.sampleBytes,
                  size: rightMeta.size,
                  lastModified: rightMeta.lastModified,
                }
              : prev.right,
          }));
        }
        setDocMeta({ left: leftDocState, right: rightDocState });
        docMetaRef.current = { left: leftDocState, right: rightDocState };

        if (leftBin || rightBin) {
          setBinaryBlocked(true);
          setError("Binary file detected. Text Compare will not display binary bytes as text.");
          setResult(null);
          return;
        }
        const resolvedRules = resolveCurrentRules();
        const handle = startTextCompareJob({
          ...(extractedLeftText !== undefined ? { leftText: extractedLeftText } : { leftKey: leftPath }),
          ...(extractedRightText !== undefined ? { rightText: extractedRightText } : { rightKey: rightPath }),
          rules: resolvedRules,
          options: {
            ...(activeFormat ? { formatId: activeFormat.id } : {}),
            ...(effectiveGrammarId ? { grammarId: effectiveGrammarId } : {}),
            ...(leftEncodingOverride
              ? { leftEncoding: leftEncodingOverride, forceLeftEncoding: true }
              : {}),
            ...(rightEncodingOverride
              ? { rightEncoding: rightEncodingOverride, forceRightEncoding: true }
              : {}),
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
        const [leftStat, rightStat] = await Promise.all([
          snapshotFileStat(leftPath),
          snapshotFileStat(rightPath),
        ]);
        fileStatRef.current = {
          left: leftStat,
          right: rightStat,
        };
        leftUndoRef.current.clear();
        rightUndoRef.current.clear();
        setHistoryTick((t) => t + 1);
        setActiveCell(null);
        setExpandedRanges(new Set());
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
        // A superseded or cancelled run is not a failure; the newer run reports its own outcome.
        if (isCancelledError(e)) return;
        if (isWorkerCrashedError(e)) {
          setError("Comparison worker stopped unexpectedly. Click Refresh to retry.");
        } else if (isFsError(e) && e.code === "ENOTSUP") {
          setError("Content not stored in snapshot.");
          setResult(null);
        } else {
          setError(e instanceof Error ? e.message : String(e));
          setResult(null);
        }
      }
    },
    [
      leftPath,
      rightPath,
      leftEncodingOverride,
      rightEncodingOverride,
      session.inputs.left?.displayName,
      session.inputs.right?.displayName,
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

  // Auto over-under layout when container width narrows below breakpoint.
  useEffect(() => {
    const el = gridWrapRef.current;
    if (!el) return;
    const syncWidth = () => {
      const w = el.clientWidth;
      if (w > 0) {
        const isNarrow = w < NARROW_LAYOUT_BREAKPOINT;
        setNarrowContainer((prev) => (prev === isNarrow ? prev : isNarrow));
      }
    };
    syncWidth();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, [result !== null]);

  // Horizontal scroll via CSS custom properties (zero React re-renders).
  const isSharedOverUnderHScroll =
    effectiveLayout === "over-under" && !displaySettings.independentHScroll;

  const applyHorizontalScroll = useCallback(
    (side: "left" | "right" | "both", scrollLeft: number) => {
      const wrap = gridWrapRef.current;
      const syncBoth = side === "both" || linkHScroll || isSharedOverUnderHScroll;
      if (wrap) {
        if (syncBoth) {
          wrap.style.setProperty("--left-scroll-x", `${-scrollLeft}px`);
          wrap.style.setProperty("--right-scroll-x", `${-scrollLeft}px`);
        } else {
          wrap.style.setProperty(
            side === "left" ? "--left-scroll-x" : "--right-scroll-x",
            `${-scrollLeft}px`
          );
        }
      }
      if (syncBoth && side !== "both" && !syncingHScroll.current) {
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
    [linkHScroll, isSharedOverUnderHScroll]
  );

  const handleHorizontalBarScroll = useCallback(
    (side: "left" | "right" | "both", e: React.UIEvent<HTMLDivElement>) => {
      applyHorizontalScroll(side, e.currentTarget.scrollLeft);
    },
    [applyHorizontalScroll]
  );

  const handleGridWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      if (wordWrap) return;
      const dx = e.deltaX !== 0 ? e.deltaX : e.shiftKey ? e.deltaY : 0;
      if (dx === 0) return;
      if (isSharedOverUnderHScroll) {
        const bar = sharedHScrollRef.current;
        if (!bar) return;
        const next = Math.max(0, Math.min(bar.scrollWidth - bar.clientWidth, bar.scrollLeft + dx));
        if (next !== bar.scrollLeft) {
          bar.scrollLeft = next;
          applyHorizontalScroll("both", next);
        }
        return;
      }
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
    [wordWrap, isSharedOverUnderHScroll, applyHorizontalScroll]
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

  const displayRowsRef = useRef<ReturnType<typeof projectRows>>([]);
  const displaySettingsRef = useRef<TextDisplaySettings>(displaySettings);
  displaySettingsRef.current = displaySettings;
  const detailsOpenRef = useRef(detailsOpen);
  detailsOpenRef.current = detailsOpen;

  const updateDisplaySettings = useCallback(
    (patch: Partial<TextDisplaySettings>) => {
      const prev = displaySettingsRef.current;
      const next: TextDisplaySettings = { ...prev, ...patch };
      displaySettingsRef.current = next;
      if (patch.visibility !== undefined && patch.visibility !== prev.visibility) {
        const topIdx = virtualRef.current?.getVisibleRange().start ?? 0;
        const anchorOrig = originalLineOfDisplayRow(displayRowsRef.current[topIdx]);
        pendingScrollAnchorRef.current = { origLine: anchorOrig, align: "start" };
        setExpandedRanges(new Set());
      }
      setDisplaySettings(next);
      if (
        patch.syntaxHighlighting !== undefined ||
        patch.highlightTokensOnChanges !== undefined ||
        patch.showUnimportant !== undefined
      ) {
        setSyntaxOptions((s) => ({
          ...s,
          syntaxHighlighting: next.syntaxHighlighting,
          highlightChangedLines: next.highlightTokensOnChanges,
          ignoreUnimportant: !next.showUnimportant,
        }));
      }
      onUpdateSession({
        options: serializeDisplaySettings(next),
      });
    },
    [onUpdateSession]
  );

  const updateSyntaxOptions = useCallback(
    (next: SyntaxDisplayOptions) => {
      setSyntaxOptions(next);
      const synced: TextDisplaySettings = {
        ...displaySettingsRef.current,
        syntaxHighlighting: next.syntaxHighlighting,
        highlightTokensOnChanges: next.highlightChangedLines,
        showUnimportant: !next.ignoreUnimportant,
      };
      displaySettingsRef.current = synced;
      setDisplaySettings(synced);
      onUpdateSession({
        options: {
          ...serializeDisplaySettings(synced),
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
    updateDisplaySettings({ wordWrap: !displaySettings.wordWrap });
  }, [displaySettings.wordWrap, updateDisplaySettings]);

  const handleToggleDetails = useCallback(() => {
    const next = !detailsOpenRef.current;
    detailsOpenRef.current = next;
    setDetailsOpen(next);
    onUpdateSession({ options: { detailsOpen: next } });
  }, [onUpdateSession]);

  const leftStructureLanguage = structureLanguageFor(leftPath, effectiveGrammarId);
  const rightStructureLanguage = structureLanguageFor(rightPath, effectiveGrammarId);
  const structureAvailable = leftStructureLanguage !== null && rightStructureLanguage !== null;

  // When JSON/YAML text differs but the data is the same, say so and point at the Structure tab.
  // Deferred so typing re-renders once more at low priority; plain text skips this entirely.
  const deferredLeftDoc = useDeferredValue(structureAvailable ? leftDoc : "");
  const deferredRightDoc = useDeferredValue(structureAvailable ? rightDoc : "");
  const textDiffers = useMemo(
    () => Boolean(result && result.lines.some((l) => l.change_type !== "equal")),
    [result]
  );
  const formattingOnly = useMemo(() => {
    if (!structureAvailable || !textDiffers) return false;
    if (deferredLeftDoc.length + deferredRightDoc.length > FORMATTING_HINT_MAX_CHARS) return false;
    const outcome = compareStructuredText(deferredLeftDoc, deferredRightDoc, {
      allowComments: true,
      leftLanguage: leftStructureLanguage ?? undefined,
      rightLanguage: rightStructureLanguage ?? undefined,
    });
    return outcome.ok && outcome.result.equal;
  }, [
    structureAvailable,
    textDiffers,
    deferredLeftDoc,
    deferredRightDoc,
    leftStructureLanguage,
    rightStructureLanguage,
  ]);
  const [formattingHintDismissed, setFormattingHintDismissed] = useState(false);

  const handleShowStructure = useCallback(() => {
    setDetailsTab("structure");
    if (!detailsOpenRef.current) {
      detailsOpenRef.current = true;
      setDetailsOpen(true);
      onUpdateSession({ options: { detailsOpen: true } });
    }
  }, [onUpdateSession]);

  const handleChangeDetailsDock = useCallback(
    (dock: DetailsDock) => {
      setDetailsDock(dock);
      onUpdateSession({ options: { detailsDock: dock } });
    },
    [onUpdateSession]
  );

  const handleSaveDisplayDefaults = useCallback(() => {
    setTextDisplayDefaults({ ...displaySettings });
    setStatusMsg("Saved current display settings as app defaults.");
  }, [displaySettings, setTextDisplayDefaults]);

  const handleColumnLineChange = useCallback(
    (col: number | null) => {
      if (activeFormat) {
        setFormatColumnLine(activeFormat.id, col);
      }
    },
    [activeFormat, setFormatColumnLine]
  );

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

  const handleRepickMissing = useCallback(async () => {
    if (!leftPath) {
      const picked = await pickFile("Select Left File");
      if (picked) updateLeftPath(picked);
    }
    if (!rightPath) {
      const picked = await pickFile("Select Right File");
      if (picked) updateRightPath(picked);
    }
    setUnrestorable([]);
  }, [leftPath, rightPath, updateLeftPath, updateRightPath]);

  recoveryRef.current = {
    retry: () => runCompare(true),
    reload: () => handleRefresh(),
    repick: handleRepickMissing,
    resetView: () => {
      setCurrentDiff(-1);
      setActiveRow(-1);
    },
  };

  const displayRows = useMemo(
    () => (result ? projectRows(result.lines, displaySettings, expandedRanges, currentDiff) : []),
    [result, displaySettings, expandedRanges, currentDiff]
  );
  displayRowsRef.current = displayRows;

  const rowsBundle = useMemo(
    () =>
      result
        ? buildProjectedRowsWithMetrics(displayRows, lineHeight, effectiveLayout === "over-under")
        : null,
    [result, displayRows, lineHeight, effectiveLayout]
  );
  const rows = rowsBundle?.rows ?? [];

  // Preserve top visible line across visibility changes, context-mode navigation, and marker expansion.
  useLayoutEffect(() => {
    if (pendingScrollAnchorRef.current && displayRows.length > 0) {
      const { origLine, align } = pendingScrollAnchorRef.current;
      pendingScrollAnchorRef.current = null;
      const targetProj = findProjectedIndexForOriginalLine(displayRows, origLine);
      if (targetProj >= 0) {
        setActiveRow(targetProj);
        virtualRef.current?.scrollToIndex(targetProj, align);
      }
      return;
    }
    if (pendingExpandScrollTopRef.current !== null) {
      const savedTop = pendingExpandScrollTopRef.current;
      pendingExpandScrollTopRef.current = null;
      virtualRef.current?.scrollToOffset(savedTop);
    }
  }, [displayRows]);

  const handleExpandCollapsed = useCallback(
    (from: number, to: number, mode: "up" | "down" | "all", _markerRowIndex: number) => {
      pendingExpandScrollTopRef.current = virtualRef.current?.getScrollTop() ?? 0;
      setExpandedRanges((prev) => expandCollapsedRange(prev, from, to, mode));
    },
    []
  );

  const diffGroups = useMemo(
    () =>
      result
        ? buildDiffGroups(result.lines, { ignoreUnimportant: !displaySettings.showUnimportant })
        : [],
    [result, displaySettings.showUnimportant]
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
      const projIdx = findProjectedIndexForOriginalLine(displayRowsRef.current, rowIdx);
      const target = projIdx >= 0 ? projIdx : rowIdx;
      setActiveRow(target);
      virtualRef.current?.scrollToIndex(target, "center");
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
    const origIdx =
      activeRow >= 0 && activeRow < displayRowsRef.current.length
        ? originalLineOfDisplayRow(displayRowsRef.current[activeRow])
        : activeRow;
    const row = curRes && origIdx >= 0 && origIdx < curRes.lines.length ? curRes.lines[origIdx] : null;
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
    const projIdx = findProjectedIndexForOriginalLine(displayRowsRef.current, rowIndex);
    const scrollTarget = projIdx >= 0 ? projIdx : rowIndex;
    setActiveRow(scrollTarget);
    setLastEditedSide(side);
    setActiveCell({ side, lineNumber: line, rowIndex });
    setFocusRequestToken((t) => t + 1);
    virtualRef.current?.scrollToIndex(scrollTarget, "center");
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

  /** Focus an original row: select it as the current diff, scroll it into view, keep search anchored. */
  const jumpToRow = useCallback(
    (targetIdx: number) => {
      setCurrentDiff(targetIdx);
      if (displaySettings.visibility === "context") {
        // Projection will re-center around `targetIdx` on next render; anchor scroll to it.
        pendingScrollAnchorRef.current = { origLine: targetIdx, align: "center" };
      } else {
        const projIdx = findProjectedIndexForOriginalLine(displayRowsRef.current, targetIdx);
        const scrollTarget = projIdx >= 0 ? projIdx : targetIdx;
        setActiveRow(scrollTarget);
        virtualRef.current?.scrollToIndex(scrollTarget, "center");
      }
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
    [displaySettings.visibility, search]
  );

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
      jumpToRow(targetIdx);
    },
    [diffGroups, currentDiff, jumpToRow]
  );

  const moveBlocks = useMemo(
    () => (result && displaySettings.showMoved ? buildMoveBlocks(result.lines) : []),
    [result, displaySettings.showMoved]
  );
  const moveCount = useMemo(() => countMoves(moveBlocks), [moveBlocks]);
  const currentMoveBlock = useMemo(
    () => moveBlockAt(moveBlocks, currentDiff),
    [moveBlocks, currentDiff]
  );

  const goToMove = useCallback(
    (dir: "next" | "prev") => {
      const target = findAdjacentMoveBlock(moveBlocks, currentDiff, dir);
      if (target) jumpToRow(target.start);
    },
    [moveBlocks, currentDiff, jumpToRow]
  );

  const goToMoveCounterpart = useCallback(() => {
    const target = findMoveCounterpart(moveBlocks, currentDiff);
    if (target) jumpToRow(target.start);
  }, [moveBlocks, currentDiff, jumpToRow]);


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
      if (docMetaRef.current[targetSide].convertedFrom) {
        setError(
          `Converted ${docMetaRef.current[targetSide].convertedFrom} document is read-only. Use "Save as text" to export plain text.`
        );
        return;
      }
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
    (index: number, row: ProjectedRow) => {
      if (row.rowKind === "collapsed") {
        handleExpandCollapsed(row.from, row.to, "all", index);
        return;
      }
      if (row.kind === "equal" || row.kind === "spacer") return;
      if (row.left !== null) {
        handleCopyRow("left-to-right", row.origIndex);
      } else if (row.right !== null) {
        handleCopyRow("right-to-left", row.origIndex);
      }
    },
    [handleCopyRow, handleExpandCollapsed]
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
    async (dir: CopyDirection) => {
      const current = resultRef.current;
      if (!current) return;
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      const targetSide: "left" | "right" = dir === "left-to-right" ? "right" : "left";
      if (docMetaRef.current[targetSide].convertedFrom) {
        setError(
          `Converted ${docMetaRef.current[targetSide].convertedFrom} document is read-only. Use "Save as text" to export plain text.`
        );
        return;
      }
      if (dirty[targetSide]) {
        const ok = await requestConfirmation({
          title: "Replace unsaved edits?",
          message: "Target pane has unsaved edits. Replace the entire pane?",
          confirmLabel: "Replace",
          cancelLabel: "Cancel",
          destructive: true,
        });
        if (!ok) return;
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
    async (side: "left" | "right", overrideEncoding?: string): Promise<boolean> => {
      const pathKey = saveTargetRef.current[side] ?? (side === "left" ? leftPath : rightPath);
      if (!pathKey || !resultRef.current) return false;
      const sideMeta = docMetaRef.current[side];
      if (sideMeta.convertedFrom) {
        setError(
          `Converted ${sideMeta.convertedFrom} document is read-only. Use "Save as text" to export plain text.`
        );
        return false;
      }
      const content = side === "left" ? leftDocRef.current : rightDocRef.current;
      const targetEncoding = overrideEncoding ?? sideMeta.encoding;
      const name = displayName(pathKey);
      try {
        const res = await saveTextToFile(pathKey, name, content, {
          locked: Boolean(session.readOnly),
          encoding: targetEncoding,
          bom: sideMeta.bom,
          bomPolicy: savePolicy.bomPolicy,
          lineEnding: sideMeta.lineEnding,
          finalNewline:
            savePolicy.ensureFinalNewline === "preserve"
              ? sideMeta.finalNewline
              : savePolicy.ensureFinalNewline,
          trimTrailingWhitespace: savePolicy.trimTrailingWhitespace,
          normalizeLineEndings: savePolicy.normalizeLineEndings,
        });
        if (res.mode === "cancelled") return false;
        setStatusMsg(res.mode === "download" ? `Downloaded ${name}` : `Saved ${name}`);
        if (overrideEncoding) {
          setDocMeta((prev) => ({
            ...prev,
            [side]: { ...prev[side], encoding: overrideEncoding, confidence: "explicit" },
          }));
          setFileMeta((prev) => ({
            ...prev,
            [side]: {
              ...prev[side],
              encoding: formatEncodingLabel(overrideEncoding, sideMeta.bom, "explicit"),
            },
          }));
        }
        if (res.key) {
          savedDigestRef.current[side] = digestDoc(content);
          fileStatRef.current[side] = await snapshotFileStat(res.key);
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
        if (e instanceof UnrepresentableCharacterError) {
          setSaveEncodingWarning({
            side,
            fileName: name,
            encoding: e.encoding,
            reason: "unrepresentable",
            message: e.message,
            totalCount: e.totalCount,
            samples: e.samples,
          });
          return false;
        }
        if (e instanceof ReadOnlyEncodingError) {
          setSaveEncodingWarning({
            side,
            fileName: name,
            encoding: e.encoding,
            reason: "read-only",
            message: e.message,
          });
          return false;
        }
        setError(e instanceof Error ? e.message : String(e));
        return false;
      }
    },
    [leftPath, rightPath, session.readOnly, savePolicy]
  );

  const handleSaveAsText = useCallback(
    async (side: "left" | "right"): Promise<boolean> => {
      const pathKey = side === "left" ? leftPath : rightPath;
      if (!pathKey || !resultRef.current) return false;
      const baseName = displayName(pathKey).replace(/\.[^.]+$/, "");
      const suggested = `${baseName || side}.txt`;
      const content = side === "left" ? leftDocRef.current : rightDocRef.current;
      try {
        const res = await saveTextToFile(null, suggested, content, {
          locked: Boolean(session.readOnly),
          encoding: "utf-8",
          bom: false,
          lineEnding: "\n",
          finalNewline: content.endsWith("\n"),
          forceSaveAs: true,
        });
        if (res.mode === "cancelled") return false;
        setStatusMsg(
          res.mode === "download" ? `Downloaded ${suggested}` : `Saved extracted text as ${suggested}`
        );
        return true;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return false;
      }
    },
    [leftPath, rightPath, session.readOnly]
  );

  const handleChangeLeftEncoding = useCallback(
    (encoding: string) => {
      setLeftEncodingOverride(encoding);
      onUpdateSession({ options: { leftEncoding: encoding } });
    },
    [onUpdateSession]
  );

  const handleChangeRightEncoding = useCallback(
    (encoding: string) => {
      setRightEncodingOverride(encoding);
      onUpdateSession({ options: { rightEncoding: encoding } });
    },
    [onUpdateSession]
  );

  const handleToggleCompareLineEndings = useCallback(() => {
    setCompareLineEndings((prev) => {
      const next = !prev;
      onUpdateSession({
        rules: {
          ...(session.rules ?? {}),
          lineEndings: next ? "compare" : "ignore",
        },
      });
      return next;
    });
  }, [onUpdateSession, session.rules]);

  const handleRequestTransform = useCallback(
    (side: "left" | "right", action: TextTransformAction) => {
      const curDoc = side === "left" ? leftDocRef.current : rightDocRef.current;
      const sideMeta = docMetaRef.current[side];
      const hasGrammar = Boolean(activeGrammar && activeGrammar.id !== "none");
      let title = "Text Transform";
      let nextDoc = curDoc;
      let nextEol: LineEnding | undefined;
      let nextFinalNewline: boolean | undefined;
      let warning: string | undefined;

      if (action.kind === "eol") {
        const eolName = action.to === "\r\n" ? "CRLF" : action.to === "\r" ? "CR" : "LF";
        title = `Convert line endings to ${eolName}`;
        nextEol = action.to;
        const beforeRaw = convertLineEndings(curDoc, sideMeta.lineEnding);
        const afterRaw = convertLineEndings(curDoc, action.to);
        const preview = previewTextTransform(beforeRaw, afterRaw);
        const eolChanged = sideMeta.lineEnding !== action.to || sideMeta.mixedLineEndings;
        setPendingTransform({
          side,
          title,
          nextDoc: curDoc,
          nextEol,
          preview: {
            ...preview,
            changed: preview.changed || eolChanged,
          },
        });
        return;
      }
      if (action.kind === "trim-trailing") {
        title = "Trim trailing whitespace";
        nextDoc = trimTrailingWhitespace(curDoc);
      } else if (action.kind === "tabs-to-spaces") {
        title = `Convert tabs to spaces (${tabWidth} spaces)`;
        nextDoc = tabsToSpaces(curDoc, tabWidth, hasGrammar ? activeGrammar : undefined);
        if (!hasGrammar) {
          warning = "No syntax grammar active — conversion is textual and includes strings/comments.";
        }
      } else if (action.kind === "spaces-to-tabs") {
        title = `Convert spaces to tabs (tab width ${tabWidth})`;
        nextDoc = spacesToTabs(curDoc, tabWidth, hasGrammar ? activeGrammar : undefined);
        if (!hasGrammar) {
          warning = "No syntax grammar active — conversion is textual and includes strings/comments.";
        }
      } else if (action.kind === "ensure-final-newline") {
        title = action.present ? "Add final newline" : "Remove final newline";
        nextDoc = ensureFinalNewline(curDoc, action.present, "\n");
        nextFinalNewline = action.present;
      }

      const preview = previewTextTransform(curDoc, nextDoc, { warning });
      setPendingTransform({ side, title, nextDoc, nextEol, nextFinalNewline, preview });
    },
    [activeGrammar, tabWidth]
  );

  const handleApplyTransform = useCallback(() => {
    const req = pendingTransform;
    if (!req) return;
    setPendingTransform(null);
    try {
      assertSessionUnlocked(session.readOnly);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return;
    }
    const { side, nextDoc, nextEol, nextFinalNewline, title } = req;
    const prevDoc = side === "left" ? leftDocRef.current : rightDocRef.current;
    const change = diffStringToChange(prevDoc, nextDoc);

    if (change) {
      const stack = side === "left" ? leftUndoRef.current : rightUndoRef.current;
      stack.record({
        change,
        deleted: prevDoc.slice(change.from, change.to),
        selectionBefore: { anchor: 0, head: 0 },
        selectionAfter: { anchor: 0, head: 0 },
        coalescable: false,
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
      setDirty((d) => ({
        ...d,
        [side]: isDocDirty(nextDoc, savedDigestRef.current[side]),
      }));
    }

    if (nextEol !== undefined || nextFinalNewline !== undefined) {
      setDocMeta((prev) => {
        const cur = prev[side];
        const eol = nextEol ?? cur.lineEnding;
        const lineCount = nextDoc.split("\n").length - (nextDoc.endsWith("\n") ? 1 : 0);
        const counts: Record<LineEnding, number> =
          nextEol !== undefined
            ? { "\n": 0, "\r\n": 0, "\r": 0, [eol]: Math.max(0, lineCount) }
            : cur.lineEndingCounts;
        const updated: SideDocumentState = {
          ...cur,
          lineEnding: eol,
          mixedLineEndings: nextEol !== undefined ? false : cur.mixedLineEndings,
          lineEndingCounts: counts,
          finalNewline: nextFinalNewline ?? cur.finalNewline,
        };
        const nextAll = { ...prev, [side]: updated };
        docMetaRef.current = nextAll;
        return nextAll;
      });
      if (nextEol !== undefined) {
        const convertedRaw = convertLineEndings(nextDoc, nextEol);
        setFileMeta((prev) => ({
          ...prev,
          [side]: { ...prev[side], lineEndings: detectLineEndings(convertedRaw) },
        }));
        setDirty((d) => ({ ...d, [side]: true }));
      }
    }

    setStatusMsg(`Applied "${title}" to ${side} pane (Ctrl+Z to undo).`);
    runLiveDiff(true);
  }, [pendingTransform, session.readOnly, runLiveDiff]);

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

  useReportSource(session.id, () => {
    const res = resultRef.current;
    if (!res) return null;
    return {
      kind: "text",
      input: {
        result: res,
        leftPath: leftPath || undefined,
        rightPath: rightPath || undefined,
        leftName: leftPath ? displayName(leftPath) : undefined,
        rightName: rightPath ? displayName(rightPath) : undefined,
        rules: {
          whitespace: options.ignore_whitespace ? "ignore-all" : "exact",
          case: options.ignore_case ? "insensitive" : "sensitive",
          blankLines: options.ignore_blank_lines ? "ignore" : "compare",
          lineEndings: compareLineEndings ? "compare" : "ignore",
          importance: importanceRules,
        },
        formatLabel: activeFormat?.label,
        sessionName: session.title,
      },
    };
  });

  // Wire Text Compare shortcuts & actions through the shared CommandRegistry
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
      "file.compareClipboard": {
        run: () => handleCompareWithClipboard(),
      },
      "file.saveLeft": {
        enabled: () =>
          session.readOnly
            ? "commands.reason.readOnly"
            : !dirty.left
              ? "commands.reason.noChanges"
              : true,
        run: async () => {
          await handleSave("left");
        },
      },
      "file.saveRight": {
        enabled: () =>
          session.readOnly
            ? "commands.reason.readOnly"
            : !dirty.right
              ? "commands.reason.noChanges"
              : true,
        run: async () => {
          await handleSave("right");
        },
      },
      "edit.undo": {
        enabled: () =>
          session.readOnly
            ? "commands.reason.readOnly"
            : !canUndoActive
              ? "Nothing to undo"
              : true,
        run: () => handleUndo(activeUndoSide),
      },
      "edit.redo": {
        enabled: () =>
          session.readOnly
            ? "commands.reason.readOnly"
            : !canRedoActive
              ? "Nothing to redo"
              : true,
        run: () => handleRedo(activeUndoSide),
      },
      "compare.nextDiff": {
        run: () => goToDiff("next"),
      },
      "compare.prevDiff": {
        run: () => goToDiff("prev"),
      },
      "compare.nextMove": {
        enabled: () => (moveBlocks.length > 0 ? true : "No moved blocks"),
        run: () => goToMove("next"),
      },
      "compare.prevMove": {
        enabled: () => (moveBlocks.length > 0 ? true : "No moved blocks"),
        run: () => goToMove("prev"),
      },
      "compare.goToMoveCounterpart": {
        enabled: () => (currentMoveBlock ? true : "Not on a moved block"),
        run: goToMoveCounterpart,
      },
      "compare.copyBlockLeftToRight": {
        enabled: () => (session.readOnly ? "commands.reason.readOnly" : true),
        run: () => handleCopyBlock("left-to-right"),
      },
      "compare.copyBlockRightToLeft": {
        enabled: () => (session.readOnly ? "commands.reason.readOnly" : true),
        run: () => handleCopyBlock("right-to-left"),
      },
      "compare.copyAllLeftToRight": {
        enabled: () => (session.readOnly ? "commands.reason.readOnly" : true),
        run: () => handleCopyAll("left-to-right"),
      },
      "compare.copyAllRightToLeft": {
        enabled: () => (session.readOnly ? "commands.reason.readOnly" : true),
        run: () => handleCopyAll("right-to-left"),
      },
      "compare.toggleIgnoreWhitespace": {
        checked: () => options.ignore_whitespace,
        run: () =>
          updateTextOptions((o) => ({ ...o, ignore_whitespace: !o.ignore_whitespace })),
      },
      "compare.toggleIgnoreCase": {
        checked: () => options.ignore_case,
        run: () => updateTextOptions((o) => ({ ...o, ignore_case: !o.ignore_case })),
      },
      "view.toggleWordWrap": {
        checked: () => wordWrap,
        run: toggleWordWrap,
      },
      "view.toggleWhitespace": {
        checked: () => displaySettings.showWhitespace,
        run: () => updateDisplaySettings({ showWhitespace: !displaySettings.showWhitespace }),
      },
      "view.toggleLineNumbers": {
        checked: () => displaySettings.showLineNumbers,
        run: () => updateDisplaySettings({ showLineNumbers: !displaySettings.showLineNumbers }),
      },
    },
    { view: "text" }
  );

  const handleSelectRow = useCallback((rowIndex: number) => {
    setActiveRow(rowIndex);
  }, []);

  const handleStartEdit = useCallback(
    (side: "left" | "right", origRowIndex: number, lineNo: number) => {
      const projIdx = findProjectedIndexForOriginalLine(displayRowsRef.current, origRowIndex);
      setActiveRow(projIdx >= 0 ? projIdx : origRowIndex);
      setLastEditedSide(side);
      setActiveCell({ side, lineNumber: lineNo, rowIndex: origRowIndex });
      setCaretInfo({ side, line: lineNo, col: 1, selectionLength: 0 });
      setFocusRequestToken((t) => t + 1);
    },
    []
  );

  const handleActivateSide = useCallback((side: "left" | "right") => {
    const curResult = resultRef.current;
    if (!curResult || curResult.lines.length === 0) return;
    const preferredOrig =
      activeRow >= 0 && activeRow < displayRowsRef.current.length
        ? originalLineOfDisplayRow(displayRowsRef.current[activeRow])
        : 0;
    const preferredRow = Math.max(0, Math.min(curResult.lines.length - 1, preferredOrig));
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
      const origRowIndex = findRowForSideLine(curResult.lines, side, lineNumber);
      if (origRowIndex < 0) return;
      if (preferredCol !== undefined) pendingColRef.current = preferredCol;
      const projIdx = findProjectedIndexForOriginalLine(displayRowsRef.current, origRowIndex);
      setActiveRow(projIdx >= 0 ? projIdx : origRowIndex);
      setActiveCell({ side, lineNumber, rowIndex: origRowIndex });
      virtualRef.current?.scrollToIndex(projIdx >= 0 ? projIdx : origRowIndex, "nearest");
    },
    []
  );

  const handleEscapeEditor = useCallback(() => {
    setActiveCell(null);
    const gridEl = gridWrapRef.current?.querySelector<HTMLElement>('[data-testid="text-compare-grid"]');
    gridEl?.focus();
  }, []);

  const handleCaretChange = useCallback(
    (side: "left" | "right", lineNumber: number, column: number, selectionLength: number) => {
      setCaretInfo((prev) =>
        prev.side === side &&
        prev.line === lineNumber &&
        prev.col === column &&
        prev.selectionLength === selectionLength
          ? prev
          : { side, line: lineNumber, col: column, selectionLength }
      );
    },
    []
  );

  const handleOverviewJump = useCallback((fraction: number) => {
    const count = displayRowsRef.current.length;
    if (count === 0) return;
    const target = Math.max(0, Math.min(count - 1, Math.round(fraction * (count - 1))));
    setActiveRow(target);
    virtualRef.current?.scrollToIndex(target, "center");
  }, []);

  const handleVisibleRangeChange = useCallback((start: number, end: number) => {
    setVisibleRange((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  }, []);

  const lastLeftRowIndex = rowsBundle?.lastLeftRowIndex ?? -1;
  const lastRightRowIndex = rowsBundle?.lastRightRowIndex ?? -1;

  const renderDiffRow = useCallback(
    (row: ProjectedRow, index: number, meta: { isActive: boolean }) => {
      if (row.rowKind === "collapsed") {
        return (
          <CollapsedRow
            from={row.from}
            to={row.to}
            count={row.count}
            direction={row.direction}
            height={row.height}
            isActive={meta.isActive}
            index={index}
            onExpand={handleExpandCollapsed}
            onSelectRow={handleSelectRow}
          />
        );
      }
      const origIdx = row.origIndex;
      const leftEol =
        displaySettings.showWhitespace && row.leftLineNo !== null
          ? fileMeta.left.lineEndings.perLine[row.leftLineNo - 1]
          : undefined;
      const rightEol =
        displaySettings.showWhitespace && row.rightLineNo !== null
          ? fileMeta.right.lineEndings.perLine[row.rightLineNo - 1]
          : undefined;
      return (
        <DiffRow
          row={row}
          index={origIdx}
          fontSize={fontSize}
          lineHeight={lineHeight}
          wordWrap={wordWrap}
          layout={effectiveLayout}
          showLineNumbers={displaySettings.showLineNumbers}
          showWhitespace={displaySettings.showWhitespace}
          tabWidth={tabWidth}
          leftEol={leftEol}
          rightEol={rightEol}
          inCurrentGroup={
            currentGroup !== null && origIdx >= currentGroup.start && origIdx <= currentGroup.end
          }
          isActive={meta.isActive}
          syntaxHighlighting={displaySettings.syntaxHighlighting}
          highlightChangedLines={displaySettings.highlightTokensOnChanges}
          ignoreUnimportant={!displaySettings.showUnimportant}
          showMoved={displaySettings.showMoved}
          columnLine={displaySettings.columnLine}
          dimInactivePane={displaySettings.dimInactivePane}
          activeSide={activeUndoSide}
          crosshatchBeyondEof={displaySettings.crosshatchBeyondEof}
          isLeftBeyondEof={lastLeftRowIndex >= 0 && origIdx > lastLeftRowIndex}
          isRightBeyondEof={lastRightRowIndex >= 0 && origIdx > lastRightRowIndex}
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
          onSelectRow={() => handleSelectRow(index)}
          onStartEdit={handleStartEdit}
        />
      );
    },
    [
      fontSize,
      lineHeight,
      wordWrap,
      effectiveLayout,
      displaySettings.showLineNumbers,
      displaySettings.showWhitespace,
      displaySettings.syntaxHighlighting,
      displaySettings.highlightTokensOnChanges,
      displaySettings.showUnimportant,
      displaySettings.showMoved,
      displaySettings.columnLine,
      displaySettings.dimInactivePane,
      displaySettings.crosshatchBeyondEof,
      tabWidth,
      fileMeta.left.lineEndings.perLine,
      fileMeta.right.lineEndings.perLine,
      activeUndoSide,
      lastLeftRowIndex,
      lastRightRowIndex,
      currentGroup,
      leftSelection,
      rightSelection,
      leftSearchByLine,
      rightSearchByLine,
      leftBookmarkMap,
      rightBookmarkMap,
      handleExpandCollapsed,
      handleSelectLine,
      handleCopyRow,
      handleSelectRow,
      handleStartEdit,
    ]
  );

  const projectedActiveCell = useMemo<ActivePaneCell | null>(() => {
    if (!activeCell) return null;
    const projIdx = findProjectedIndexForOriginalLine(displayRows, activeCell.rowIndex);
    if (projIdx < 0) return null;
    const row = displayRows[projIdx];
    if (!row || row.kind !== "line" || row.index !== activeCell.rowIndex) return null;
    return { ...activeCell, rowIndex: projIdx };
  }, [activeCell, displayRows]);

  const renderInlineOverlay = useCallback(
    (helpers: VirtualOverlayHelpers) => (
      <InlinePaneOverlay
        helpers={helpers}
        activeCell={projectedActiveCell}
        leftDoc={leftDoc}
        rightDoc={rightDoc}
        readOnly={Boolean(
          session.readOnly ||
            (projectedActiveCell?.side === "left"
              ? docMeta.left.convertedFrom
              : projectedActiveCell?.side === "right"
                ? docMeta.right.convertedFrom
                : false)
        )}
        fontSize={fontSize}
        lineHeight={lineHeight}
        wordWrap={wordWrap}
        tabWidth={tabWidth}
        grammar={activeGrammar}
        layout={effectiveLayout}
        showLineNumbers={displaySettings.showLineNumbers}
        fontFamily={displaySettings.fontFamily}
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
        onCaretChange={handleCaretChange}
      />
    ),
    [
      projectedActiveCell,
      leftDoc,
      rightDoc,
      session.readOnly,
      docMeta.left.convertedFrom,
      docMeta.right.convertedFrom,
      fontSize,
      lineHeight,
      wordWrap,
      tabWidth,
      activeGrammar,
      effectiveLayout,
      displaySettings.showLineNumbers,
      displaySettings.fontFamily,
      focusRequestToken,
      handleActivateSide,
      handleMoveToLine,
      handleCommitEdit,
      handleUndo,
      handleRedo,
      handleSave,
      handleEscapeEditor,
      handleCaretChange,
    ]
  );

  // Detail panels data — computed only when the details panel is open.
  const activeOrigIndex = useMemo(() => {
    if (activeCell) return activeCell.rowIndex;
    if (activeRow >= 0 && activeRow < displayRows.length) {
      return originalLineOfDisplayRow(displayRows[activeRow]);
    }
    return currentDiff >= 0 ? currentDiff : 0;
  }, [activeCell, activeRow, displayRows, currentDiff]);

  const detailsBundle = useMemo(() => {
    if (!detailsOpen || !result) return null;
    const currentRow = result.lines[activeOrigIndex] ?? null;
    const effectiveSide = activeCell?.side ?? lastEditedSide;
    const effectiveLine =
      activeCell?.lineNumber ??
      (effectiveSide === "left"
        ? currentRow?.line_number_left ?? currentRow?.line_number_right ?? null
        : currentRow?.line_number_right ?? currentRow?.line_number_left ?? null);
    const effectiveCol = activeCell ? caretInfo.col : 1;

    const resolvedRules = resolveCurrentRules();
    const textDetails = computeTextDetails({
      activeSide: effectiveSide,
      line: effectiveLine,
      column: effectiveCol,
      selectionLength: activeCell ? caretInfo.selectionLength : 0,
      leftDoc,
      rightDoc,
      leftLineEndings: fileMeta.left.lineEndings,
      rightLineEndings: fileMeta.right.lineEndings,
      leftBytes: fileMeta.left.size ?? undefined,
      rightBytes: fileMeta.right.size ?? undefined,
      leftEncoding: fileMeta.left.encoding,
      rightEncoding: fileMeta.right.encoding,
      format: activeFormat,
      rules: resolvedRules,
    });

    const activeLineContent =
      (effectiveSide === "left" ? currentRow?.left_content : currentRow?.right_content) ??
      currentRow?.left_content ??
      currentRow?.right_content ??
      "";
    const lineBytes = new TextEncoder().encode(activeLineContent);
    const colByteOffset = Math.max(0, Math.min(lineBytes.byteLength - 1, (effectiveCol ?? 1) - 1));
    const hexDetails = computeHexDetails(
      lineBytes.byteLength > 0 ? lineBytes : fileMeta[effectiveSide].sampleBytes,
      lineBytes.byteLength > 0 ? colByteOffset : 0
    );

    const alignmentDetails = computeAlignmentDetails({
      row: currentRow,
      lines: result.lines,
      rowIndex: activeOrigIndex,
      meta: result.meta,
      diffOptions,
    });

    const encodingDiffers =
      leftDoc === rightDoc &&
      (docMeta.left.encoding !== docMeta.right.encoding || docMeta.left.bom !== docMeta.right.bom);
    const encodingDiffNote = encodingDiffers
      ? `Same text, different encoding/BOM (${formatEncodingLabel(docMeta.left.encoding, docMeta.left.bom)} vs ${formatEncodingLabel(docMeta.right.encoding, docMeta.right.bom)}).`
      : undefined;

    const leftFileInfo = computeFileInfo({
      path: leftPath,
      displayName: session.inputs.left?.displayName ?? displayName(leftPath),
      size: fileMeta.left.size,
      lastModified: fileMeta.left.lastModified,
      readOnly: Boolean(session.readOnly || docMeta.left.convertedFrom),
      encoding: fileMeta.left.encoding,
      format: activeFormat,
      convertedFrom: docMeta.left.convertedFrom,
      conversionWarnings: docMeta.left.conversionWarnings,
      encodingDifferenceNote: encodingDiffNote,
    });
    const rightFileInfo = computeFileInfo({
      path: rightPath,
      displayName: session.inputs.right?.displayName ?? displayName(rightPath),
      size: fileMeta.right.size,
      lastModified: fileMeta.right.lastModified,
      readOnly: Boolean(session.readOnly || docMeta.right.convertedFrom),
      encoding: fileMeta.right.encoding,
      format: activeFormat,
      convertedFrom: docMeta.right.convertedFrom,
      conversionWarnings: docMeta.right.conversionWarnings,
      encodingDifferenceNote: encodingDiffNote,
    });

    return { textDetails, hexDetails, alignmentDetails, leftFileInfo, rightFileInfo };
  }, [
    detailsOpen,
    result,
    activeOrigIndex,
    activeCell,
    lastEditedSide,
    caretInfo.col,
    caretInfo.selectionLength,
    resolveCurrentRules,
    leftDoc,
    rightDoc,
    fileMeta,
    docMeta,
    activeFormat,
    diffOptions,
    leftPath,
    rightPath,
    session.inputs.left?.displayName,
    session.inputs.right?.displayName,
    session.readOnly,
  ]);

  const stats = result?.stats;
  const charWidth = fontSize * 0.62;
  const leftContentWidth = Math.ceil((rowsBundle?.maxLeftChars ?? 0) * charWidth + 80);
  const rightContentWidth = Math.ceil((rowsBundle?.maxRightChars ?? 0) * charWidth + 80);
  const sharedContentWidth = Math.max(leftContentWidth, rightContentWidth);
  const isDarkTheme =
    theme === "dark" ||
    (theme === "system" &&
      typeof document !== "undefined" &&
      document.documentElement.classList.contains("dark"));

  const liveAnnouncement =
    diffGroups.length === 0
      ? result
        ? tr("text.status.liveNoDifferences")
        : ""
      : currentGroupIdx >= 0
        ? tr("text.status.liveDifference", {
            current: currentGroupIdx + 1,
            total: diffGroups.length,
            row: currentDiff + 1,
          })
        : tr("text.status.liveCount", { count: diffGroups.length });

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
            title={tr("text.toolbar.copyFileLeftToRight")}
            onClick={() => handleCopyAll("left-to-right")}
            disabled={!result}
            className="toolbar-btn rounded-md p-1.5 text-tc-text-muted hover:text-tc-text disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ArrowRightToLine size={16} />
          </button>
          <button
            title={tr("text.toolbar.copyFileRightToLeft")}
            onClick={() => handleCopyAll("right-to-left")}
            disabled={!result}
            className="toolbar-btn rounded-md p-1.5 text-tc-text-muted hover:text-tc-text disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ArrowLeftToLine size={16} />
          </button>
        </>
      }
      toolbar={
        <>
          <ToolButton title={tr("text.toolbar.previousDifferenceShortcut", { shortcut: "Alt+↑" })} onClick={() => goToDiff("prev")}>
            <ChevronUp size={16} />
          </ToolButton>
          <ToolButton title={tr("text.toolbar.nextDifferenceShortcut", { shortcut: "Alt+↓" })} onClick={() => goToDiff("next")}>
            <ChevronDown size={16} />
          </ToolButton>
          <span className="text-xs text-tc-text-muted px-1">
            {diffGroups.length > 0
              ? tr("text.toolbar.differenceCounter", {
                  current: currentGroupIdx >= 0 ? String(currentGroupIdx + 1) : "–",
                  total: diffGroups.length,
                })
              : tr("text.toolbar.noDifferences")}
          </span>
          {moveBlocks.length > 0 && (
            <>
              <ToolSeparator />
              <ToolButton
                title={tr("text.toolbar.previousMoveShortcut", { shortcut: "Alt+Shift+↑" })}
                onClick={() => goToMove("prev")}
                data-testid="move-prev"
              >
                <ArrowUpToLine size={16} />
              </ToolButton>
              <ToolButton
                title={tr("text.toolbar.nextMoveShortcut", { shortcut: "Alt+Shift+↓" })}
                onClick={() => goToMove("next")}
                data-testid="move-next"
              >
                <ArrowDownToLine size={16} />
              </ToolButton>
              <ToolButton
                title={tr("text.toolbar.moveCounterpartShortcut", { shortcut: "Alt+M" })}
                onClick={goToMoveCounterpart}
                disabled={!currentMoveBlock}
                data-testid="move-counterpart"
              >
                <ArrowLeftRight size={16} />
              </ToolButton>
              <span className="text-xs text-tc-text-muted px-1" data-testid="move-count">
                {tr("text.toolbar.moveCounter", { count: moveCount })}
              </span>
            </>
          )}
          <ToolSeparator />
          <ToolButton
            title={tr("text.toolbar.copyBlockLeftToRight")}
            onClick={() => handleCopyBlock("left-to-right")}
            disabled={currentDiff < 0}
          >
            <ArrowRight size={16} />
          </ToolButton>
          <ToolButton
            title={tr("text.toolbar.copyBlockRightToLeft")}
            onClick={() => handleCopyBlock("right-to-left")}
            disabled={currentDiff < 0}
          >
            <ArrowLeft size={16} />
          </ToolButton>
          <ToolSeparator />
          <ToolButton
            title={tr("text.toolbar.undoPane", { side: activeUndoSide, shortcut: "Ctrl+Z" })}
            onClick={() => handleUndo(activeUndoSide)}
            disabled={!canUndoActive || Boolean(session.readOnly)}
          >
            <Undo2 size={16} />
          </ToolButton>
          <ToolButton
            title={tr("text.toolbar.redoPane", { side: activeUndoSide, shortcut: "Ctrl+Shift+Z" })}
            onClick={() => handleRedo(activeUndoSide)}
            disabled={!canRedoActive || Boolean(session.readOnly)}
          >
            <Redo2 size={16} />
          </ToolButton>
          <ToolSeparator />
          <ToolButton title={tr("text.toolbar.wordWrap")} active={wordWrap} onClick={toggleWordWrap}>
            <WrapText size={16} />
          </ToolButton>
          {!wordWrap && (
            <ToolButton
              title={tr("text.toolbar.linkHorizontalScroll")}
              active={linkHScroll}
              onClick={() => setLinkHScroll((v) => !v)}
            >
              <Link2 size={16} />
            </ToolButton>
          )}
          <ToolButton
            title={tr("text.toolbar.ignoreWhitespace")}
            active={options.ignore_whitespace}
            onClick={guarded(() => updateTextOptions((o) => ({ ...o, ignore_whitespace: !o.ignore_whitespace })))}
          >
            <Space size={16} />
          </ToolButton>
          <ToolButton
            title={tr("text.toolbar.ignoreCase")}
            active={options.ignore_case}
            onClick={guarded(() => updateTextOptions((o) => ({ ...o, ignore_case: !o.ignore_case })))}
          >
            <CaseSensitive size={16} />
          </ToolButton>
          <ToolButton
            title={tr("text.toolbar.ignoreBlankLines")}
            active={options.ignore_blank_lines}
            onClick={guarded(() => updateTextOptions((o) => ({ ...o, ignore_blank_lines: !o.ignore_blank_lines })))}
          >
            <AlignJustify size={16} />
          </ToolButton>
          <ToolSeparator />
          <DisplayControls
            settings={displaySettings}
            effectiveLayout={effectiveLayout}
            autoNarrowLayout={autoNarrowLayout}
            onChange={updateDisplaySettings}
            onSaveAsDefault={handleSaveDisplayDefaults}
            onColumnLineChange={handleColumnLineChange}
            formatLabel={activeFormat?.label}
            detailsOpen={detailsOpen}
            onToggleDetails={handleToggleDetails}
            disabled={!leftPath || !rightPath}
          />
          {structureAvailable && (
            <ToolButton
              title={tr("text.toolbar.structureCompare")}
              active={detailsOpen && detailsTab === "structure"}
              onClick={handleShowStructure}
              data-testid="structure-compare-btn"
            >
              <Braces size={15} />
            </ToolButton>
          )}
          <ToolSeparator />
          <EncodingControls
            leftDocState={docMeta.left}
            rightDocState={docMeta.right}
            leftEncodingOverride={leftEncodingOverride}
            rightEncodingOverride={rightEncodingOverride}
            onChangeLeftEncoding={guarded(handleChangeLeftEncoding)}
            onChangeRightEncoding={guarded(handleChangeRightEncoding)}
            compareLineEndings={compareLineEndings}
            onToggleCompareLineEndings={guarded(handleToggleCompareLineEndings)}
            savePolicy={savePolicy}
            onChangeSavePolicy={(patch) => setSavePolicy((prev) => ({ ...prev, ...patch }))}
            onRequestTransform={handleRequestTransform}
            onSaveAsText={(side) => void handleSaveAsText(side)}
            readOnly={Boolean(session.readOnly)}
            disabled={!leftPath || !rightPath}
          />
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
            title={tr("text.toolbar.findReplace", { shortcut: "Ctrl+F" })}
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
            title={tr("text.toolbar.goToLine", { shortcut: "Ctrl+G" })}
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
            title={tr("text.toolbar.compareWithClipboard")}
            onClick={() => void handleCompareWithClipboard()}
          >
            <ClipboardPaste size={15} />
          </ToolButton>
          <ToolButton
            title={tr("text.toolbar.compareSelectionToClipboard")}
            onClick={() => void handleCompareSelectionToClipboard()}
            disabled={!result}
          >
            <Scissors size={15} />
          </ToolButton>
          <ToolSeparator />
          <ToolButton
            title={docMeta.left.convertedFrom ? tr("text.toolbar.convertedReadOnly") : tr("text.toolbar.saveLeft")}
            onClick={() => handleSave("left")}
            disabled={!dirty.left || Boolean(docMeta.left.convertedFrom)}
          >
            <Save size={16} /> L{dirty.left ? " •" : ""}
          </ToolButton>
          <ToolButton
            title={docMeta.right.convertedFrom ? tr("text.toolbar.convertedReadOnly") : tr("text.toolbar.saveRight")}
            onClick={() => handleSave("right")}
            disabled={!dirty.right || Boolean(docMeta.right.convertedFrom)}
          >
            <Save size={16} /> R{dirty.right ? " •" : ""}
          </ToolButton>
        </>
      }
      footer={
        <div className="flex items-center gap-4">
          {stats && (
            <>
              <span>{tr("text.status.equal", { count: stats.equal_lines })}</span>
              <span className="text-tc-diff">{tr("text.status.modified", { count: stats.modified_lines })}</span>
              <span className="text-tc-equal">{tr("text.status.added", { count: stats.inserted_lines })}</span>
              <span className="text-tc-left">{tr("text.status.deleted", { count: stats.deleted_lines })}</span>
              {stats.unimportant_lines !== undefined && stats.unimportant_lines > 0 && (
                <span data-testid="unimportant-lines-count" className="text-tc-blue">
                  {tr("text.status.minor", { count: stats.unimportant_lines })}
                </span>
              )}
              <span>
                {tr("text.status.lines", { left: stats.total_left, right: stats.total_right })}
              </span>
              {result?.meta && (
                <span data-testid="diff-algorithm-used" className="text-tc-text-muted">
                  {tr("text.status.strategy", { algorithm: result.meta.algorithmUsed })}
                </span>
              )}
              {result?.degraded && (
                <span className="text-amber-600 dark:text-amber-400">{tr("text.status.approximate")}</span>
              )}
              {diffStale && (
                <span data-testid="diff-stale-indicator" className="text-amber-600 dark:text-amber-400">
                  {tr("text.status.stale")}
                </span>
              )}
              {layoutApproximate && (
                <span
                  data-testid="layout-approximate-hint"
                  className="text-amber-600 dark:text-amber-400"
                >
                  {tr("text.status.layoutApproximate")}
                </span>
              )}
            </>
          )}
          {statusMsg && <span className="text-tc-equal">{statusMsg}</span>}
          {error && <span className="text-tc-diff">{tr("text.status.error", { message: error })}</span>}
        </div>
      }
    >
      <div className="flex h-full flex-col">
        <span className="sr-only" aria-live="polite" data-testid="diff-live-region">
          {liveAnnouncement}
        </span>
        <RestoreBanner
          names={unrestorable}
          sessionId={session.id}
          onRepick={() => void handleRepickMissing()}
        />
        {formattingOnly && !formattingHintDismissed && !(detailsOpen && detailsTab === "structure") && (
          <div
            role="status"
            data-testid="formatting-only-hint"
            className="flex flex-wrap items-center gap-2 border-b border-tc-blue/30 bg-tc-blue/5 px-4 py-1.5 text-xs text-tc-text"
          >
            <Braces size={14} className="shrink-0 text-tc-blue" aria-hidden="true" />
            <span className="flex-1">{tr("text.formattingHint.message")}</span>
            <button
              type="button"
              data-testid="formatting-only-show-structure"
              onClick={handleShowStructure}
              className="toolbar-btn rounded border border-tc-border px-2 py-0.5 text-tc-text"
            >
              {tr("text.formattingHint.showStructure")}
            </button>
            <button
              type="button"
              aria-label={tr("text.formattingHint.dismiss")}
              title={tr("text.formattingHint.dismiss")}
              data-testid="formatting-only-dismiss"
              onClick={() => setFormattingHintDismissed(true)}
              className="toolbar-btn rounded p-0.5 text-tc-text-muted hover:text-tc-text"
            >
              <X size={13} />
            </button>
          </div>
        )}
        {search.open && result && (
          <FindReplaceBar
            query={search.query}
            replacement={search.replacement}
            result={search.result}
            error={search.error}
            searching={search.searching}
            activeIndex={search.activeIndex}
            showReplace={search.showReplace}
            readOnly={Boolean(session.readOnly || docMeta.left.convertedFrom || docMeta.right.convertedFrom)}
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
        {saveEncodingWarning && (
          <SaveEncodingWarningModal
            warning={saveEncodingWarning}
            onCancel={() => setSaveEncodingWarning(null)}
            onSaveAsUtf8={() => {
              const side = saveEncodingWarning.side;
              setSaveEncodingWarning(null);
              void handleSave(side, "utf-8");
            }}
          />
        )}
        {pendingTransform && (
          <TransformPreviewModal
            title={pendingTransform.title}
            side={pendingTransform.side}
            preview={pendingTransform.preview}
            onCancel={() => setPendingTransform(null)}
            onApply={handleApplyTransform}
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
                className="rounded border border-tc-border px-2 py-0.5 hover:bg-tc-panel"
              >
                Keep editor contents
              </button>
            </div>
          </div>
        )}
        <div className="flex-1 overflow-hidden">
          {error && !result ? (
            <div className="flex flex-col items-center justify-center gap-3 h-full text-tc-diff p-4 text-center">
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
            job.running ? (
              <EmptyState kind="loading" title={tr("empty.loading.comparing")} />
            ) : (
              <NoInputState mode="files" />
            )
          ) : (
            <div
              ref={detailsContainerRef}
              className={
                detailsOpen && detailsDock === "right"
                  ? "flex h-full flex-row overflow-hidden bg-tc-bg"
                  : "flex h-full flex-col overflow-hidden bg-tc-bg"
              }
            >
              <div
                ref={gridWrapRef}
                onWheel={handleGridWheel}
                data-effective-layout={effectiveLayout}
                data-layout-preset={textLayout.preset}
                className="flex flex-1 min-w-0 min-h-0 flex-col overflow-hidden bg-tc-bg"
                style={
                  {
                    fontFamily: displaySettings.fontFamily,
                    "--pane-split-ratio": String(effectiveSplitRatio),
                    "--left-pane-grow": String(Math.round(effectiveSplitRatio * 1000) / 10),
                    "--right-pane-grow": String(Math.round((1 - effectiveSplitRatio) * 1000) / 10),
                  } as React.CSSProperties
                }
              >
                <div className="flex flex-1 min-h-0 overflow-hidden">
                  <div ref={virtualWrapRef} className="relative flex flex-1 min-w-0 min-h-0 overflow-hidden">
                    <VirtualRows
                      ref={virtualRef}
                      rows={rows}
                      rowHeight={effectiveLayout === "over-under" ? lineHeight * 2 : lineHeight}
                      overscan={8}
                      variableHeight={wordWrap}
                      measureResetKey={`${fontSize}:${displaySettings.extraLineSpacing}:${effectiveLayout}:${displaySettings.visibility}`}
                      renderRow={renderDiffRow}
                      renderOverlay={renderInlineOverlay}
                      onRangeChange={handleVisibleRangeChange}
                      onScrollTopChange={handleScrollTopChange}
                      onApproximateChange={setLayoutApproximate}
                      colCount={2}
                      ariaLabel="Text comparison"
                      activeIndex={activeRow}
                      onActiveIndexChange={setActiveRow}
                      onActivateRow={handleActivateRow}
                      className="flex-1 overflow-auto bg-tc-bg"
                      testId="text-compare-grid"
                    />
                    {effectiveLayout !== "over-under" && (
                      <Splitter
                        orientation="vertical"
                        value={effectiveSplitRatio}
                        unit="ratio"
                        min={SPLIT_RATIO_MIN}
                        max={SPLIT_RATIO_MAX}
                        defaultValue={SPLIT_RATIO_DEFAULT}
                        containerRef={virtualWrapRef}
                        fixedChromePx={48}
                        label="Resize left and right text comparison panes"
                        testId="text-pane-splitter"
                        className="!absolute inset-y-0 z-20"
                        style={{
                          left: "calc((100% - 48px) * var(--pane-split-ratio, 0.5) + 44px)",
                        }}
                        onChange={(nextRatio) => {
                          const el = gridWrapRef.current;
                          if (!el) return;
                          el.style.setProperty("--pane-split-ratio", String(nextRatio));
                          el.style.setProperty("--left-pane-grow", String(nextRatio * 100));
                          el.style.setProperty("--right-pane-grow", String((1 - nextRatio) * 100));
                        }}
                        onCommit={(finalRatio) => {
                          if (textLayout.preset === "focus-left" || textLayout.preset === "focus-right") {
                            setLayoutPreset("text", "side-by-side", session.id);
                          }
                          setLayoutSplitRatio("text", finalRatio, session.id);
                        }}
                        onReset={() => {
                          setLayoutPreset("text", "side-by-side", session.id);
                          setLayoutSplitRatio("text", SPLIT_RATIO_DEFAULT, session.id);
                        }}
                      />
                    )}
                    {(textLayout.preset === "focus-left" || textLayout.preset === "focus-right") &&
                      effectiveLayout !== "over-under" && (
                        <button
                          type="button"
                          data-testid="text-focus-switch-btn"
                          onClick={() =>
                            setLayoutPreset(
                              "text",
                              textLayout.preset === "focus-left" ? "focus-right" : "focus-left",
                              session.id
                            )
                          }
                          title="Switch focused pane"
                          className={`absolute top-2 z-20 rounded border border-tc-border bg-tc-panel/95 px-2 py-0.5 text-[11px] font-medium text-tc-text shadow-sm hover:border-tc-blue ${
                            textLayout.preset === "focus-left" ? "right-2" : "left-2"
                          }`}
                        >
                          {textLayout.preset === "focus-left" ? "Focus Right" : "Focus Left"}
                        </button>
                      )}
                  </div>
                  <OverviewMap
                    lines={result.lines}
                    totalRows={rows.length}
                    visibleStart={visibleRange.start}
                    visibleEnd={visibleRange.end}
                    minLines={displaySettings.minimapThreshold}
                    showUnimportant={displaySettings.showUnimportant}
                    showMoved={displaySettings.showMoved}
                    themeKey={isDarkTheme ? "dark" : "light"}
                    onJumpToFraction={handleOverviewJump}
                  />
                </div>
                {!wordWrap && rows.length > 0 && (
                  isSharedOverUnderHScroll ? (
                    <div className="flex shrink-0 border-t border-tc-border/40 bg-tc-panel/30">
                      <div
                        ref={sharedHScrollRef}
                        data-testid="shared-hscroll"
                        onScroll={(e) => handleHorizontalBarScroll("both", e)}
                        className="flex-1 min-w-0 overflow-x-auto overflow-y-hidden h-3"
                      >
                        <div style={{ width: sharedContentWidth, height: 1 }} />
                      </div>
                    </div>
                  ) : (
                    <div className="flex shrink-0 border-t border-tc-border/40 bg-tc-panel/30">
                      <div
                        ref={leftHScrollRef}
                        data-testid="left-hscroll"
                        onScroll={(e) => handleHorizontalBarScroll("left", e)}
                        className="diff-pane-left min-w-0 overflow-x-auto overflow-y-hidden h-3"
                      >
                        <div style={{ width: leftContentWidth, height: 1 }} />
                      </div>
                      <div className="w-12 shrink-0 border-x border-tc-border/40" />
                      <div
                        ref={rightHScrollRef}
                        data-testid="right-hscroll"
                        onScroll={(e) => handleHorizontalBarScroll("right", e)}
                        className="diff-pane-right min-w-0 overflow-x-auto overflow-y-hidden h-3"
                      >
                        <div style={{ width: rightContentWidth, height: 1 }} />
                      </div>
                    </div>
                  )
                )}
              </div>

              {detailsOpen && detailsBundle && (
                <>
                  <Splitter
                    orientation={detailsDock === "right" ? "vertical" : "horizontal"}
                    value={
                      liveDetailsSize ??
                      (detailsDock === "right"
                        ? textLayout.regions.rightPanel.size
                        : textLayout.regions.bottomPanel.size)
                    }
                    unit="px"
                    min={detailsDock === "right" ? SIDE_PANEL_MIN : BOTTOM_PANEL_MIN}
                    max={detailsDock === "right" ? SIDE_PANEL_MAX : 500}
                    defaultValue={detailsDock === "right" ? SIDE_PANEL_DEFAULT : BOTTOM_PANEL_DEFAULT}
                    inverted
                    label="Resize details panel"
                    testId="details-panel-splitter"
                    onChange={(next) => setLiveDetailsSize(next)}
                    onCommit={(finalSize) => {
                      setLiveDetailsSize(null);
                      setLayoutRegionState(
                        "text",
                        detailsDock === "right" ? "rightPanel" : "bottomPanel",
                        { size: finalSize },
                        session.id
                      );
                    }}
                  />
                  <DetailsPanel
                    open={detailsOpen}
                    dock={detailsDock}
                    onChangeDock={handleChangeDetailsDock}
                    onClose={handleToggleDetails}
                    activeTab={detailsTab}
                    onChangeTab={setDetailsTab}
                    textDetails={detailsBundle.textDetails}
                    hexDetails={detailsBundle.hexDetails}
                    alignmentDetails={detailsBundle.alignmentDetails}
                    leftFileInfo={detailsBundle.leftFileInfo}
                    rightFileInfo={detailsBundle.rightFileInfo}
                    grammarId={effectiveGrammarId}
                    leftDoc={leftDoc}
                    rightDoc={rightDoc}
                    dark={isDarkTheme}
                    onJumpToLine={(side, line) => jumpToPaneLocation(side, line, 1)}
                    size={
                      liveDetailsSize ??
                      (detailsDock === "right"
                        ? textLayout.regions.rightPanel.size
                        : textLayout.regions.bottomPanel.size)
                    }
                  />
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </ComparisonShell>
  );
}

export default TextCompareView;
