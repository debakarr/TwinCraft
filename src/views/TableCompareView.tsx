import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import {
  ArrowDown,
  ArrowUp,
  Binary,
  Copy,
  FileText,
  Filter,
  KeyRound,
  Lock,
  Pin,
  Plus,
  Redo2,
  Save,
  Search,
  Trash2,
  TriangleAlert,
  Undo2,
  X,
} from "lucide-react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { RestoreBanner } from "@/components/RestoreBanner";
import { useReportSource } from "@/components/report";
import { useSessionFeedback } from "@/components/feedback";
import { TableDetailPanel } from "@/components/table/TableDetailPanel";
import {
  TableGrid,
  type TableCellCoord,
  type TableGridHandle,
  type TableSelectionRange,
} from "@/components/table/TableGrid";
import {
  TableColumnRuleModal,
  TableSaveReviewModal,
} from "@/components/table/TableModals";
import { aliveOrEmpty, deadDisplayNames, displayName } from "@/lib/fileStore";
import { startTableDiffJob, useJobRunner } from "@/lib/jobs";
import { LOCKED_TOOLTIP, registerTabSaveHandler } from "@/lib/sessions";
import {
  DEFAULT_TABLE_RULES,
  applyTableEditOp,
  createTableEditHistory,
  invertTableEditOp,
  projectTableRowIndices,
  searchTableCells,
  serializeSelection,
  type ColumnAlignmentMode,
  type ColumnFilter,
  type CsvParseOptions,
  type CsvSerializeOptions,
  type RowAlignmentMode,
  type TableColumnRule,
  type TableCopyFormat,
  type TableDiffResult,
  type TableDisplayMode,
  type TableDocument,
  type TableDocumentMeta,
  type TableEditHistory,
  type TableEditOp,
  type TableRow,
  type TableRules,
  type TableSide,
  type TableSortSpec,
} from "@/lib/table";
import { saveTableDocument } from "@/lib/table/save";
import { useUnsavedGuard } from "@/lib/useUnsavedGuard";
import { createSession, makeSessionInput, type ViewProps } from "@/lib/views";
import { useAppStore } from "@/stores/appStore";

function readOption<T>(
  options: Record<string, unknown> | undefined,
  key: string,
  fallback: T
): T {
  const val = options?.[key];
  return val !== undefined ? (val as T) : fallback;
}

function reconstructSideDocument(result: TableDiffResult, side: TableSide): TableDocument {
  const meta: TableDocumentMeta = side === "left" ? result.leftMeta : result.rightMeta;
  const rows: TableRow[] = [];
  for (let i = 0; i < result.rows.length; i++) {
    const r = side === "left" ? result.rows[i].left : result.rows[i].right;
    if (r) rows.push({ ...r, cells: [...r.cells] });
  }
  // Restore source file order if rows were sorted for alignment.
  if (result.sortedByKeys) {
    rows.sort((a, b) => a.sourceLine - b.sourceLine);
  }
  return {
    columns: meta.columns.map((c) => ({ ...c })),
    rows,
    delimiter: meta.delimiter,
    quote: meta.quote,
    escape: meta.escape,
    hasHeader: meta.hasHeader,
    encoding: meta.encoding,
    bom: meta.bom,
    lineEnding: meta.lineEnding,
    finalNewline: meta.finalNewline,
    truncated: meta.truncated,
    truncatedReason: meta.truncatedReason,
    diagnostics: meta.diagnostics,
    warnings: meta.warnings,
    sourceFormat: meta.sourceFormat,
    sheetName: meta.sheetName,
    merges: meta.merges,
  };
}

function delimiterDisplay(d: string): string {
  if (d === "\t") return "Tab";
  if (d === ",") return "Comma";
  if (d === ";") return "Semicolon";
  if (d === "|") return "Pipe";
  return d;
}

export function TableCompareView({ session, onUpdateSession, onOpen }: ViewProps) {
  const sessionKey = useId();
  const job = useJobRunner();
  const gridRef = useRef<TableGridHandle>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const setTabDirty = useAppStore((s) => s.setTabDirty);

  const [leftPath, setLeftPath] = useState(() => aliveOrEmpty(session.inputs.left?.path));
  const [rightPath, setRightPath] = useState(() => aliveOrEmpty(session.inputs.right?.path));
  const [unrestorable] = useState(() =>
    deadDisplayNames([session.inputs.left?.path, session.inputs.right?.path])
  );

  // Rules & parse options (persisted in session.options)
  const [rules, setRules] = useState<TableRules>(() => ({
    ...DEFAULT_TABLE_RULES,
    ...readOption<Partial<TableRules>>(session.options, "tableRules", {}),
  }));
  const [parseOptions, setParseOptions] = useState<Partial<CsvParseOptions>>(() =>
    readOption<Partial<CsvParseOptions>>(session.options, "tableParseOptions", {})
  );
  const [leftSheet, setLeftSheet] = useState<string | undefined>(() =>
    readOption<string | undefined>(session.options, "leftSheet", undefined)
  );
  const [rightSheet, setRightSheet] = useState<string | undefined>(() =>
    readOption<string | undefined>(session.options, "rightSheet", undefined)
  );

  // Display state (never mutates diff result or stats)
  const [displayMode, setDisplayMode] = useState<TableDisplayMode>("all");
  const [freezeKeyColumns, setFreezeKeyColumns] = useState<boolean>(true);
  const [showFilterRow, setShowFilterRow] = useState<boolean>(false);
  const [columnFilters, setColumnFilters] = useState<Record<number, ColumnFilter>>({});
  const [sort, setSort] = useState<TableSortSpec | null>(null);
  const [showDetailPanel, setShowDetailPanel] = useState<boolean>(true);
  const [copyFormat, setCopyFormat] = useState<TableCopyFormat>("tsv");

  // Search state
  const [showSearch, setShowSearch] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [searchRegex, setSearchRegex] = useState(false);
  const [searchIdx, setSearchIdx] = useState(0);

  // Selection & modals
  const [selectedCell, setSelectedCell] = useState<TableCellCoord | null>(null);
  const [selectionRange, setSelectionRange] = useState<TableSelectionRange | null>(null);
  const [configColIndex, setConfigColIndex] = useState<number | null>(null);

  // Result & status
  const [result, setResult] = useState<TableDiffResult | null>(null);
  const hasResultRef = useRef(false);
  const [fileVersion, setFileVersion] = useState(0);
  const { error, statusMsg, setError, setStatusMsg } = useSessionFeedback({
    sessionId: session.id,
    category: "comparison",
    operation: "table.compare",
    onRetry: () => setFileVersion((v) => v + 1),
    onReload: () => setFileVersion((v) => v + 1),
    onResetView: () => {
      setSelectedCell(null);
      setSelectionRange(null);
    },
  });

  // Editing state (lazy materialized on first edit; respects session.readOnly lock)
  const isLocked = Boolean(session.readOnly);
  const [editSide, setEditSide] = useState<TableSide>("left");
  const [editedLeftDoc, setEditedLeftDoc] = useState<TableDocument | null>(null);
  const [editedRightDoc, setEditedRightDoc] = useState<TableDocument | null>(null);
  const [editHistory, setEditHistory] = useState<TableEditHistory>(() => createTableEditHistory());
  const [reviewSaveSide, setReviewSaveSide] = useState<TableSide | null>(null);
  const [saving, setSaving] = useState(false);

  const leftPendingOps = useMemo(
    () => editHistory.undoStack.filter((op) => op.side === "left"),
    [editHistory.undoStack]
  );
  const rightPendingOps = useMemo(
    () => editHistory.undoStack.filter((op) => op.side === "right"),
    [editHistory.undoStack]
  );
  const hasPendingEdits = editHistory.undoStack.length > 0;
  const confirmDiscard = useUnsavedGuard(hasPendingEdits);

  useEffect(() => {
    if (activeTabId) {
      setTabDirty(activeTabId, hasPendingEdits);
    }
  }, [activeTabId, hasPendingEdits, setTabDirty]);

  useReportSource(session.id, () => {
    if (!result) return null;
    return {
      kind: "table",
      input: {
        result,
        leftPath: leftPath || undefined,
        rightPath: rightPath || undefined,
        leftName: leftPath ? displayName(leftPath) : undefined,
        rightName: rightPath ? displayName(rightPath) : undefined,
        rules,
        sessionName: session.title,
      },
    };
  });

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

  const updateRules = useCallback(
    (updater: (prev: TableRules) => TableRules) => {
      setRules((prev) => {
        const next = updater(prev);
        persistOptions({ tableRules: next });
        return next;
      });
    },
    [persistOptions]
  );

  // Run worker-backed table comparison whenever inputs, rules, sheets, or edited docs change.
  useEffect(() => {
    void fileVersion;
    if (!leftPath && !rightPath && !editedLeftDoc && !editedRightDoc) {
      setResult(null);
      setError(null);
      return;
    }

    let cancelled = false;
    setError(null);

    const handle = startTableDiffJob({
      leftKey: leftPath || undefined,
      rightKey: rightPath || undefined,
      leftDoc: editedLeftDoc ?? undefined,
      rightDoc: editedRightDoc ?? undefined,
      leftPath: leftPath ? displayName(leftPath) : undefined,
      rightPath: rightPath ? displayName(rightPath) : undefined,
      parseOptions,
      rules,
      leftSheet,
      rightSheet,
      sessionKey,
      bypassCache: Boolean(editedLeftDoc || editedRightDoc),
    });

    void job
      .track(handle, hasResultRef.current)
      .then((res) => {
        if (cancelled || res === null) return;
        hasResultRef.current = true;
        setResult(res);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      });

    return () => {
      cancelled = true;
      handle.cancel();
    };
  }, [
    leftPath,
    rightPath,
    editedLeftDoc,
    editedRightDoc,
    parseOptions,
    rules,
    leftSheet,
    rightSheet,
    fileVersion,
    // `job` is a fresh object every render; depending on it would cancel and restart a
    // running comparison on each progress update. `track` is stable.
    job.track,
    sessionKey,
  ]);

  // Visible columns (hide `ignore` columns by default).
  const visibleColIndices = useMemo(() => {
    if (!result) return [];
    const out: number[] = [];
    for (let i = 0; i < result.columns.length; i++) {
      if (result.columns[i].importance !== "ignore") out.push(i);
    }
    return out;
  }, [result]);

  // Visible rows after display mode, column filters, and display sort.
  const visibleRowIndices = useMemo(() => {
    if (!result) return [];
    return projectTableRowIndices(result, {
      displayMode,
      columnFilters,
      sort,
    });
  }, [result, displayMode, columnFilters, sort]);

  // Cross-cell search (pure, non-mutating).
  const searchOutcome = useMemo(() => {
    if (!result || !searchQuery) return { matches: [], truncated: false };
    return searchTableCells(result, visibleRowIndices, visibleColIndices, {
      query: searchQuery,
      caseSensitive: searchCaseSensitive,
      regex: searchRegex,
    });
  }, [result, visibleRowIndices, visibleColIndices, searchQuery, searchCaseSensitive, searchRegex]);

  const searchMatchSet = useMemo(() => {
    const s = new Set<string>();
    for (const m of searchOutcome.matches) {
      s.add(`${m.diffRowIndex}:${m.colIndex}`);
    }
    return s;
  }, [searchOutcome.matches]);

  const clampedSearchIdx =
    searchOutcome.matches.length > 0
      ? ((searchIdx % searchOutcome.matches.length) + searchOutcome.matches.length) %
        searchOutcome.matches.length
      : -1;
  const currentMatch = clampedSearchIdx >= 0 ? searchOutcome.matches[clampedSearchIdx] : null;

  const jumpToSearchMatch = useCallback(
    (delta: number) => {
      if (searchOutcome.matches.length === 0) return;
      const len = searchOutcome.matches.length;
      const next = (((clampedSearchIdx < 0 ? 0 : clampedSearchIdx) + delta) % len + len) % len;
      setSearchIdx(next);
      const m = searchOutcome.matches[next];
      setSelectedCell({ viewRowIndex: m.viewRowIndex, colIndex: m.colIndex });
      setSelectionRange(null);
      gridRef.current?.scrollToRow(m.viewRowIndex, "center");
    },
    [clampedSearchIdx, searchOutcome.matches]
  );

  // Jump to next/previous diff row.
  const diffViewRowIndices = useMemo(() => {
    if (!result) return [];
    const out: number[] = [];
    for (let vi = 0; vi < visibleRowIndices.length; vi++) {
      if (result.rows[visibleRowIndices[vi]]?.kind !== "equal") out.push(vi);
    }
    return out;
  }, [result, visibleRowIndices]);

  const jumpDiff = useCallback(
    (dir: 1 | -1) => {
      if (diffViewRowIndices.length === 0) return;
      const cur = selectedCell?.viewRowIndex ?? -1;
      let target: number;
      if (dir === 1) {
        target = diffViewRowIndices.find((idx) => idx > cur) ?? diffViewRowIndices[0];
      } else {
        target =
          [...diffViewRowIndices].reverse().find((idx) => idx < cur) ??
          diffViewRowIndices[diffViewRowIndices.length - 1];
      }
      const colIndex = selectedCell?.colIndex ?? visibleColIndices[0] ?? 0;
      setSelectedCell({ viewRowIndex: target, colIndex });
      setSelectionRange(null);
      gridRef.current?.scrollToRow(target, "center");
    },
    [diffViewRowIndices, selectedCell, visibleColIndices]
  );

  // Cell selection & clipboard copy
  const handleSelectCell = useCallback(
    (coord: TableCellCoord, extendRange: boolean) => {
      if (extendRange && selectedCell) {
        setSelectionRange({ start: selectedCell, end: coord });
      } else {
        setSelectedCell(coord);
        setSelectionRange({ start: coord, end: coord });
      }
    },
    [selectedCell]
  );

  const handleCopySelection = useCallback(
    async (fmt: TableCopyFormat = copyFormat) => {
      if (!result || visibleColIndices.length === 0) return;
      const range = selectionRange ?? (selectedCell ? { start: selectedCell, end: selectedCell } : null);
      if (!range) return;

      const r0 = Math.min(range.start.viewRowIndex, range.end.viewRowIndex);
      const r1 = Math.max(range.start.viewRowIndex, range.end.viewRowIndex);
      const pos0 = visibleColIndices.indexOf(range.start.colIndex);
      const pos1 = visibleColIndices.indexOf(range.end.colIndex);
      const cStart = Math.max(0, Math.min(pos0, pos1));
      const cEnd = Math.min(visibleColIndices.length - 1, Math.max(pos0, pos1));
      const cols = visibleColIndices.slice(cStart, cEnd + 1);

      const headers = cols.map((ci) => result.columns[ci].label);
      const matrix: string[][] = [];
      for (let vi = r0; vi <= r1; vi++) {
        const diffRow = result.rows[visibleRowIndices[vi]];
        if (!diffRow) continue;
        matrix.push(
          cols.map((ci) => {
            const col = result.columns[ci];
            const preferred =
              editSide === "left"
                ? diffRow.left && col.left
                  ? diffRow.left.cells[col.left.index]
                  : diffRow.right && col.right
                    ? diffRow.right.cells[col.right.index]
                    : ""
                : diffRow.right && col.right
                  ? diffRow.right.cells[col.right.index]
                  : diffRow.left && col.left
                    ? diffRow.left.cells[col.left.index]
                    : "";
            return preferred ?? "";
          })
        );
      }

      const text = serializeSelection(headers, matrix, fmt);
      try {
        await navigator.clipboard.writeText(text);
        setStatusMsg(`Copied ${matrix.length} row(s) as ${fmt.toUpperCase()}`);
      } catch {
        setStatusMsg("Clipboard unavailable in this context");
      }
    },
    [copyFormat, editSide, result, selectedCell, selectionRange, visibleColIndices, visibleRowIndices]
  );

  /* ---------------- Editing operations ---------------- */

  const canEditAny =
    !isLocked &&
    Boolean(result) &&
    (result?.leftMeta.sourceFormat !== "xlsx" || result?.rightMeta.sourceFormat !== "xlsx");

  const ensureSideDoc = useCallback(
    (side: TableSide): TableDocument | null => {
      if (!result) return null;
      if (side === "left") return editedLeftDoc ?? reconstructSideDocument(result, "left");
      return editedRightDoc ?? reconstructSideDocument(result, "right");
    },
    [editedLeftDoc, editedRightDoc, result]
  );

  const pushEditOp = useCallback(
    (op: TableEditOp) => {
      if (isLocked) return;
      const base = ensureSideDoc(op.side);
      if (!base) return;
      const nextDoc = applyTableEditOp(base, op);
      if (op.side === "left") setEditedLeftDoc(nextDoc);
      else setEditedRightDoc(nextDoc);
      setEditHistory((prev) => ({
        undoStack: [...prev.undoStack, op],
        redoStack: [],
      }));
    },
    [ensureSideDoc, isLocked]
  );

  const handleCommitCellEdit = useCallback(
    (diffRowIndex: number, colIndex: number, side: TableSide, newValue: string) => {
      if (!result || isLocked) return;
      const diffRow = result.rows[diffRowIndex];
      const col = result.columns[colIndex];
      const targetRow = side === "left" ? diffRow?.left : diffRow?.right;
      const targetCol = side === "left" ? col?.left : col?.right;
      if (!targetRow || !targetCol) return;

      const baseDoc = ensureSideDoc(side);
      if (!baseDoc) return;
      const docRowIdx = baseDoc.rows.findIndex(
        (r) => r.sourceLine === targetRow.sourceLine && r.key === targetRow.key
      );
      if (docRowIdx < 0) return;
      const oldValue = baseDoc.rows[docRowIdx].cells[targetCol.index] ?? "";
      if (oldValue === newValue) return;

      pushEditOp({
        kind: "set-cell",
        side,
        rowIndex: docRowIdx,
        colIndex: targetCol.index,
        oldValue,
        newValue,
      });
    },
    [ensureSideDoc, isLocked, pushEditOp, result]
  );

  const handleAddRow = useCallback(() => {
    if (!result || isLocked) return;
    const base = ensureSideDoc(editSide);
    if (!base) return;
    pushEditOp({
      kind: "add-row",
      side: editSide,
      rowIndex: base.rows.length,
      cells: new Array<string>(base.columns.length).fill(""),
    });
    setStatusMsg(`Added row to ${editSide}`);
  }, [editSide, ensureSideDoc, isLocked, pushEditOp, result]);

  const handleDeleteSelectedRow = useCallback(() => {
    if (!result || isLocked || !selectedCell) return;
    const diffRow = result.rows[visibleRowIndices[selectedCell.viewRowIndex]];
    const targetRow = editSide === "left" ? diffRow?.left : diffRow?.right;
    if (!targetRow) return;
    const base = ensureSideDoc(editSide);
    if (!base) return;
    const docRowIdx = base.rows.findIndex(
      (r) => r.sourceLine === targetRow.sourceLine && r.key === targetRow.key
    );
    if (docRowIdx < 0) return;
    pushEditOp({
      kind: "delete-row",
      side: editSide,
      rowIndex: docRowIdx,
      removedRow: base.rows[docRowIdx],
    });
    setStatusMsg(`Deleted row from ${editSide}`);
  }, [editSide, ensureSideDoc, isLocked, pushEditOp, result, selectedCell, visibleRowIndices]);

  const handleDeleteColumn = useCallback(
    (side: TableSide, colIdx: number) => {
      if (isLocked) return;
      const base = ensureSideDoc(side);
      if (!base || colIdx < 0 || colIdx >= base.columns.length) return;
      pushEditOp({
        kind: "delete-column",
        side,
        colIndex: colIdx,
        removedColumn: base.columns[colIdx],
        removedCells: base.rows.map((r) => r.cells[colIdx] ?? ""),
      });
    },
    [ensureSideDoc, isLocked, pushEditOp]
  );

  const handleUndo = useCallback(() => {
    if (editHistory.undoStack.length === 0) return;
    const op = editHistory.undoStack[editHistory.undoStack.length - 1];
    const base = ensureSideDoc(op.side);
    if (!base) return;
    const reverted = invertTableEditOp(base, op);
    if (op.side === "left") setEditedLeftDoc(reverted);
    else setEditedRightDoc(reverted);
    setEditHistory((prev) => ({
      undoStack: prev.undoStack.slice(0, -1),
      redoStack: [...prev.redoStack, op],
    }));
  }, [editHistory.undoStack, ensureSideDoc]);

  const handleRedo = useCallback(() => {
    if (editHistory.redoStack.length === 0) return;
    const op = editHistory.redoStack[editHistory.redoStack.length - 1];
    const base = ensureSideDoc(op.side);
    if (!base) return;
    const reapplied = applyTableEditOp(base, op);
    if (op.side === "left") setEditedLeftDoc(reapplied);
    else setEditedRightDoc(reapplied);
    setEditHistory((prev) => ({
      undoStack: [...prev.undoStack, op],
      redoStack: prev.redoStack.slice(0, -1),
    }));
  }, [editHistory.redoStack, ensureSideDoc]);

  const handleConfirmSave = useCallback(
    async (serializeOpts: CsvSerializeOptions, forceSaveAs: boolean) => {
      if (!reviewSaveSide || !result) return;
      const side = reviewSaveSide;
      const doc = ensureSideDoc(side);
      const key = side === "left" ? leftPath : rightPath;
      if (!doc) return;

      setSaving(true);
      setError(null);
      try {
        const res = await saveTableDocument(key, doc, {
          locked: isLocked,
          serialize: serializeOpts,
          forceSaveAs,
          suggestedName: key ? displayName(key) : `${side}.csv`,
        });
        if (res.mode === "cancelled") {
          setStatusMsg("Save cancelled");
        } else {
          setStatusMsg(`Saved ${res.suggestedName} (${res.bytesWritten} bytes)`);
          setEditHistory((prev) => ({
            undoStack: prev.undoStack.filter((op) => op.side !== side),
            redoStack: prev.redoStack.filter((op) => op.side !== side),
          }));
          if (side === "left") setEditedLeftDoc(null);
          else setEditedRightDoc(null);
          setReviewSaveSide(null);
          setFileVersion((v) => v + 1);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setSaving(false);
      }
    },
    [ensureSideDoc, isLocked, leftPath, result, reviewSaveSide, rightPath]
  );

  // Register tab-close save handler so dirty close prompt can trigger save review.
  useEffect(() => {
    if (!activeTabId) return;
    return registerTabSaveHandler(activeTabId, async () => {
      if (isLocked) return false;
      if (leftPendingOps.length > 0) {
        setReviewSaveSide("left");
      } else if (rightPendingOps.length > 0) {
        setReviewSaveSide("right");
      }
      return false;
    });
  }, [activeTabId, isLocked, leftPendingOps.length, rightPendingOps.length]);

  // Global keyboard shortcuts (Mod+F search, Mod+Z undo, Mod+Shift+Z redo, Alt+Arrow diff nav, Mod+S save)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setShowSearch(true);
        setTimeout(() => searchInputRef.current?.focus(), 0);
      } else if (mod && e.key.toLowerCase() === "s") {
        if (hasPendingEdits && !isLocked) {
          e.preventDefault();
          setReviewSaveSide(leftPendingOps.length > 0 ? "left" : "right");
        }
      } else if (mod && e.key.toLowerCase() === "z" && !e.shiftKey) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag !== "INPUT" && tag !== "TEXTAREA" && editHistory.undoStack.length > 0) {
          e.preventDefault();
          handleUndo();
        }
      } else if (mod && e.key.toLowerCase() === "z" && e.shiftKey) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag !== "INPUT" && tag !== "TEXTAREA" && editHistory.redoStack.length > 0) {
          e.preventDefault();
          handleRedo();
        }
      } else if (e.altKey && e.key === "ArrowDown") {
        e.preventDefault();
        jumpDiff(1);
      } else if (e.altKey && e.key === "ArrowUp") {
        e.preventDefault();
        jumpDiff(-1);
      } else if (e.key === "Escape" && showSearch) {
        setShowSearch(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    editHistory.redoStack.length,
    editHistory.undoStack.length,
    handleRedo,
    handleUndo,
    hasPendingEdits,
    isLocked,
    jumpDiff,
    leftPendingOps.length,
    showSearch,
  ]);

  const handleLeftChange = (p: string) => {
    if (hasPendingEdits && !confirmDiscard()) return;
    setLeftPath(p);
    setEditedLeftDoc(null);
    setEditHistory(createTableEditHistory());
    setLeftSheet(undefined);
    onUpdateSession({
      inputs: {
        ...session.inputs,
        ...(p ? { left: makeSessionInput("left", p, undefined, "file") } : { left: undefined }),
      },
    });
  };

  const handleRightChange = (p: string) => {
    if (hasPendingEdits && !confirmDiscard()) return;
    setRightPath(p);
    setEditedRightDoc(null);
    setEditHistory(createTableEditHistory());
    setRightSheet(undefined);
    onUpdateSession({
      inputs: {
        ...session.inputs,
        ...(p ? { right: makeSessionInput("right", p, undefined, "file") } : { right: undefined }),
      },
    });
  };

  const selectedDiffRow =
    result && selectedCell ? result.rows[visibleRowIndices[selectedCell.viewRowIndex]] : undefined;
  const selectedColumn =
    result && selectedCell ? result.columns[selectedCell.colIndex] : undefined;

  const isXlsxSession =
    result?.leftMeta.sourceFormat === "xlsx" || result?.rightMeta.sourceFormat === "xlsx";
  const allDiagnostics = useMemo(() => {
    if (!result) return [];
    return [
      ...result.leftMeta.diagnostics.map((d) => ({ side: "Left", ...d })),
      ...result.rightMeta.diagnostics.map((d) => ({ side: "Right", ...d })),
    ];
  }, [result]);

  const hasActiveFilters = Object.keys(columnFilters).length > 0 || displayMode !== "all";
  const duplicateCount =
    (result?.duplicateKeys.left.length ?? 0) + (result?.duplicateKeys.right.length ?? 0);

  return (
    <ComparisonShell
      type="table"
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={handleLeftChange}
      onRightPathChange={handleRightChange}
      onRefresh={() => setFileVersion((v) => v + 1)}
      loading={job.running}
      progress={job.visibleProgress}
      onCancel={job.cancel}
      stale={job.stale}
      readOnly={isLocked}
      confirmLeave={confirmDiscard}
      toolbar={
        <>
          {/* Display mode filter */}
          <div className="flex items-center rounded border border-tc-border bg-tc-bg p-0.5 text-xs">
            {(["all", "diffs", "equal"] as const).map((m) => (
              <button
                key={m}
                type="button"
                data-testid={`table-display-${m}`}
                onClick={() => setDisplayMode(m)}
                className={clsx(
                  "rounded px-2 py-0.5 capitalize",
                  displayMode === m
                    ? "bg-tc-blue/15 font-medium text-tc-blue"
                    : "text-tc-text-muted hover:text-tc-text"
                )}
              >
                {m}
              </button>
            ))}
          </div>

          <ToolButton
            title="Previous difference (Alt+↑)"
            disabled={diffViewRowIndices.length === 0}
            onClick={() => jumpDiff(-1)}
          >
            <ArrowUp size={14} />
          </ToolButton>
          <ToolButton
            title="Next difference (Alt+↓)"
            disabled={diffViewRowIndices.length === 0}
            onClick={() => jumpDiff(1)}
          >
            <ArrowDown size={14} />
          </ToolButton>

          <ToolSeparator />

          {/* Column & Row alignment selectors */}
          <label className="flex items-center gap-1 text-xs text-tc-text-muted">
            <span>Cols</span>
            <select
              aria-label="Column alignment"
              data-testid="table-align-cols"
              value={rules.alignColumns}
              onChange={(e) =>
                updateRules((prev) => ({
                  ...prev,
                  alignColumns: e.target.value as ColumnAlignmentMode,
                }))
              }
              className="rounded border border-tc-border bg-tc-bg px-1.5 py-0.5 text-xs text-tc-text"
            >
              <option value="by-name">By Name</option>
              <option value="by-index">By Index</option>
            </select>
          </label>

          <label className="flex items-center gap-1 text-xs text-tc-text-muted">
            <span>Rows</span>
            <select
              aria-label="Row alignment"
              data-testid="table-align-rows"
              value={rules.rowAlignment}
              onChange={(e) =>
                updateRules((prev) => ({
                  ...prev,
                  rowAlignment: e.target.value as RowAlignmentMode,
                }))
              }
              className="rounded border border-tc-border bg-tc-bg px-1.5 py-0.5 text-xs text-tc-text"
            >
              <option value="position">Position</option>
              <option value="patience">Patience</option>
              <option value="myers">Myers</option>
            </select>
          </label>

          {result && result.columns.length > 0 && (
            <label className="flex items-center gap-1 text-xs text-tc-text-muted">
              <KeyRound size={12} />
              <select
                aria-label="Key column"
                data-testid="table-key-select"
                value={rules.keyColumns[0] ?? ""}
                onChange={(e) => {
                  const val = e.target.value;
                  updateRules((prev) => ({
                    ...prev,
                    keyColumns: val ? [val] : [],
                    rowAlignment: val && prev.rowAlignment === "position" ? "patience" : prev.rowAlignment,
                  }));
                }}
                className="max-w-32 rounded border border-tc-border bg-tc-bg px-1.5 py-0.5 text-xs text-tc-text"
              >
                <option value="">No key</option>
                {result.columns
                  .filter((c) => c.left && c.right)
                  .map((c) => (
                    <option key={c.key} value={c.key}>
                      {c.label}
                    </option>
                  ))}
              </select>
            </label>
          )}

          {rules.keyColumns.length > 0 && (
            <>
              <ToolButton
                title="Sort both sides by key before aligning"
                active={rules.sortBeforeAlign}
                onClick={() =>
                  updateRules((prev) => ({ ...prev, sortBeforeAlign: !prev.sortBeforeAlign }))
                }
              >
                Sort Keys
              </ToolButton>
              <ToolButton
                title="Freeze key columns on the left"
                active={freezeKeyColumns}
                onClick={() => setFreezeKeyColumns((v) => !v)}
              >
                <Pin size={13} /> Freeze
              </ToolButton>
            </>
          )}

          {/* XLSX multi-sheet selectors */}
          {result?.sheetInfo &&
            (result.sheetInfo.leftSheets.length > 1 || result.sheetInfo.rightSheets.length > 1) && (
              <>
                <ToolSeparator />
                {result.sheetInfo.leftSheets.length > 0 && (
                  <label className="flex items-center gap-1 text-xs text-tc-text-muted">
                    <span>L Sheet</span>
                    <select
                      aria-label="Left sheet"
                      data-testid="table-left-sheet"
                      value={result.sheetInfo.activeLeftSheet}
                      onChange={(e) => {
                        const s = e.target.value;
                        setLeftSheet(s);
                        if (result.sheetInfo?.rightSheets.includes(s)) {
                          setRightSheet(s);
                          persistOptions({ leftSheet: s, rightSheet: s });
                        } else {
                          persistOptions({ leftSheet: s });
                        }
                      }}
                      className="max-w-32 rounded border border-tc-border bg-tc-bg px-1.5 py-0.5 text-xs text-tc-text"
                    >
                      {result.sheetInfo.leftSheets.map((name) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {result.sheetInfo.rightSheets.length > 0 && (
                  <label className="flex items-center gap-1 text-xs text-tc-text-muted">
                    <span>R Sheet</span>
                    <select
                      aria-label="Right sheet"
                      data-testid="table-right-sheet"
                      value={result.sheetInfo.activeRightSheet}
                      onChange={(e) => {
                        const s = e.target.value;
                        setRightSheet(s);
                        persistOptions({ rightSheet: s });
                      }}
                      className="max-w-32 rounded border border-tc-border bg-tc-bg px-1.5 py-0.5 text-xs text-tc-text"
                    >
                      {result.sheetInfo.rightSheets.map((name) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </>
            )}

          <ToolSeparator />

          {/* Filter row & search */}
          <ToolButton
            title="Toggle per-column filter row"
            active={showFilterRow}
            onClick={() => setShowFilterRow((v) => !v)}
          >
            <Filter size={14} /> Filter
          </ToolButton>

          <ToolButton
            title="Search cells (Cmd/Ctrl+F)"
            active={showSearch}
            onClick={() => {
              setShowSearch((v) => !v);
              setTimeout(() => searchInputRef.current?.focus(), 0);
            }}
          >
            <Search size={14} /> Search
          </ToolButton>

          {/* Copy selection */}
          <div className="flex items-center gap-0.5">
            <ToolButton
              title={`Copy selected cells as ${copyFormat.toUpperCase()}`}
              disabled={!selectedCell}
              onClick={() => void handleCopySelection(copyFormat)}
            >
              <Copy size={13} /> Copy
            </ToolButton>
            <select
              aria-label="Copy format"
              value={copyFormat}
              onChange={(e) => setCopyFormat(e.target.value as TableCopyFormat)}
              className="rounded border border-tc-border bg-tc-bg px-1 py-0.5 text-[11px] text-tc-text"
            >
              <option value="tsv">TSV</option>
              <option value="csv">CSV</option>
              <option value="json">JSON</option>
            </select>
          </div>

          <ToolSeparator />

          {/* CSV parse options quick delimiter override */}
          {!isXlsxSession && (
            <label className="flex items-center gap-1 text-xs text-tc-text-muted">
              <span>Delim</span>
              <select
                aria-label="Delimiter override"
                data-testid="table-delim-select"
                value={parseOptions.delimiter ?? "auto"}
                onChange={(e) => {
                  const v = e.target.value;
                  const next = { ...parseOptions, delimiter: v === "auto" ? undefined : v };
                  setParseOptions(next);
                  persistOptions({ tableParseOptions: next });
                }}
                className="rounded border border-tc-border bg-tc-bg px-1.5 py-0.5 text-xs text-tc-text"
              >
                <option value="auto">Auto</option>
                <option value=",">Comma (,)</option>
                <option value={"\t"}>Tab (\t)</option>
                <option value=";">Semicolon (;)</option>
                <option value="|">Pipe (|)</option>
              </select>
            </label>
          )}

          {/* Editing & guarded save controls */}
          <ToolSeparator />

          <select
            aria-label="Edit target side"
            data-testid="table-edit-side"
            value={editSide}
            disabled={isLocked}
            onChange={(e) => setEditSide(e.target.value as TableSide)}
            className="rounded border border-tc-border bg-tc-bg px-1.5 py-0.5 text-xs text-tc-text disabled:opacity-40"
          >
            <option value="left">Edit Left</option>
            <option value="right">Edit Right</option>
          </select>

          <ToolButton
            title={isLocked ? LOCKED_TOOLTIP : "Add row"}
            disabled={!canEditAny}
            onClick={handleAddRow}
          >
            <Plus size={14} /> Row
          </ToolButton>
          <ToolButton
            title={isLocked ? LOCKED_TOOLTIP : "Delete selected row"}
            disabled={!canEditAny || !selectedCell}
            onClick={handleDeleteSelectedRow}
          >
            <Trash2 size={13} />
          </ToolButton>
          <ToolButton
            title="Undo (Cmd/Ctrl+Z)"
            disabled={editHistory.undoStack.length === 0}
            onClick={handleUndo}
          >
            <Undo2 size={14} />
          </ToolButton>
          <ToolButton
            title="Redo (Cmd/Ctrl+Shift+Z)"
            disabled={editHistory.redoStack.length === 0}
            onClick={handleRedo}
          >
            <Redo2 size={14} />
          </ToolButton>

          <button
            type="button"
            disabled={isLocked || !hasPendingEdits}
            data-testid="table-save-btn"
            title={isLocked ? LOCKED_TOOLTIP : "Review and save pending edits"}
            onClick={() =>
              setReviewSaveSide(leftPendingOps.length > 0 ? "left" : "right")
            }
            className={clsx(
              "toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
              hasPendingEdits && !isLocked
                ? "bg-tc-blue text-white"
                : "text-tc-text-muted opacity-40 cursor-not-allowed"
            )}
          >
            {isLocked ? <Lock size={13} /> : <Save size={13} />}
            Save{hasPendingEdits ? ` (${editHistory.undoStack.length})` : ""}
          </button>

          <ToolSeparator />

          {/* Quick view switches */}
          {leftPath && rightPath && !isXlsxSession && (
            <ToolButton
              title="Open in Text Compare"
              onClick={() =>
                onOpen(
                  createSession(session.inputs, {
                    view: "text",
                    formatId: session.formatId,
                  })
                )
              }
            >
              <FileText size={13} /> Text
            </ToolButton>
          )}
          {(leftPath || rightPath) && (
            <ToolButton
              title="Open in Hex Compare"
              onClick={() =>
                onOpen(
                  createSession(session.inputs, {
                    view: "hex",
                    formatId: "hex.binary",
                  })
                )
              }
            >
              <Binary size={13} /> Hex
            </ToolButton>
          )}
        </>
      }
      footer={
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3" data-testid="table-stats">
            {result ? (
              <>
                <span className="text-tc-equal">Equal: {result.stats.equal}</span>
                <span className="text-amber-700 dark:text-amber-300">
                  Modified: {result.stats.modified}
                </span>
                <span className="text-rose-700 dark:text-rose-300">
                  Left-only: {result.stats.leftOnly}
                </span>
                <span className="text-emerald-700 dark:text-emerald-300">
                  Right-only: {result.stats.rightOnly}
                </span>
                <span>Cells changed: {result.stats.cellsChanged}</span>
                {hasActiveFilters && (
                  <span data-testid="table-filtered-count" className="font-medium text-tc-blue">
                    Showing {visibleRowIndices.length} of {result.rows.length} rows
                  </span>
                )}
              </>
            ) : (
              <span>Select two CSV, TSV, or XLSX files to compare</span>
            )}
          </div>
          <div className="flex items-center gap-3">
            {statusMsg && <span className="text-tc-blue">{statusMsg}</span>}
            {result && (
              <span>
                {result.leftMeta.sourceFormat.toUpperCase()} ·{" "}
                {result.leftMeta.sourceFormat === "xlsx"
                  ? `Sheet: ${result.sheetInfo?.activeLeftSheet || result.leftMeta.sheetName || "Sheet1"}`
                  : `Delim: ${delimiterDisplay(result.leftMeta.delimiter)}`}
                {" · "}
                {result.leftMeta.encoding.toUpperCase()}
                {result.leftMeta.bom ? " (BOM)" : ""}
              </span>
            )}
          </div>
        </div>
      }
    >
      <div className="flex h-full flex-col overflow-hidden" data-view-kind="table">
        <RestoreBanner names={unrestorable} />

        {/* Schema-aware summary + suggested natural key bar */}
        {result && (
          <div
            data-testid="table-summary-bar"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-tc-border bg-tc-panel/60 px-3 py-1 text-xs"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-tc-text">{result.summary.summaryText}</span>
              {result.sortedByKeys && (
                <span
                  data-testid="table-sorted-indicator"
                  className="rounded bg-tc-blue/15 px-1.5 py-0.5 text-[10px] font-medium text-tc-blue"
                >
                  Sorted by key ({rules.keyColumns.join(", ")})
                </span>
              )}
              {result.stats.withinToleranceCells > 0 && (
                <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] text-sky-700 dark:text-sky-300">
                  {result.stats.withinToleranceCells} cell(s) within tolerance
                </span>
              )}
            </div>

            {rules.keyColumns.length === 0 && result.suggestedKeyColumns.length > 0 && (
              <button
                type="button"
                data-testid="table-use-suggested-key"
                onClick={() =>
                  updateRules((prev) => ({
                    ...prev,
                    keyColumns: result.suggestedKeyColumns,
                    rowAlignment: "patience",
                  }))
                }
                className="flex items-center gap-1 rounded border border-tc-blue/40 bg-tc-blue/10 px-2 py-0.5 text-[11px] font-medium text-tc-blue hover:bg-tc-blue/20"
              >
                <KeyRound size={11} /> Align by detected key: {result.suggestedKeyColumns.join(", ")}
              </button>
            )}
          </div>
        )}

        {/* Duplicate keys / parse diagnostics / warnings banners */}
        {(duplicateCount > 0 || allDiagnostics.length > 0 || (result?.warnings.length ?? 0) > 0) && (
          <div
            role="status"
            data-testid="table-warnings-banner"
            className="flex flex-col gap-0.5 border-b border-amber-300/60 bg-amber-50 px-3 py-1 text-xs text-amber-900 dark:border-amber-700/40 dark:bg-amber-950/40 dark:text-amber-200"
          >
            {duplicateCount > 0 && (
              <div className="flex items-center gap-1.5">
                <TriangleAlert size={13} className="shrink-0" />
                <span>
                  Duplicate key values found (Left: {result?.duplicateKeys.left.length ?? 0}, Right:{" "}
                  {result?.duplicateKeys.right.length ?? 0}) — disambiguated by occurrence order.
                </span>
              </div>
            )}
            {result?.warnings.map((w, idx) => (
              <div key={idx} className="flex items-center gap-1.5">
                <TriangleAlert size={13} className="shrink-0" />
                <span>{w}</span>
              </div>
            ))}
            {allDiagnostics.length > 0 && (
              <div className="flex items-center gap-1.5">
                <TriangleAlert size={13} className="shrink-0" />
                <span>
                  {allDiagnostics.length} parse diagnostic(s):{" "}
                  {allDiagnostics
                    .slice(0, 3)
                    .map((d) => `${d.side} L${d.line}: ${d.message}`)
                    .join(" | ")}
                </span>
              </div>
            )}
          </div>
        )}

        {/* Cross-cell Search bar */}
        {showSearch && (
          <div
            data-testid="table-search-bar"
            className="flex items-center gap-2 border-b border-tc-border bg-tc-panel px-3 py-1.5 text-xs"
          >
            <Search size={13} className="text-tc-text-muted" />
            <input
              ref={searchInputRef}
              type="text"
              data-testid="table-search-input"
              placeholder="Search across cells..."
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setSearchIdx(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  jumpToSearchMatch(e.shiftKey ? -1 : 1);
                } else if (e.key === "Escape") {
                  setShowSearch(false);
                }
              }}
              className="w-56 rounded border border-tc-border bg-tc-bg px-2 py-0.5 font-mono text-xs text-tc-text outline-none focus:border-tc-blue"
            />
            <label className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={searchCaseSensitive}
                onChange={(e) => setSearchCaseSensitive(e.target.checked)}
              />
              <span>Aa</span>
            </label>
            <label className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={searchRegex}
                onChange={(e) => setSearchRegex(e.target.checked)}
              />
              <span>Regex</span>
            </label>
            <span data-testid="table-search-count" className="font-mono text-tc-text-muted">
              {searchOutcome.error
                ? searchOutcome.error
                : searchQuery
                  ? `${searchOutcome.matches.length > 0 ? clampedSearchIdx + 1 : 0}/${searchOutcome.matches.length}${searchOutcome.truncated ? "+" : ""}`
                  : ""}
            </span>
            <button
              type="button"
              onClick={() => jumpToSearchMatch(-1)}
              disabled={searchOutcome.matches.length === 0}
              aria-label="Previous match"
              className="rounded border border-tc-border px-1.5 py-0.5 hover:bg-tc-bg disabled:opacity-40"
            >
              Prev
            </button>
            <button
              type="button"
              onClick={() => jumpToSearchMatch(1)}
              disabled={searchOutcome.matches.length === 0}
              aria-label="Next match"
              className="rounded border border-tc-border px-1.5 py-0.5 hover:bg-tc-bg disabled:opacity-40"
            >
              Next
            </button>
            <button
              type="button"
              onClick={() => setShowSearch(false)}
              aria-label="Close search"
              className="ml-auto rounded p-0.5 text-tc-text-muted hover:text-tc-text"
            >
              <X size={13} />
            </button>
          </div>
        )}

        {/* Main grid area */}
        {error ? (
          <div
            role="alert"
            data-testid="table-error"
            className="flex flex-1 items-center justify-center p-6 text-sm text-tc-diff"
          >
            {error}
          </div>
        ) : !result ? (
          <div className="flex flex-1 items-center justify-center p-6 text-sm text-tc-text-muted">
            {job.running
              ? "Comparing tables…"
              : "Pick Left and Right CSV, TSV, or XLSX files to compare."}
          </div>
        ) : (
          <TableGrid
            ref={gridRef}
            result={result}
            visibleRowIndices={visibleRowIndices}
            visibleColIndices={visibleColIndices}
            keyColumns={rules.keyColumns}
            freezeKeyColumns={freezeKeyColumns}
            showFilterRow={showFilterRow}
            columnFilters={columnFilters}
            onColumnFilterChange={(colIdx, filter) =>
              setColumnFilters((prev) => {
                const next = { ...prev };
                if (filter) next[colIdx] = filter;
                else delete next[colIdx];
                return next;
              })
            }
            sort={sort}
            onToggleSort={(colIndex) =>
              setSort((prev) => {
                if (!prev || prev.colIndex !== colIndex) return { colIndex, direction: "asc" };
                if (prev.direction === "asc") return { colIndex, direction: "desc" };
                return null;
              })
            }
            onConfigureColumn={(colIndex) => setConfigColIndex(colIndex)}
            selectedCell={selectedCell}
            selectionRange={selectionRange}
            onSelectCell={handleSelectCell}
            searchMatchSet={searchMatchSet}
            currentMatch={currentMatch}
            canEdit={canEditAny}
            editSide={editSide}
            onCommitCellEdit={handleCommitCellEdit}
          />
        )}

        {/* Selected row / cell detail panel */}
        {showDetailPanel && selectedDiffRow && selectedColumn && selectedCell && (
          <TableDetailPanel
            row={selectedDiffRow}
            column={selectedColumn}
            colIndex={selectedCell.colIndex}
            canEdit={canEditAny}
            onCopyCell={(targetSide, val) => {
              const diffRowIndex = visibleRowIndices[selectedCell.viewRowIndex];
              handleCommitCellEdit(diffRowIndex, selectedCell.colIndex, targetSide, val);
            }}
            onClose={() => setShowDetailPanel(false)}
          />
        )}
      </div>

      {/* Column rule modal */}
      {configColIndex !== null && result && result.columns[configColIndex] && (
        <TableColumnRuleModal
          column={result.columns[configColIndex]}
          rule={
            rules.columns[result.columns[configColIndex].key] ??
            rules.columns[result.columns[configColIndex].label] ??
            {}
          }
          isKeyColumn={rules.keyColumns.some(
            (k) =>
              k.toLowerCase() === result.columns[configColIndex].key.toLowerCase() ||
              k.toLowerCase() === result.columns[configColIndex].label.toLowerCase()
          )}
          canEdit={canEditAny}
          onApply={(nextRule, isKey) => {
            const col = result.columns[configColIndex];
            updateRules((prev) => {
              const nextCols: Record<string, TableColumnRule> = {
                ...prev.columns,
                [col.key]: nextRule,
              };
              const filteredKeys = prev.keyColumns.filter(
                (k) =>
                  k.toLowerCase() !== col.key.toLowerCase() &&
                  k.toLowerCase() !== col.label.toLowerCase()
              );
              const nextKeys = isKey ? [...filteredKeys, col.key] : filteredKeys;
              return {
                ...prev,
                columns: nextCols,
                keyColumns: nextKeys,
                rowAlignment:
                  nextKeys.length > 0 && prev.rowAlignment === "position"
                    ? "patience"
                    : prev.rowAlignment,
              };
            });
            setConfigColIndex(null);
          }}
          onDeleteColumn={handleDeleteColumn}
          onClose={() => setConfigColIndex(null)}
        />
      )}

      {/* Pre-save review modal */}
      {reviewSaveSide && result && (
        <TableSaveReviewModal
          side={reviewSaveSide}
          fileName={
            reviewSaveSide === "left"
              ? displayName(leftPath || "left.csv")
              : displayName(rightPath || "right.csv")
          }
          meta={reviewSaveSide === "left" ? result.leftMeta : result.rightMeta}
          columns={
            reviewSaveSide === "left"
              ? (editedLeftDoc?.columns ?? result.leftMeta.columns)
              : (editedRightDoc?.columns ?? result.rightMeta.columns)
          }
          pendingOps={reviewSaveSide === "left" ? leftPendingOps : rightPendingOps}
          isLocked={isLocked}
          saving={saving}
          onConfirm={(opts, forceSaveAs) => void handleConfirmSave(opts, forceSaveAs)}
          onClose={() => setReviewSaveSide(null)}
        />
      )}
    </ComparisonShell>
  );
}

export default TableCompareView;
