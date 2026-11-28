import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronDown,
  ChevronUp,
  Copy,
  Edit3,
  Lock,
  Redo2,
  Save,
  Search,
  TriangleAlert,
  Undo2,
  X,
} from "lucide-react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { useCommandHandlers } from "@/components/commands";
import { RestoreBanner } from "@/components/RestoreBanner";
import { useReportSource } from "@/components/report";
import { useSessionFeedback } from "@/components/feedback";
import { HexInspectorPanel, type HexFileMeta } from "@/components/hex/HexInspectorPanel";
import { HexPatchReviewModal } from "@/components/hex/HexPatchReviewModal";
import { HexVirtualPane, type HexVirtualPaneHandle } from "@/components/hex/HexVirtualPane";
import {
  COMPLETE_ALIGN_MAX_BYTES,
  DEFAULT_HEX_DIFF_OPTIONS,
  FileHexSource,
  InvalidHexPatternError,
  LARGE_FILE_WARN_BYTES,
  PatchedHexSource,
  computeEntropy,
  detectStructSchema,
  findAdjacentDiffRange,
  formatOffset,
  formatSelectionCopy,
  parseOffsetInput,
  searchHexSource,
  type HexAlignment,
  type HexBytesPerRow,
  type HexCopyFormat,
  type HexDiffResult,
  type HexEndian,
  type HexSearchMatch,
  type HexSearchMode,
  type HexSource,
  type HexStructSchema,
} from "@/lib/hex";
import {
  applyInsertOrDeleteByte,
  applyOverwritePatch,
  canWriteHexFile,
  createHexEditState,
  getPendingPatches,
  redoHexPatch,
  saveHexPatches,
  undoHexPatch,
  type HexEditState,
} from "@/lib/hex/patches";
import {
  aliveOrEmpty,
  deadDisplayNames,
  displayName,
  isStoredKey,
} from "@/lib/fileStore";
import { resolvePathToBlob } from "@/lib/fs";
import { getFormat } from "@/lib/formats";
import { isWorkerCrashedError, startHexDiffJob, useJobRunner } from "@/lib/jobs";
import { LOCKED_TOOLTIP, registerTabSaveHandler } from "@/lib/sessions";
import { useUnsavedGuard } from "@/lib/useUnsavedGuard";
import { makeSessionInput, type ViewProps } from "@/lib/views";
import { useAppStore } from "@/stores/appStore";

const BYTES_PER_ROW_CHOICES: readonly HexBytesPerRow[] = [8, 16, 24, 32];
const COPY_FORMATS: ReadonlyArray<{ id: HexCopyFormat; label: string }> = [
  { id: "hex-spaced", label: "Hex (DE AD)" },
  { id: "hex-compact", label: "Hex compact (DEAD)" },
  { id: "ascii", label: "ASCII text" },
  { id: "c-array", label: "C byte array" },
  { id: "base64", label: "Base64" },
  { id: "offset-bytes", label: "Offset: bytes" },
];

const EMPTY_RESULT: HexDiffResult = {
  leftSize: 0,
  rightSize: 0,
  differences: [],
  shifts: [],
  identicalBytes: 0,
  differentBytes: 0,
  degraded: false,
};

const EMPTY_BYTES = new Uint8Array(0);

function readOption<T>(
  options: Record<string, unknown> | undefined,
  key: string,
  fallback: T
): T {
  const val = options?.[key];
  return val !== undefined ? (val as T) : fallback;
}

export function HexCompareView({ session, onUpdateSession }: ViewProps) {
  const sessionKey = useId();
  const job = useJobRunner();
  const gridRef = useRef<HexVirtualPaneHandle>(null);
  const gotoInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const setTabDirty = useAppStore((s) => s.setTabDirty);

  const [leftPath, setLeftPath] = useState(() => aliveOrEmpty(session.inputs.left?.path));
  const [rightPath, setRightPath] = useState(() => aliveOrEmpty(session.inputs.right?.path));
  const [unrestorable] = useState(() =>
    deadDisplayNames([session.inputs.left?.path, session.inputs.right?.path])
  );

  // View options (persisted in session.options)
  const [bytesPerRow, setBytesPerRow] = useState<HexBytesPerRow>(() => {
    const v = readOption<number>(session.options, "bytesPerRow", DEFAULT_HEX_DIFF_OPTIONS.bytesPerRow);
    return BYTES_PER_ROW_CHOICES.includes(v as HexBytesPerRow) ? (v as HexBytesPerRow) : 16;
  });
  const [alignment, setAlignment] = useState<HexAlignment>(() =>
    readOption<HexAlignment>(session.options, "alignment", DEFAULT_HEX_DIFF_OPTIONS.alignment)
  );
  const [endian, setEndian] = useState<HexEndian>(() =>
    readOption<HexEndian>(session.options, "endian", DEFAULT_HEX_DIFF_OPTIONS.endian)
  );
  const [offsetWidth, setOffsetWidth] = useState<8 | 16>(() =>
    readOption<8 | 16>(session.options, "offsetWidth", 8)
  );
  const [offsetMode, setOffsetMode] = useState<"hex" | "dec">(() =>
    readOption<"hex" | "dec">(session.options, "offsetMode", "hex")
  );
  const [latin1, setLatin1] = useState<boolean>(() =>
    readOption<boolean>(session.options, "latin1", false)
  );
  const [ignoreZeroPadding, setIgnoreZeroPadding] = useState(false);

  // Diff & status state
  const [diffResult, setDiffResult] = useState<HexDiffResult>(EMPTY_RESULT);
  const hasResultRef = useRef(false);
  const [fileVersion, setFileVersion] = useState(0);
  const { error, statusMsg, setError, setStatusMsg } = useSessionFeedback({
    sessionId: session.id,
    category: "comparison",
    operation: "hex.compare",
    onRetry: () => setFileVersion((v) => v + 1),
    onReload: () => setFileVersion((v) => v + 1),
    onResetView: () => {
      setCursorOffset(0);
      setSelectionStart(null);
      setSelectionEnd(null);
    },
  });

  // Cursor & selection
  const [activeSide, setActiveSide] = useState<"left" | "right">(() =>
    session.inputs.left?.path ? "left" : "right"
  );
  const [cursorOffset, setCursorOffset] = useState(0);
  const [selectionStart, setSelectionStart] = useState<number | null>(null);
  const [selectionEnd, setSelectionEnd] = useState<number | null>(null);
  const [cursorBytesLeft, setCursorBytesLeft] = useState<Uint8Array>(EMPTY_BYTES);
  const [cursorBytesRight, setCursorBytesRight] = useState<Uint8Array>(EMPTY_BYTES);

  // Go-to offset
  const [gotoText, setGotoText] = useState("");
  const [gotoError, setGotoError] = useState<string | null>(null);

  // Search state
  const [showSearch, setShowSearch] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchMode, setSearchMode] = useState<HexSearchMode>("hex");
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [searchDiffsOnly, setSearchDiffsOnly] = useState(false);
  const [searchMatches, setSearchMatches] = useState<HexSearchMatch[]>([]);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [searchIdx, setSearchIdx] = useState(-1);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const searchCancelRef = useRef(false);

  // Copy menu state
  const [copyMenuPos, setCopyMenuPos] = useState<{ left: number; top: number } | null>(null);
  const copyBtnWrapRef = useRef<HTMLDivElement>(null);

  // Editing state (opt-in overwrite + gated insert/delete)
  const isLocked = Boolean(session.readOnly);
  const [editEnabled, setEditEnabled] = useState(false);
  const [insertDeleteEnabled, setInsertDeleteEnabled] = useState(false);
  const [pendingNibble, setPendingNibble] = useState<string | null>(null);
  const [leftEdits, setLeftEdits] = useState<HexEditState>(() => createHexEditState());
  const [rightEdits, setRightEdits] = useState<HexEditState>(() => createHexEditState());
  const [reviewSide, setReviewSide] = useState<"left" | "right" | null>(null);
  const [saving, setSaving] = useState(false);

  // Header bytes & metadata (sampled once from first 64 KiB; O(1) memory even for 1 GiB files)
  const [leftEntropy, setLeftEntropy] = useState<number | null>(null);
  const [rightEntropy, setRightEntropy] = useState<number | null>(null);
  const [headerLeft, setHeaderLeft] = useState<Uint8Array | null>(null);
  const [headerRight, setHeaderRight] = useState<Uint8Array | null>(null);
  const [detectedSchema, setDetectedSchema] = useState<HexStructSchema | null>(null);

  const [leftFile, setLeftFile] = useState<File | null>(null);
  const [rightFile, setRightFile] = useState<File | null>(null);
  // Resolve picked paths through the filesystem provider layer (browser://, input://, mem://, ...).
  useEffect(() => {
    void fileVersion;
    let cancelled = false;
    const load = async (path: string | undefined, set: (f: File | null) => void) => {
      if (!path) return set(null);
      try {
        const r = await resolvePathToBlob(path);
        if (cancelled) return;
        set(
          r.blob instanceof File
            ? r.blob
            : new File([r.blob], r.name, { lastModified: r.mtimeMs })
        );
      } catch {
        if (!cancelled) set(null);
      }
    };
    void load(leftPath, setLeftFile);
    void load(rightPath, setRightFile);
    return () => {
      cancelled = true;
    };
  }, [leftPath, rightPath, fileVersion]);

  const baseLeftSource = useMemo(
    () => (leftFile ? new FileHexSource(leftFile) : null),
    [leftFile]
  );
  const baseRightSource = useMemo(
    () => (rightFile ? new FileHexSource(rightFile) : null),
    [rightFile]
  );

  const leftSource: HexSource | null = useMemo(() => {
    if (!baseLeftSource) return null;
    return leftEdits.patches.size > 0
      ? new PatchedHexSource(baseLeftSource, leftEdits.patches)
      : baseLeftSource;
  }, [baseLeftSource, leftEdits.patches]);

  const rightSource: HexSource | null = useMemo(() => {
    if (!baseRightSource) return null;
    return rightEdits.patches.size > 0
      ? new PatchedHexSource(baseRightSource, rightEdits.patches)
      : baseRightSource;
  }, [baseRightSource, rightEdits.patches]);

  const leftPendingPatches = useMemo(() => getPendingPatches(leftEdits), [leftEdits]);
  const rightPendingPatches = useMemo(() => getPendingPatches(rightEdits), [rightEdits]);
  const hasPendingEdits = leftPendingPatches.length > 0 || rightPendingPatches.length > 0;
  const activeEdits = activeSide === "left" ? leftEdits : rightEdits;
  const activePendingPatches = activeSide === "left" ? leftPendingPatches : rightPendingPatches;

  const leftDirtyOffsets = useMemo(
    () => new Set(leftPendingPatches.map((p) => p.offset)),
    [leftPendingPatches]
  );
  const rightDirtyOffsets = useMemo(
    () => new Set(rightPendingPatches.map((p) => p.offset)),
    [rightPendingPatches]
  );

  const maxSize = Math.max(leftSource?.size ?? 0, rightSource?.size ?? 0);
  const largeFileWarning =
    maxSize >= LARGE_FILE_WARN_BYTES
      ? `Very large file (${(maxSize / (1024 * 1024 * 1024)).toFixed(2)} GB). Streaming in 1 MiB chunks; complete alignment is disabled.`
      : alignment === "complete" && maxSize > COMPLETE_ALIGN_MAX_BYTES
        ? `File exceeds the 32 MB budget for Complete alignment; falling back to Fast alignment.`
        : null;

  // Unsaved guard + dirty tab indicator
  const confirmDiscard = useUnsavedGuard(hasPendingEdits);

  useEffect(() => {
    if (activeTabId) {
      setTabDirty(activeTabId, hasPendingEdits);
    }
  }, [activeTabId, hasPendingEdits, setTabDirty]);

  // Turn off edit mode automatically if session becomes read-only.
  useEffect(() => {
    if (isLocked && editEnabled) {
      setEditEnabled(false);
      setInsertDeleteEnabled(false);
      setPendingNibble(null);
    }
  }, [isLocked, editEnabled]);

  // Persist view options cleanly.
  const persistOptions = useCallback(
    (patch: Record<string, unknown>) => {
      onUpdateSession({
        options: {
          ...session.options,
          ...patch,
        },
      });
    },
    [onUpdateSession, session.options]
  );

  // Sample first 64 KiB for entropy & auto-detected header schema (zero full-file reads).
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      leftSource ? leftSource.read(0, 64 * 1024) : Promise.resolve(null),
      rightSource ? rightSource.read(0, 64 * 1024) : Promise.resolve(null),
    ]).then(([lSample, rSample]) => {
      if (cancelled) return;
      setLeftEntropy(lSample && lSample.byteLength > 0 ? computeEntropy(lSample) : null);
      setRightEntropy(rSample && rSample.byteLength > 0 ? computeEntropy(rSample) : null);
      setHeaderLeft(lSample ? lSample.subarray(0, 128) : null);
      setHeaderRight(rSample ? rSample.subarray(0, 128) : null);
      const primary = lSample && lSample.byteLength > 0 ? lSample : rSample;
      setDetectedSchema(primary ? detectStructSchema(primary) : null);
    });
    return () => {
      cancelled = true;
    };
  }, [leftSource, rightSource]);

  // Read 8 bytes at cursor for endian inspection panel.
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      leftSource ? leftSource.read(cursorOffset, 8) : Promise.resolve(EMPTY_BYTES),
      rightSource ? rightSource.read(cursorOffset, 8) : Promise.resolve(EMPTY_BYTES),
    ]).then(([lb, rb]) => {
      if (cancelled) return;
      setCursorBytesLeft(lb);
      setCursorBytesRight(rb);
    });
    return () => {
      cancelled = true;
    };
  }, [leftSource, rightSource, cursorOffset, fileVersion]);

  // Run worker-backed hex diff whenever both files or diff options / patches change.
  const runDiff = useCallback(
    async (bypassCache = false) => {
      setError(null);
      if (!leftFile && !rightFile) {
        setDiffResult(EMPTY_RESULT);
        return;
      }
      if (!leftFile || !rightFile) {
        // Single-sided view: usable with zero diff ranges.
        setDiffResult({
          leftSize: leftFile?.size ?? 0,
          rightSize: rightFile?.size ?? 0,
          differences: [],
          shifts: [],
          identicalBytes: 0,
          differentBytes: 0,
          degraded: false,
        });
        return;
      }

      const handle = startHexDiffJob({
        leftKey: leftPath || undefined,
        rightKey: rightPath || undefined,
        leftPatches: leftEdits.patches.size > 0 ? [...leftEdits.patches.entries()] : undefined,
        rightPatches: rightEdits.patches.size > 0 ? [...rightEdits.patches.entries()] : undefined,
        options: {
          bytesPerRow,
          alignment,
          endian,
          wordSize: 4,
          ignoreValues: ignoreZeroPadding ? [0x00] : undefined,
        },
        sessionKey: `hex:${sessionKey}`,
        bypassCache,
      });

      try {
        const res = await job.track(handle, hasResultRef.current);
        if (!res) return;
        hasResultRef.current = true;
        setDiffResult(res);
      } catch (e) {
        if (isWorkerCrashedError(e)) {
          setError("Comparison worker stopped unexpectedly. Click Refresh to retry.");
        } else {
          setError(e instanceof Error ? e.message : String(e));
        }
      }
    },
    [
      leftFile,
      rightFile,
      leftPath,
      rightPath,
      leftEdits.patches,
      rightEdits.patches,
      bytesPerRow,
      alignment,
      endian,
      ignoreZeroPadding,
      sessionKey,
      job.track,
    ]
  );

  useEffect(() => {
    void runDiff(false);
  }, [runDiff]);

  const handleLeftChange = (p: string) => {
    if (leftPendingPatches.length > 0 && !confirmDiscard()) return;
    setLeftPath(p);
    setLeftEdits(createHexEditState());
    setPendingNibble(null);
    if (p && !rightPath) setActiveSide("left");
    onUpdateSession({
      inputs: {
        ...session.inputs,
        ...(p ? { left: makeSessionInput("left", p, undefined, "file") } : { left: undefined }),
      },
    });
  };

  const handleRightChange = (p: string) => {
    if (rightPendingPatches.length > 0 && !confirmDiscard()) return;
    setRightPath(p);
    setRightEdits(createHexEditState());
    setPendingNibble(null);
    if (p && !leftPath) setActiveSide("right");
    onUpdateSession({
      inputs: {
        ...session.inputs,
        ...(p ? { right: makeSessionInput("right", p, undefined, "file") } : { right: undefined }),
      },
    });
  };

  const jumpToOffset = useCallback(
    (offset: number, side?: "left" | "right") => {
      const clamped = Math.max(0, Math.min(Math.max(0, maxSize - 1), offset));
      if (side) setActiveSide(side);
      setCursorOffset(clamped);
      setSelectionStart(clamped);
      setSelectionEnd(clamped);
      setPendingNibble(null);
      gridRef.current?.scrollToByteOffset(clamped, "center");
    },
    [maxSize]
  );

  const handlePrevDiff = useCallback(() => {
    const prev = findAdjacentDiffRange(cursorOffset, diffResult.differences, "prev");
    if (prev) {
      jumpToOffset(prev.offset);
    } else if (diffResult.differences.length > 0) {
      // Wrap to last difference when already at or before the first.
      const last = diffResult.differences[diffResult.differences.length - 1];
      jumpToOffset(last.offset);
    }
  }, [cursorOffset, diffResult.differences, jumpToOffset]);

  const handleNextDiff = useCallback(() => {
    const next = findAdjacentDiffRange(cursorOffset, diffResult.differences, "next");
    if (next) {
      jumpToOffset(next.offset);
    } else if (diffResult.differences.length > 0) {
      jumpToOffset(diffResult.differences[0].offset);
    }
  }, [cursorOffset, diffResult.differences, jumpToOffset]);

  const handleGotoSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const res = parseOffsetInput(gotoText, maxSize, offsetMode === "hex" ? "hex" : "dec");
    if (!res.ok) {
      setGotoError(res.error);
      return;
    }
    setGotoError(null);
    jumpToOffset(res.offset);
    if (res.clamped) {
      setStatusMsg(`Offset clamped to EOF (0x${formatOffset(res.offset, 8, "hex")}).`);
    }
  };

  // Search execution
  const runSearch = useCallback(async () => {
    const targetSource = activeSide === "left" ? leftSource ?? rightSource : rightSource ?? leftSource;
    if (!targetSource) return;

    searchCancelRef.current = false;
    setSearchError(null);
    setSearching(true);
    try {
      const res = await searchHexSource(
        targetSource,
        {
          value: searchQuery,
          mode: searchMode,
          caseSensitive: searchCaseSensitive,
        },
        {
          filterRanges: searchDiffsOnly ? diffResult.differences : undefined,
          checkCancelled: () => {
            if (searchCancelRef.current) throw new Error("Search cancelled");
          },
        }
      );
      setSearchMatches(res.matches);
      setSearchTruncated(res.truncated);
      if (res.matches.length > 0) {
        setSearchIdx(0);
        jumpToOffset(res.matches[0].offset);
      } else {
        setSearchIdx(-1);
      }
    } catch (e) {
      if (e instanceof InvalidHexPatternError) {
        setSearchError(e.message);
      } else if ((e as Error)?.message !== "Search cancelled") {
        setSearchError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setSearching(false);
    }
  }, [
    activeSide,
    leftSource,
    rightSource,
    searchQuery,
    searchMode,
    searchCaseSensitive,
    searchDiffsOnly,
    diffResult.differences,
    jumpToOffset,
  ]);

  const stepSearchMatch = useCallback(
    (delta: 1 | -1) => {
      if (searchMatches.length === 0) return;
      const next = (searchIdx + delta + searchMatches.length) % searchMatches.length;
      setSearchIdx(next);
      jumpToOffset(searchMatches[next].offset);
    },
    [searchMatches, searchIdx, jumpToOffset]
  );

  // Copy selection
  const selectionBounds = useMemo<[number, number] | null>(() => {
    if (maxSize === 0) return null;
    if (selectionStart !== null && selectionEnd !== null) {
      return [Math.min(selectionStart, selectionEnd), Math.max(selectionStart, selectionEnd)];
    }
    return [cursorOffset, cursorOffset];
  }, [maxSize, selectionStart, selectionEnd, cursorOffset]);

  const selectionCount = selectionBounds ? selectionBounds[1] - selectionBounds[0] + 1 : 0;

  const handleCopy = useCallback(
    async (format: HexCopyFormat) => {
      setCopyMenuPos(null);
      if (!selectionBounds) return;
      const src = activeSide === "left" ? leftSource : rightSource;
      if (!src) return;
      const [start, end] = selectionBounds;
      const len = Math.min(end - start + 1, 4 * 1024 * 1024); // cap clipboard copy at 4 MiB
      const bytes = await src.read(start, len);
      const formatted = formatSelectionCopy(bytes, start, format, bytesPerRow);
      try {
        await navigator.clipboard.writeText(formatted);
        setStatusMsg(`Copied ${bytes.byteLength} byte(s) as ${format}: ${formatted.slice(0, 32)}`);
      } catch {
        setStatusMsg(`Copied ${bytes.byteLength} byte(s) (${format}): ${formatted.slice(0, 32)}`);
      }
    },
    [selectionBounds, activeSide, leftSource, rightSource, bytesPerRow]
  );

  // Close copy menu on outside click or Escape.
  useEffect(() => {
    if (!copyMenuPos) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-testid="hex-copy-menu"]')) return;
      if (copyBtnWrapRef.current?.contains(target as Node)) return;
      setCopyMenuPos(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCopyMenuPos(null);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [copyMenuPos]);

  // Overwrite editing
  const handleHexDigitInput = useCallback(
    async (digit: string) => {
      if (!editEnabled || isLocked) return;
      const src = activeSide === "left" ? leftSource : rightSource;
      if (!src || cursorOffset >= src.size) return;

      if (pendingNibble === null) {
        setPendingNibble(digit);
        return;
      }

      const newByte = Number.parseInt(`${pendingNibble}${digit}`, 16);
      const currentSlice = await src.read(cursorOffset, 1);
      if (currentSlice.byteLength === 0) {
        setPendingNibble(null);
        return;
      }
      const oldByte = currentSlice[0];

      const setter = activeSide === "left" ? setLeftEdits : setRightEdits;
      setter((prev) => applyOverwritePatch(prev, cursorOffset, oldByte, newByte, src.size));
      setPendingNibble(null);

      // Advance cursor to next byte if not at EOF.
      if (cursorOffset + 1 < src.size) {
        setCursorOffset(cursorOffset + 1);
        setSelectionStart(cursorOffset + 1);
        setSelectionEnd(cursorOffset + 1);
      }
    },
    [editEnabled, isLocked, activeSide, leftSource, rightSource, cursorOffset, pendingNibble]
  );

  const handleUndo = useCallback(() => {
    if (isLocked) return;
    setPendingNibble(null);
    if (activeSide === "left") setLeftEdits((prev) => undoHexPatch(prev));
    else setRightEdits((prev) => undoHexPatch(prev));
  }, [activeSide, isLocked]);

  const handleRedo = useCallback(() => {
    if (isLocked) return;
    setPendingNibble(null);
    if (activeSide === "left") setLeftEdits((prev) => redoHexPatch(prev));
    else setRightEdits((prev) => redoHexPatch(prev));
  }, [activeSide, isLocked]);

  const commitSaveSide = useCallback(
    async (side: "left" | "right"): Promise<boolean> => {
      const key = side === "left" ? leftPath : rightPath;
      const patches = side === "left" ? leftPendingPatches : rightPendingPatches;
      if (!key || patches.length === 0) return true;
      setSaving(true);
      setError(null);
      try {
        const res = await saveHexPatches(key, patches, { locked: isLocked });
        if (res.mode === "cancelled") {
          setStatusMsg("Save cancelled.");
          return false;
        }
        if (side === "left") setLeftEdits(createHexEditState());
        else setRightEdits(createHexEditState());
        setFileVersion((v) => v + 1);
        setReviewSide(null);
        setStatusMsg(
          `Saved ${patches.length} byte edit(s) to ${displayName(key)} (${res.mode}${
            res.atomic ? ", atomic" : ", non-atomic"
          }).`
        );
        return true;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return false;
      } finally {
        setSaving(false);
      }
    },
    [leftPath, rightPath, leftPendingPatches, rightPendingPatches, isLocked]
  );

  // Register tab-close save handler so dirty-tab modal can flush pending edits cleanly.
  useEffect(() => {
    if (!activeTabId) return;
    return registerTabSaveHandler(activeTabId, async () => {
      const okL = await commitSaveSide("left");
      const okR = okL ? await commitSaveSide("right") : false;
      return okL && okR;
    });
  }, [activeTabId, commitSaveSide]);

  const handleInsertOrDelete = useCallback(
    async (kind: "insert" | "delete") => {
      if (!insertDeleteEnabled || isLocked) return;
      const key = activeSide === "left" ? leftPath : rightPath;
      if (!key) return;
      if (hasPendingEdits) {
        setError("Save or discard pending overwrite edits before inserting or deleting bytes.");
        return;
      }
      const confirmed = window.confirm(
        `${kind === "insert" ? "Insert 0x00 byte" : "Delete byte"} at offset 0x${formatOffset(
          cursorOffset,
          8,
          "hex"
        )}? This shifts every subsequent offset and rewrites the file.`
      );
      if (!confirmed) return;

      setSaving(true);
      setError(null);
      try {
        await applyInsertOrDeleteByte(
          key,
          kind === "insert"
            ? { kind: "insert", offset: cursorOffset, value: 0x00 }
            : { kind: "delete", offset: cursorOffset },
          { locked: isLocked }
        );
        setFileVersion((v) => v + 1);
        setStatusMsg(
          `${kind === "insert" ? "Inserted 0x00" : "Deleted byte"} at 0x${formatOffset(
            cursorOffset,
            8,
            "hex"
          )}.`
        );
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setSaving(false);
      }
    },
    [insertDeleteEnabled, isLocked, activeSide, leftPath, rightPath, hasPendingEdits, cursorOffset]
  );

  // Wire Hex view shortcuts & actions through the shared CommandRegistry
  useCommandHandlers(
    {
      "search.goto": {
        run: () => {
          gotoInputRef.current?.focus();
          gotoInputRef.current?.select();
        },
      },
      "search.find": {
        run: () => {
          setShowSearch(true);
          requestAnimationFrame(() => searchInputRef.current?.focus());
        },
      },
      "edit.undo": {
        enabled: () => (!editEnabled ? "Enable Edit mode first" : isLocked ? "commands.reason.readOnly" : true),
        run: handleUndo,
      },
      "edit.redo": {
        enabled: () => (!editEnabled ? "Enable Edit mode first" : isLocked ? "commands.reason.readOnly" : true),
        run: handleRedo,
      },
      "compare.nextDiff": {
        run: handleNextDiff,
      },
      "compare.prevDiff": {
        run: handlePrevDiff,
      },
    },
    { view: "hex" }
  );

  useReportSource(session.id, async () => {
    if (!leftFile && !rightFile) return null;
    const previews: Record<number, { offset: number; leftBytes?: Uint8Array; rightBytes?: Uint8Array }> = {};
    const sampleCount = Math.min(diffResult.differences.length, 50);
    for (let i = 0; i < sampleCount; i++) {
      const range = diffResult.differences[i];
      const len = Math.min(16, Math.max(1, range.length));
      const [lb, rb] = await Promise.all([
        leftSource ? leftSource.read(range.offset, len).catch(() => undefined) : Promise.resolve(undefined),
        rightSource ? rightSource.read(range.offset, len).catch(() => undefined) : Promise.resolve(undefined),
      ]);
      previews[range.offset] = { offset: range.offset, leftBytes: lb, rightBytes: rb };
    }
    return {
      kind: "hex",
      input: {
        result: diffResult,
        leftPath: leftPath || undefined,
        rightPath: rightPath || undefined,
        leftName: leftFile?.name ?? (leftPath ? displayName(leftPath) : undefined),
        rightName: rightFile?.name ?? (rightPath ? displayName(rightPath) : undefined),
        options: { bytesPerRow, alignment, endian },
        previews,
        sessionName: session.title,
      },
    };
  });

  const format = session.formatId ? getFormat(session.formatId) : undefined;
  const leftMeta: HexFileMeta | null = leftFile
    ? {
        name: leftFile.name,
        size: leftFile.size,
        mtime: leftFile.lastModified || null,
        provider: isStoredKey(leftPath) ? "session" : "local",
        formatLabel: format?.label ?? "Binary (Hex)",
        entropy: leftEntropy,
      }
    : null;
  const rightMeta: HexFileMeta | null = rightFile
    ? {
        name: rightFile.name,
        size: rightFile.size,
        mtime: rightFile.lastModified || null,
        provider: isStoredKey(rightPath) ? "session" : "local",
        formatLabel: format?.label ?? "Binary (Hex)",
        entropy: rightEntropy,
      }
    : null;

  const activeMatch = searchIdx >= 0 && searchIdx < searchMatches.length ? searchMatches[searchIdx] : null;
  const dataVersion = fileVersion * 10000 + leftEdits.undoStack.length + rightEdits.undoStack.length;

  return (
    <ComparisonShell
      type="hex"
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={handleLeftChange}
      onRightPathChange={handleRightChange}
      onRefresh={() => void runDiff(true)}
      readOnly={isLocked}
      loading={job.running || saving}
      progress={job.visibleProgress}
      onCancel={job.cancel}
      stale={job.stale}
      confirmLeave={confirmDiscard}
      toolbar={
        <div className="flex flex-wrap items-center gap-1">
          {/* Diff navigation */}
          <ToolButton
            title="Previous difference (Alt+↑ / Shift+F7)"
            onClick={handlePrevDiff}
            disabled={diffResult.differences.length === 0}
          >
            <ChevronUp size={15} /> Prev Diff
          </ToolButton>
          <ToolButton
            title="Next difference (Alt+↓ / F7)"
            onClick={handleNextDiff}
            disabled={diffResult.differences.length === 0}
          >
            <ChevronDown size={15} /> Next Diff
          </ToolButton>

          <ToolSeparator />

          {/* Go to offset */}
          <form onSubmit={handleGotoSubmit} className="flex items-center gap-1">
            <input
              ref={gotoInputRef}
              type="text"
              value={gotoText}
              onChange={(e) => {
                setGotoText(e.target.value);
                setGotoError(null);
              }}
              placeholder="Offset (0x1F, d31)"
              aria-label="Go to offset"
              data-testid="hex-goto-input"
              className="w-32 rounded border border-tc-border bg-tc-bg px-2 py-0.5 font-mono text-xs outline-none focus:border-tc-blue"
            />
            <button
              type="submit"
              data-testid="hex-goto-btn"
              className="toolbar-btn rounded border border-tc-border px-2 py-0.5 text-xs font-medium text-tc-text"
            >
              Go
            </button>
          </form>

          <ToolSeparator />

          {/* Bytes per row */}
          <label className="flex items-center gap-1 text-xs text-tc-text-muted">
            <span>Cols</span>
            <select
              aria-label="Bytes per row"
              data-testid="hex-bytes-per-row"
              value={bytesPerRow}
              onChange={(e) => {
                const next = Number(e.target.value) as HexBytesPerRow;
                setBytesPerRow(next);
                persistOptions({ bytesPerRow: next });
              }}
              className="rounded border border-tc-border bg-tc-bg px-1.5 py-0.5 text-xs text-tc-text"
            >
              {BYTES_PER_ROW_CHOICES.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>

          {/* Alignment */}
          <label className="flex items-center gap-1 text-xs text-tc-text-muted">
            <span>Align</span>
            <select
              aria-label="Hex alignment mode"
              data-testid="hex-alignment-select"
              value={alignment}
              onChange={(e) => {
                const next = e.target.value as HexAlignment;
                setAlignment(next);
                persistOptions({ alignment: next });
              }}
              className="rounded border border-tc-border bg-tc-bg px-1.5 py-0.5 text-xs text-tc-text"
            >
              <option value="none">None</option>
              <option value="fast">Fast</option>
              <option value="complete">Complete</option>
            </select>
          </label>

          {/* Offset format & ASCII/Latin-1 */}
          <ToolButton
            title="Toggle offset address width (8 / 16 hex digits)"
            onClick={() => {
              const next = offsetWidth === 8 ? 16 : 8;
              setOffsetWidth(next);
              persistOptions({ offsetWidth: next });
            }}
          >
            {offsetWidth}d
          </ToolButton>
          <ToolButton
            title="Toggle hex / decimal offset column"
            active={offsetMode === "dec"}
            onClick={() => {
              const next = offsetMode === "hex" ? "dec" : "hex";
              setOffsetMode(next);
              persistOptions({ offsetMode: next });
            }}
          >
            {offsetMode === "hex" ? "Hex Addr" : "Dec Addr"}
          </ToolButton>
          <ToolButton
            title="Toggle ASCII / Latin-1 character column"
            active={latin1}
            onClick={() => {
              const next = !latin1;
              setLatin1(next);
              persistOptions({ latin1: next });
            }}
          >
            {latin1 ? "Latin-1" : "ASCII"}
          </ToolButton>
          <ToolButton
            title="Ignore 0x00 padding bytes in comparison"
            active={ignoreZeroPadding}
            onClick={() => setIgnoreZeroPadding((v) => !v)}
          >
            Ignore 00
          </ToolButton>

          <ToolSeparator />

          {/* Search */}
          <ToolButton
            title="Find bytes or text (Ctrl+F)"
            active={showSearch}
            onClick={() => {
              setShowSearch((v) => {
                const next = !v;
                if (next) requestAnimationFrame(() => searchInputRef.current?.focus());
                return next;
              });
            }}
          >
            <Search size={14} /> Find
          </ToolButton>

          {/* Copy menu */}
          <div ref={copyBtnWrapRef} className="relative">
            <ToolButton
              title="Copy selected bytes"
              disabled={!selectionBounds}
              active={copyMenuPos !== null}
              onClick={() => {
                if (copyMenuPos) {
                  setCopyMenuPos(null);
                  return;
                }
                const rect = copyBtnWrapRef.current?.getBoundingClientRect();
                if (rect) {
                  setCopyMenuPos({ left: rect.left, top: rect.bottom + 4 });
                }
              }}
            >
              <Copy size={14} /> Copy
            </ToolButton>
          </div>

          <ToolSeparator />

          {/* Opt-in Overwrite Editing */}
          <ToolButton
            title={isLocked ? LOCKED_TOOLTIP : "Toggle overwrite byte editing"}
            active={editEnabled}
            disabled={isLocked || maxSize === 0}
            onClick={() => {
              setEditEnabled((v) => !v);
              setPendingNibble(null);
            }}
          >
            {isLocked ? <Lock size={14} /> : <Edit3 size={14} />}
            {editEnabled ? "Editing" : "Edit"}
          </ToolButton>

          {editEnabled && !isLocked && (
            <>
              <ToolButton
                title="Undo byte edit (Ctrl+Z)"
                disabled={activeEdits.undoStack.length === 0}
                onClick={handleUndo}
              >
                <Undo2 size={14} />
              </ToolButton>
              <ToolButton
                title="Redo byte edit (Ctrl+Shift+Z)"
                disabled={activeEdits.redoStack.length === 0}
                onClick={handleRedo}
              >
                <Redo2 size={14} />
              </ToolButton>
              <ToolButton
                title="Review and save pending byte edits"
                disabled={activePendingPatches.length === 0}
                active={activePendingPatches.length > 0}
                onClick={() => setReviewSide(activeSide)}
              >
                <Save size={14} /> Save ({activePendingPatches.length})
              </ToolButton>
              <label className="ml-1 flex items-center gap-1 text-[11px] text-amber-700 dark:text-amber-300">
                <input
                  type="checkbox"
                  checked={insertDeleteEnabled}
                  onChange={(e) => setInsertDeleteEnabled(e.target.checked)}
                />
                Enable insert/delete
              </label>
              {insertDeleteEnabled && (
                <>
                  <button
                    type="button"
                    onClick={() => void handleInsertOrDelete("insert")}
                    className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[11px] text-amber-800 hover:bg-amber-500/20 dark:text-amber-300"
                  >
                    +00
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleInsertOrDelete("delete")}
                    className="rounded border border-tc-diff/40 bg-tc-diff-bg px-1.5 py-0.5 text-[11px] text-tc-diff"
                  >
                    Del
                  </button>
                </>
              )}
            </>
          )}
        </div>
      }
      footer={
        <div className="flex flex-wrap items-center gap-3">
          {leftFile && rightFile ? (
            <>
              <span data-testid="hex-diff-count">
                Differences: <strong className="text-tc-diff">{diffResult.differences.length}</strong>{" "}
                range(s) · {diffResult.differentBytes.toLocaleString()} diff /{" "}
                {diffResult.identicalBytes.toLocaleString()} identical bytes
              </span>
              {diffResult.shifts.length > 0 && (
                <span data-testid="hex-shift-count" className="text-tc-accent">
                  Shifts: {diffResult.shifts.length}
                </span>
              )}
              {diffResult.degraded && (
                <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">
                  Degraded alignment
                </span>
              )}
            </>
          ) : (
            <span>Single-side hex view</span>
          )}
          {hasPendingEdits && (
            <span data-testid="hex-unsaved-badge" className="font-medium text-amber-700 dark:text-amber-300">
              Unsaved: {leftPendingPatches.length + rightPendingPatches.length} byte(s)
            </span>
          )}
          {statusMsg && <span className="text-tc-blue">{statusMsg}</span>}
          {gotoError && <span role="alert" className="text-tc-diff">{gotoError}</span>}
          {error && <span role="alert" className="text-tc-diff">Error: {error}</span>}
        </div>
      }
    >
      <div className="flex h-full flex-col" data-view-kind="hex">
        <RestoreBanner names={unrestorable} />

        {/* Large file / alignment budget warning */}
        {largeFileWarning && (
          <div
            role="status"
            className="flex items-center gap-2 border-b border-amber-400/40 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-300"
          >
            <TriangleAlert size={14} className="shrink-0" />
            <span>{largeFileWarning}</span>
          </div>
        )}

        {/* Insert/delete shift warning */}
        {editEnabled && insertDeleteEnabled && (
          <div
            role="status"
            className="flex items-center gap-2 border-b border-amber-400/40 bg-amber-500/10 px-3 py-1 text-xs text-amber-800 dark:text-amber-300"
          >
            <TriangleAlert size={13} className="shrink-0" />
            <span>
              Insert/delete mode active: inserting or deleting bytes shifts all subsequent offsets
              and rewrites the file.
            </span>
          </div>
        )}

        {/* Search bar */}
        {showSearch && (
          <div
            data-testid="hex-search-bar"
            className="flex flex-wrap items-center gap-2 border-b border-tc-border bg-tc-panel/80 px-3 py-1.5 text-xs"
          >
            <select
              aria-label="Search mode"
              data-testid="hex-search-mode"
              value={searchMode}
              onChange={(e) => setSearchMode(e.target.value as HexSearchMode)}
              className="rounded border border-tc-border bg-tc-bg px-1.5 py-1 text-xs"
            >
              <option value="hex">Hex (?? wildcard)</option>
              <option value="ascii">ASCII</option>
              <option value="utf8">UTF-8</option>
              <option value="utf16le">UTF-16LE</option>
              <option value="utf16be">UTF-16BE</option>
            </select>
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void runSearch();
                } else if (e.key === "Escape") {
                  setShowSearch(false);
                }
              }}
              placeholder={searchMode === "hex" ? "e.g. DE AD ?? EF" : "Search text…"}
              aria-label="Search pattern"
              data-testid="hex-search-input"
              className="w-56 rounded border border-tc-border bg-tc-bg px-2 py-1 font-mono text-xs outline-none focus:border-tc-blue"
            />
            {searchMode !== "hex" && (
              <label className="flex items-center gap-1 text-tc-text-muted">
                <input
                  type="checkbox"
                  checked={searchCaseSensitive}
                  onChange={(e) => setSearchCaseSensitive(e.target.checked)}
                />
                Case
              </label>
            )}
            <label className="flex items-center gap-1 text-tc-text-muted">
              <input
                type="checkbox"
                checked={searchDiffsOnly}
                onChange={(e) => setSearchDiffsOnly(e.target.checked)}
              />
              Diffs only
            </label>
            <button
              type="button"
              onClick={() => void runSearch()}
              disabled={searching}
              data-testid="hex-search-run"
              className="btn-primary rounded px-2.5 py-1 text-xs font-medium text-white"
            >
              {searching ? "Searching…" : "Find"}
            </button>
            <button
              type="button"
              onClick={() => stepSearchMatch(-1)}
              disabled={searchMatches.length === 0}
              aria-label="Previous search match"
              className="toolbar-btn rounded border border-tc-border px-1.5 py-0.5"
            >
              Prev
            </button>
            <button
              type="button"
              onClick={() => stepSearchMatch(1)}
              disabled={searchMatches.length === 0}
              aria-label="Next search match"
              className="toolbar-btn rounded border border-tc-border px-1.5 py-0.5"
            >
              Next
            </button>
            <span data-testid="hex-search-status" className="font-mono text-tc-text-muted">
              {searchError ? (
                <span className="text-tc-diff">{searchError}</span>
              ) : searchMatches.length > 0 ? (
                `${searchIdx + 1}/${searchMatches.length}${searchTruncated ? "+" : ""} · ${
                  activeMatch?.preview ?? ""
                }`
              ) : searchQuery ? (
                "0 matches"
              ) : (
                ""
              )}
            </span>
            <button
              type="button"
              onClick={() => {
                searchCancelRef.current = true;
                setShowSearch(false);
              }}
              aria-label="Close search bar"
              className="ml-auto rounded p-0.5 text-tc-text-muted hover:text-tc-text"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {/* Virtualized hex panes */}
        <HexVirtualPane
          ref={gridRef}
          leftSource={leftSource}
          rightSource={rightSource}
          dataVersion={dataVersion}
          bytesPerRow={bytesPerRow}
          offsetWidth={offsetWidth}
          offsetMode={offsetMode}
          latin1={latin1}
          differences={diffResult.differences}
          shifts={diffResult.shifts}
          activeSide={activeSide}
          cursorOffset={cursorOffset}
          selectionStart={selectionStart}
          selectionEnd={selectionEnd}
          activeMatch={activeMatch}
          leftDirtyOffsets={leftDirtyOffsets}
          rightDirtyOffsets={rightDirtyOffsets}
          pendingNibble={pendingNibble}
          editable={editEnabled && !isLocked}
          onSelectByte={(side, offset, extend) => {
            setActiveSide(side);
            setPendingNibble(null);
            if (extend && selectionStart !== null) {
              setSelectionEnd(offset);
              setCursorOffset(offset);
            } else {
              setCursorOffset(offset);
              setSelectionStart(offset);
              setSelectionEnd(offset);
            }
          }}
          onDragExtend={(side, offset) => {
            if (side !== activeSide) return;
            setSelectionEnd(offset);
            setCursorOffset(offset);
          }}
          onHexDigitInput={(d) => void handleHexDigitInput(d)}
          onCancelEditNibble={() => setPendingNibble(null)}
          onNavigateOffset={(next, extend) => {
            setPendingNibble(null);
            setCursorOffset(next);
            if (extend && selectionStart !== null) {
              setSelectionEnd(next);
            } else {
              setSelectionStart(next);
              setSelectionEnd(next);
            }
          }}
          onScrollTopChange={(top) => persistOptions({ scrollTop: top })}
          initialScrollTop={readOption<number>(session.options, "scrollTop", 0)}
        />

        {/* Inspector / Regions / Structure panel */}
        <HexInspectorPanel
          activeSide={activeSide}
          cursorOffset={cursorOffset}
          cursorBytesLeft={cursorBytesLeft}
          cursorBytesRight={cursorBytesRight}
          endian={endian}
          onEndianChange={(next) => {
            setEndian(next);
            persistOptions({ endian: next });
          }}
          selectionCount={selectionCount}
          selectionRange={selectionBounds}
          leftMeta={leftMeta}
          rightMeta={rightMeta}
          differences={diffResult.differences}
          detectedSchema={detectedSchema}
          headerBytesLeft={headerLeft}
          headerBytesRight={headerRight}
          onJumpToOffset={(off) => jumpToOffset(off)}
        />

        {/* Copy format menu rendered in a portal so toolbar backdrop-filter never clips it */}
        {copyMenuPos &&
          createPortal(
            <div
              role="menu"
              data-testid="hex-copy-menu"
              style={{ left: copyMenuPos.left, top: copyMenuPos.top }}
              className="fixed z-50 w-44 rounded-lg border border-tc-border bg-tc-panel py-1 shadow-xl"
            >
              {COPY_FORMATS.map((fmt) => (
                <button
                  key={fmt.id}
                  role="menuitem"
                  type="button"
                  onClick={() => void handleCopy(fmt.id)}
                  className="block w-full px-3 py-1.5 text-left text-xs text-tc-text hover:bg-tc-blue/10 hover:text-tc-blue"
                >
                  {fmt.label}
                </button>
              ))}
            </div>,
            document.body
          )}

        {/* Pending byte edit review modal */}
        {reviewSide && (
          <HexPatchReviewModal
            side={reviewSide}
            fileName={displayName(reviewSide === "left" ? leftPath : rightPath)}
            patches={reviewSide === "left" ? leftPendingPatches : rightPendingPatches}
            hasDirectHandle={canWriteHexFile(reviewSide === "left" ? leftPath : rightPath)}
            saving={saving}
            error={error}
            onConfirmSave={() => void commitSaveSide(reviewSide)}
            onDiscardAll={() => {
              if (reviewSide === "left") setLeftEdits(createHexEditState());
              else setRightEdits(createHexEditState());
              setPendingNibble(null);
              setReviewSide(null);
              setStatusMsg("Discarded pending byte edits.");
            }}
            onClose={() => setReviewSide(null)}
          />
        )}
      </div>
    </ComparisonShell>
  );
}

export default HexCompareView;
