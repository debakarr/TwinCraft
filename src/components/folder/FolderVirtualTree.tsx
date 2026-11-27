import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { clsx } from "clsx";
import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  GitBranch,
  Link2,
  Trash2,
} from "lucide-react";
import {
  computeScrollMetrics,
  computeScrollTarget,
  domToVirtualScrollTop,
  VirtualHeightModel,
  virtualToDomScrollTop,
} from "@/components/virtual";
import { Splitter } from "@/components/layout";
import { StatusIcon } from "@/components/StatusIcon";
import {
  isEntryPresentOnSide,
  type ColumnId,
  type ResolvedColumn,
} from "@/lib/folder/columns";
import {
  formatStatusTooltip,
  getContentMethodBadge,
  getStatusDefinition,
} from "@/lib/folder/status";
import type { FolderSortState } from "@/lib/folder/sort";
import type { FolderFlatRow } from "@/lib/folder/treeView";
import { SPLIT_RATIO_DEFAULT, SPLIT_RATIO_MAX, SPLIT_RATIO_MIN } from "@/lib/layout";
import { formatTimestamp } from "@/lib/format";
import type { FolderEntry } from "@/types";
import type { StatusLabelMode } from "./FolderColumnChooser";

export const FOLDER_ROW_HEIGHT = 28;
const OVERSCAN = 10;
const ACTIONS_COL_WIDTH = 44;
const CAPTURE_TIME_COL_WIDTH = 132;

export interface FolderVirtualTreeHandle {
  scrollToIndex(index: number, align?: "start" | "center" | "nearest"): void;
  scrollToPath(path: string, align?: "start" | "center" | "nearest"): void;
  scrollToOffset(offset: number): void;
  getScrollTop(): number;
  getVisibleRange(): { start: number; end: number };
}

export interface InlineTreeEdit {
  mode: "rename" | "mkdir";
  /** Relative path of the row being renamed, or parent directory path ("" for root) when creating a folder. */
  targetPath: string;
  side: "left" | "right";
  initialName: string;
  error?: string | null;
}

export interface FolderVirtualTreeProps {
  ref?: React.Ref<FolderVirtualTreeHandle>;
  rows: readonly FolderFlatRow[];
  columns: readonly ResolvedColumn[];
  sortState: FolderSortState;
  expanded: ReadonlySet<string>;
  selected: string | null;
  reviewed: ReadonlySet<string>;
  /** Session-level "Mark Ignored" paths (distinct from .gitignore). */
  sessionIgnored?: ReadonlySet<string>;
  /** Active inline rename or inline new-folder editor. */
  inlineEdit?: InlineTreeEdit | null;
  writable: boolean;
  statusLabelMode: StatusLabelMode;
  isOverUnder: boolean;
  splitRatio: number;
  layoutPreset: string;
  /** When a side is a folder snapshot (#24), shows a read-only "Capture time" column on that side. */
  snapshotCaptureTime?: { left?: number | null; right?: number | null };
  /** Whether suppressed (filtered-out) rows can be selected for operations (default false). */
  allowSelectSuppressed?: boolean;
  onSelect: (path: string) => void;
  onToggleExpand: (path: string) => void;
  onOpen: (entry: FolderEntry) => void;
  onCopy: (entry: FolderEntry, dir: "left-to-right" | "right-to-left") => void;
  onDelete: (side: "left" | "right", entry: FolderEntry) => void;
  onContextMenu: (x: number, y: number, entry: FolderEntry) => void;
  onToggleReviewed: (path: string) => void;
  onRenameKey?: (entry: FolderEntry) => void;
  onDeleteKey?: (entry: FolderEntry) => void;
  onCommitInlineEdit?: (name: string) => void;
  onCancelInlineEdit?: () => void;
  onDropEntry?: (payload: {
    fromSide: "left" | "right";
    toSide: "left" | "right";
    relPath: string;
    move: boolean;
  }) => void;
  onSortClick: (columnId: ColumnId, side: "left" | "right", shiftKey: boolean) => void;
  onResizeColumn: (columnId: ColumnId, width: number) => void;
  onAutoFitColumn: (columnId: ColumnId, side: "left" | "right", visibleRows: readonly FolderFlatRow[]) => void;
  onScrollTopChange?: (scrollTop: number) => void;
  onSplitChange: (ratio: number) => void;
  onSplitCommit: (ratio: number) => void;
  onSplitReset: () => void;
}

export function FolderVirtualTree({
  ref,
  rows,
  columns,
  sortState,
  expanded,
  selected,
  reviewed,
  sessionIgnored,
  inlineEdit,
  writable,
  statusLabelMode,
  isOverUnder,
  splitRatio,
  layoutPreset,
  snapshotCaptureTime,
  allowSelectSuppressed = false,
  onSelect,
  onToggleExpand,
  onOpen,
  onCopy,
  onDelete,
  onContextMenu,
  onToggleReviewed,
  onRenameKey,
  onDeleteKey,
  onCommitInlineEdit,
  onCancelInlineEdit,
  onDropEntry,
  onSortClick,
  onResizeColumn,
  onAutoFitColumn,
  onScrollTopChange,
  onSplitChange,
  onSplitCommit,
  onSplitReset,
}: FolderVirtualTreeProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const leftBodyRef = useRef<HTMLDivElement>(null);
  const rightBodyRef = useRef<HTMLDivElement>(null);
  const gutterBodyRef = useRef<HTMLDivElement>(null);
  const leftHeaderRef = useRef<HTMLDivElement>(null);
  const rightHeaderRef = useRef<HTMLDivElement>(null);

  const [hovered, setHovered] = useState<string | null>(null);
  const [inlineDraft, setInlineDraft] = useState("");
  const [dragOverSide, setDragOverSide] = useState<"left" | "right" | null>(null);
  const [viewportHeight, setViewportHeight] = useState(540);

  useEffect(() => {
    if (inlineEdit) {
      setInlineDraft(inlineEdit.initialName);
    }
  }, [inlineEdit?.mode, inlineEdit?.targetPath, inlineEdit?.side, inlineEdit?.initialName]);
  const virtualScrollTopRef = useRef(0);
  const [, setScrollTick] = useState(0);
  const syncingRef = useRef(false);

  // Measure vertical viewport height of left scroll body.
  useLayoutEffect(() => {
    const el = leftBodyRef.current;
    if (!el) return;
    const sync = () => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isOverUnder]);

  const model = useMemo(
    () => new VirtualHeightModel(rows.length, FOLDER_ROW_HEIGHT),
    [rows.length]
  );

  const totalHeight = model.totalHeight();
  const scrollMetrics = computeScrollMetrics(totalHeight, viewportHeight);
  const clampedTop = Math.max(
    0,
    Math.min(Math.max(0, totalHeight - viewportHeight), virtualScrollTopRef.current)
  );
  const range = model.getRange(clampedTop, viewportHeight, OVERSCAN);
  const lastRangeRef = useRef(range);
  lastRangeRef.current = range;

  const applyVirtualTop = useCallback(
    (nextVirtual: number, notify = true) => {
      const total = model.totalHeight();
      const metrics = computeScrollMetrics(total, viewportHeight);
      const maxV = Math.max(0, total - viewportHeight);
      const clamped = Math.max(0, Math.min(maxV, nextVirtual));
      virtualScrollTopRef.current = clamped;
      const domTop = virtualToDomScrollTop(clamped, metrics);
      syncingRef.current = true;
      for (const el of [leftBodyRef.current, rightBodyRef.current, gutterBodyRef.current]) {
        if (el && Math.abs(el.scrollTop - domTop) >= 0.5) {
          el.scrollTop = domTop;
        }
      }
      requestAnimationFrame(() => {
        syncingRef.current = false;
      });
      setScrollTick((t) => t + 1);
      if (notify) onScrollTopChange?.(clamped);
    },
    [model, viewportHeight, onScrollTopChange]
  );

  const scrollToIndex = useCallback(
    (index: number, align: "start" | "center" | "nearest" = "nearest") => {
      if (rows.length === 0) return;
      const target = computeScrollTarget(
        model,
        index,
        viewportHeight,
        virtualScrollTopRef.current,
        align
      );
      applyVirtualTop(target, true);
    },
    [rows.length, model, viewportHeight, applyVirtualTop]
  );

  useImperativeHandle(
    ref,
    () => ({
      scrollToIndex,
      scrollToPath(path: string, align: "start" | "center" | "nearest" = "center") {
        const idx = rows.findIndex((r) => r.key === path);
        if (idx >= 0) scrollToIndex(idx, align);
      },
      scrollToOffset(offset: number) {
        applyVirtualTop(offset, false);
      },
      getScrollTop() {
        return virtualScrollTopRef.current;
      },
      getVisibleRange() {
        return {
          start: lastRangeRef.current.visibleStart,
          end: lastRangeRef.current.visibleEnd,
        };
      },
    }),
    [rows, scrollToIndex, applyVirtualTop]
  );

  const handlePaneScroll = useCallback(
    (side: "left" | "right" | "gutter", el: HTMLDivElement) => {
      // Sync horizontal scroll with pane's own header
      if (side === "left" && leftHeaderRef.current) {
        leftHeaderRef.current.scrollLeft = el.scrollLeft;
      } else if (side === "right" && rightHeaderRef.current) {
        rightHeaderRef.current.scrollLeft = el.scrollLeft;
      }

      if (syncingRef.current) return;
      syncingRef.current = true;
      const domTop = el.scrollTop;
      for (const peer of [leftBodyRef.current, rightBodyRef.current, gutterBodyRef.current]) {
        if (peer && peer !== el && Math.abs(peer.scrollTop - domTop) >= 0.5) {
          peer.scrollTop = domTop;
        }
      }
      requestAnimationFrame(() => {
        syncingRef.current = false;
      });

      const metrics = computeScrollMetrics(model.totalHeight(), viewportHeight);
      const nextVirtual = domToVirtualScrollTop(domTop, metrics);
      virtualScrollTopRef.current = nextVirtual;
      onScrollTopChange?.(nextVirtual);

      const nextRange = model.getRange(nextVirtual, viewportHeight, OVERSCAN);
      const prev = lastRangeRef.current;
      if (
        metrics.compressed ||
        nextRange.start !== prev.start ||
        nextRange.end !== prev.end
      ) {
        setScrollTick((t) => t + 1);
      }
    },
    [model, viewportHeight, onScrollTopChange]
  );

  // Column drag-resize handling
  const resizeDragRef = useRef<{
    colId: ColumnId;
    startX: number;
    startWidth: number;
  } | null>(null);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const drag = resizeDragRef.current;
      if (!drag) return;
      onResizeColumn(drag.colId, drag.startWidth + (e.clientX - drag.startX));
    };
    const onUp = () => {
      resizeDragRef.current = null;
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [onResizeColumn]);

  const activeIndex = useMemo(
    () => (selected ? rows.findIndex((r) => r.key === selected) : -1),
    [rows, selected]
  );

  // Keyboard navigation on the folder tree (Up/Down/Right/Left/Space/Enter/Home/End/PageUp/PageDown)
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (rows.length === 0) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.altKey || e.ctrlKey || e.metaKey) return;

      const cur = activeIndex >= 0 ? activeIndex : 0;
      const row = rows[cur];
      const pageStep = Math.max(1, Math.floor(viewportHeight / FOLDER_ROW_HEIGHT) - 1);

      switch (e.key) {
        case "ArrowDown": {
          e.preventDefault();
          const next = activeIndex < 0 ? 0 : Math.min(rows.length - 1, cur + 1);
          onSelect(rows[next].key);
          scrollToIndex(next, "nearest");
          return;
        }
        case "ArrowUp": {
          e.preventDefault();
          const next = activeIndex < 0 ? 0 : Math.max(0, cur - 1);
          onSelect(rows[next].key);
          scrollToIndex(next, "nearest");
          return;
        }
        case "Home": {
          e.preventDefault();
          onSelect(rows[0].key);
          scrollToIndex(0, "start");
          return;
        }
        case "End": {
          e.preventDefault();
          const last = rows.length - 1;
          onSelect(rows[last].key);
          scrollToIndex(last, "nearest");
          return;
        }
        case "PageDown": {
          e.preventDefault();
          const next = Math.min(rows.length - 1, cur + pageStep);
          onSelect(rows[next].key);
          scrollToIndex(next, "nearest");
          return;
        }
        case "PageUp": {
          e.preventDefault();
          const next = Math.max(0, cur - pageStep);
          onSelect(rows[next].key);
          scrollToIndex(next, "nearest");
          return;
        }
        case "ArrowRight": {
          if (!row) return;
          if (row.entry.is_directory) {
            e.preventDefault();
            if (!expanded.has(row.key)) {
              onToggleExpand(row.key);
            } else if (cur + 1 < rows.length && rows[cur + 1].depth > row.depth) {
              onSelect(rows[cur + 1].key);
              scrollToIndex(cur + 1, "nearest");
            }
          }
          return;
        }
        case "ArrowLeft": {
          if (!row) return;
          e.preventDefault();
          if (row.entry.is_directory && expanded.has(row.key)) {
            onToggleExpand(row.key);
          } else if (row.parentPath) {
            const parentIdx = rows.findIndex((r) => r.key === row.parentPath);
            if (parentIdx >= 0) {
              onSelect(rows[parentIdx].key);
              scrollToIndex(parentIdx, "nearest");
            }
          }
          return;
        }
        case " ": {
          e.preventDefault();
          if (row) onSelect(row.key);
          return;
        }
        case "Enter": {
          if (!row) return;
          const tag = target?.tagName;
          if (tag === "BUTTON") return;
          e.preventDefault();
          if (row.entry.is_directory) onToggleExpand(row.key);
          else onOpen(row.entry);
          return;
        }
        case "r":
        case "R": {
          if (row) {
            e.preventDefault();
            onToggleReviewed(row.key);
          }
          return;
        }
        case "F2": {
          if (row && onRenameKey) {
            e.preventDefault();
            onRenameKey(row.entry);
          }
          return;
        }
        case "Delete": {
          if (row && onDeleteKey) {
            e.preventDefault();
            onDeleteKey(row.entry);
          }
          return;
        }
      }
    },
    [
      rows,
      activeIndex,
      viewportHeight,
      expanded,
      onSelect,
      onToggleExpand,
      onOpen,
      onToggleReviewed,
      onRenameKey,
      onDeleteKey,
      scrollToIndex,
    ]
  );

  const totalColumnsWidth = useMemo(
    () => columns.reduce((sum, c) => sum + c.state.width, 0) + ACTIONS_COL_WIDTH,
    [columns]
  );

  const visibleSlice = useMemo(
    () => rows.slice(range.start, range.end),
    [rows, range.start, range.end]
  );

  const domScrollTop = virtualToDomScrollTop(clampedTop, scrollMetrics);
  const gutterWidthPx = statusLabelMode === "icon-text" ? 112 : 52;

  const getSortBadge = (colId: ColumnId, side: "left" | "right") => {
    const idx = sortState.keys.findIndex(
      (k) => k.columnId === colId && (k.side === undefined || k.side === side)
    );
    if (idx < 0) return null;
    return {
      direction: sortState.keys[idx].direction,
      priority: sortState.keys.length > 1 ? idx + 1 : null,
    };
  };

  const renderPane = (side: "left" | "right") => {
    const bodyRef = side === "left" ? leftBodyRef : rightBodyRef;
    const headerRef = side === "left" ? leftHeaderRef : rightHeaderRef;
    const showCaptureTime =
      snapshotCaptureTime !== undefined && snapshotCaptureTime[side] !== undefined;
    const sideCaptureTimeMs = showCaptureTime ? snapshotCaptureTime[side] : null;
    const paneTotalWidth = totalColumnsWidth + (showCaptureTime ? CAPTURE_TIME_COL_WIDTH : 0);

    return (
      <div
        data-testid={`folder-pane-${side}`}
        className={clsx(
          "flex min-w-0 min-h-0 flex-col",
          side === "left" ? "diff-pane-left" : "diff-pane-right"
        )}
      >
        {/* Synchronized horizontal header */}
        <div
          ref={headerRef}
          className="h-8 shrink-0 overflow-hidden border-b border-bc-border bg-bc-panel/95 select-none"
        >
          <div
            className="flex h-full items-center"
            style={{ width: paneTotalWidth, minWidth: "100%" }}
          >
            {columns.map((col, colIdx) => {
              const isName = col.def.id === "name";
              const sortInfo = getSortBadge(col.def.id, side);
              const isFlexGrow = isName && columns.length <= 4;
              return (
                <div
                  key={col.def.id}
                  data-testid={`folder-col-header-${side}-${col.def.id}`}
                  style={{
                    width: col.state.width,
                    minWidth: col.def.minWidth,
                    ...(isFlexGrow ? { flex: "1 0 auto" } : { flex: "0 0 auto" }),
                  }}
                  className={clsx(
                    "relative flex h-full items-center px-2",
                    isName &&
                      "sticky left-0 z-20 border-r border-bc-border/60 bg-bc-panel/95",
                    colIdx > 0 && "border-r border-bc-border/30"
                  )}
                >
                  <button
                    type="button"
                    disabled={!col.def.sortable}
                    data-testid={`folder-sort-btn-${side}-${col.def.id}`}
                    onClick={(e) => onSortClick(col.def.id, side, e.shiftKey)}
                    title={`Sort by ${col.def.label} (Shift+click for multi-key sort)`}
                    className={clsx(
                      "flex w-full items-center gap-1 rounded px-0.5 py-0.5 text-xs font-medium text-bc-text-muted hover:text-bc-text",
                      col.def.align === "right" && "justify-end",
                      col.def.align === "center" && "justify-center"
                    )}
                  >
                    <span className="truncate">{col.def.label}</span>
                    {sortInfo && (
                      <span
                        data-testid={`folder-sort-indicator-${side}-${col.def.id}`}
                        className="inline-flex shrink-0 items-center gap-0.5 text-bc-blue"
                      >
                        <span>{sortInfo.direction === "asc" ? "↑" : "↓"}</span>
                        {sortInfo.priority !== null && (
                          <span
                            data-testid={`folder-sort-priority-${side}-${col.def.id}`}
                            className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-bc-blue/15 font-mono text-[9px] font-bold"
                          >
                            {sortInfo.priority}
                          </span>
                        )}
                      </span>
                    )}
                  </button>
                  {/* Column resize handle (drag to resize, double-click to auto-fit) */}
                  <div
                    role="separator"
                    aria-orientation="vertical"
                    aria-label={`Resize ${col.def.label} column`}
                    data-testid={`folder-col-resize-${side}-${col.def.id}`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      resizeDragRef.current = {
                        colId: col.def.id,
                        startX: e.clientX,
                        startWidth: col.state.width,
                      };
                    }}
                    onDoubleClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onAutoFitColumn(col.def.id, side, visibleSlice);
                    }}
                    title="Drag to resize; double-click to auto-fit"
                    className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-bc-blue/40"
                  />
                </div>
              );
            })}
            {showCaptureTime && (
              <div
                data-testid={`folder-capture-time-col-${side}`}
                style={{ width: CAPTURE_TIME_COL_WIDTH, flex: "0 0 auto" }}
                className="flex h-full items-center justify-end border-r border-bc-border/30 px-2 text-xs font-medium text-bc-text-muted select-none"
                title="Snapshot capture timestamp"
              >
                <span className="truncate">Capture time</span>
              </div>
            )}
            <div style={{ width: ACTIONS_COL_WIDTH }} className="shrink-0" />
          </div>
        </div>

        {/* Inline New Folder input bar when creating a directory on this side */}
        {inlineEdit?.mode === "mkdir" && inlineEdit.side === side && (
          <div
            data-testid="folder-inline-mkdir"
            className="flex items-center gap-2 border-b border-bc-blue/40 bg-bc-blue/10 px-3 py-1.5 text-xs"
          >
            <span className="shrink-0 font-medium text-bc-text">
              New folder{inlineEdit.targetPath ? ` in ${inlineEdit.targetPath}` : ""}:
            </span>
            <input
              type="text"
              autoFocus
              value={inlineDraft}
              onChange={(e) => setInlineDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  onCommitInlineEdit?.(inlineDraft);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  onCancelInlineEdit?.();
                }
              }}
              placeholder="Folder name"
              data-testid="folder-inline-mkdir-input"
              className="min-w-0 flex-1 rounded border border-bc-blue bg-bc-bg px-2 py-0.5 font-mono text-xs text-bc-text outline-none"
            />
            <button
              type="button"
              data-testid="folder-inline-mkdir-confirm"
              onClick={() => onCommitInlineEdit?.(inlineDraft)}
              className="btn-primary rounded px-2 py-0.5 text-xs font-medium text-white"
            >
              Create
            </button>
            <button
              type="button"
              onClick={() => onCancelInlineEdit?.()}
              className="toolbar-btn rounded border border-bc-border px-2 py-0.5 text-xs"
            >
              Cancel
            </button>
            {inlineEdit.error && (
              <span data-testid="folder-inline-error" className="text-bc-diff">
                {inlineEdit.error}
              </span>
            )}
          </div>
        )}

        {/* Virtualized scroll viewport */}
        <div
          ref={bodyRef}
          role={side === "left" ? "tree" : "presentation"}
          aria-label={side === "left" ? "Folder comparison tree" : undefined}
          tabIndex={side === "left" ? 0 : -1}
          onKeyDown={handleKeyDown}
          onScroll={(e) => handlePaneScroll(side, e.currentTarget)}
          onDragOver={(e) => {
            if (!writable || !onDropEntry) return;
            if (e.dataTransfer.types.includes("application/x-diverge-entry")) {
              e.preventDefault();
              e.dataTransfer.dropEffect = e.shiftKey ? "move" : "copy";
              if (dragOverSide !== side) setDragOverSide(side);
            }
          }}
          onDragLeave={() => {
            if (dragOverSide === side) setDragOverSide(null);
          }}
          onDrop={(e) => {
            setDragOverSide(null);
            if (!writable || !onDropEntry) return;
            const raw = e.dataTransfer.getData("application/x-diverge-entry");
            if (!raw) return;
            e.preventDefault();
            try {
              const parsed = JSON.parse(raw) as { fromSide: "left" | "right"; relPath: string };
              if (parsed.fromSide && parsed.relPath && parsed.fromSide !== side) {
                onDropEntry({
                  fromSide: parsed.fromSide,
                  toSide: side,
                  relPath: parsed.relPath,
                  move: e.shiftKey,
                });
              }
            } catch {
              // Malformed drag payload: ignore.
            }
          }}
          data-testid={`folder-scroll-${side}`}
          className={clsx(
            "relative flex-1 overflow-auto outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-bc-blue",
            dragOverSide === side && "ring-2 ring-inset ring-bc-blue/60 bg-bc-blue/5"
          )}
        >
          {rows.length === 0 ? (
            <div className="px-3 py-8 text-center text-bc-text-muted">No items to display</div>
          ) : (
            <div
              style={{
                position: "relative",
                height: scrollMetrics.domHeight,
                width: paneTotalWidth,
                minWidth: "100%",
              }}
            >
              {visibleSlice.map((flatRow, offset) => {
                const rowIdx = range.start + offset;
                const { entry, depth, posInSet, setSize, childCount, suppressed, suppressedReason } = flatRow;
                const rowOffset = model.offsetForIndex(rowIdx);
                const domY = scrollMetrics.compressed
                  ? domScrollTop + (rowOffset - clampedTop)
                  : rowOffset;

                const present = isEntryPresentOnSide(entry, side);
                const isSelected = selected === entry.relative_path;
                const isHovered = hovered === entry.relative_path;
                const isExpanded = entry.is_directory && expanded.has(entry.relative_path);
                const isReviewed = reviewed.has(entry.relative_path);
                const ignored = Boolean(entry.is_ignored);
                const isSessionIgnored = Boolean(
                  sessionIgnored &&
                    (sessionIgnored.has(entry.relative_path) ||
                      [...sessionIgnored].some((p) => entry.relative_path.startsWith(p + "/")))
                );
                const isRenamingThisRow =
                  inlineEdit?.mode === "rename" &&
                  inlineEdit.targetPath === entry.relative_path &&
                  inlineEdit.side === side;
                const statusDef = getStatusDefinition(entry.status);
                const copyDir = side === "left" ? "left-to-right" : "right-to-left";
                const sideInfo = side === "left" ? entry.left : entry.right;
                const baseTooltip = formatStatusTooltip(entry);
                const tooltip = suppressedReason
                  ? `${baseTooltip} • Suppressed (${suppressedReason})`
                  : baseTooltip;
                const canSelectRow = !suppressed || allowSelectSuppressed;
                const sideRealPath = side === "left" ? entry.left_path : entry.right_path;
                const sideDisplayName = sideRealPath
                  ? (sideRealPath.split("/").pop() ?? entry.name)
                  : entry.name;

                return (
                  <div
                    key={entry.relative_path}
                    role={side === "left" ? "treeitem" : undefined}
                    aria-expanded={
                      side === "left" && entry.is_directory ? isExpanded : undefined
                    }
                    aria-level={side === "left" ? depth + 1 : undefined}
                    aria-selected={side === "left" ? isSelected : undefined}
                    aria-disabled={suppressed && !allowSelectSuppressed ? true : undefined}
                    aria-posinset={side === "left" ? posInSet : undefined}
                    aria-setsize={side === "left" ? setSize : undefined}
                    data-row={entry.relative_path}
                    data-side={side}
                    data-status={entry.status}
                    data-reviewed={isReviewed ? "true" : undefined}
                    data-session-ignored={isSessionIgnored ? "true" : undefined}
                    draggable={writable && present && !isRenamingThisRow}
                    onDragStart={(e) => {
                      if (!writable || !present || isRenamingThisRow) return;
                      e.dataTransfer.setData(
                        "application/x-diverge-entry",
                        JSON.stringify({ fromSide: side, relPath: entry.relative_path })
                      );
                      e.dataTransfer.effectAllowed = "copyMove";
                    }}
                    data-suppressed={suppressed ? "true" : undefined}
                    data-ambiguous={entry.ambiguous ? "true" : undefined}
                    data-aligned={entry.alignment ? "true" : undefined}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      height: FOLDER_ROW_HEIGHT,
                      transform: `translate3d(0, ${domY}px, 0)`,
                    }}
                    className={clsx(
                      "tree-row flex items-center border-b border-bc-border/30",
                      canSelectRow ? "cursor-pointer" : "cursor-default",
                      isSelected
                        ? "bg-bc-selected-bg ring-1 ring-inset ring-bc-blue/40"
                        : suppressed
                          ? "bg-teal-500/[0.06] text-teal-700 dark:text-teal-300 opacity-60"
                          : isHovered
                            ? "bg-bc-text/[0.05]"
                            : statusDef.rowTintClass,
                      !suppressed && (ignored || isSessionIgnored) && present && "opacity-60"
                    )}
                    onClick={() => {
                      if (canSelectRow) onSelect(entry.relative_path);
                    }}
                    onDoubleClick={() => {
                      if (entry.is_directory) {
                        onToggleExpand(entry.relative_path);
                      } else if (canSelectRow) {
                        onOpen(entry);
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      onContextMenu(e.clientX, e.clientY, entry);
                    }}
                    onMouseEnter={() => setHovered(entry.relative_path)}
                    onMouseLeave={() => setHovered(null)}
                    title={tooltip}
                  >
                    {columns.map((col) => {
                      const isName = col.def.id === "name";
                      const isFlexGrow = isName && columns.length <= 4;

                      if (isName) {
                        return (
                          <div
                            key="name"
                            data-col="name"
                            style={{
                              width: col.state.width,
                              minWidth: col.def.minWidth,
                              paddingLeft: 8 + depth * 18,
                              ...(isFlexGrow ? { flex: "1 0 auto" } : { flex: "0 0 auto" }),
                            }}
                            className={clsx(
                              "sticky left-0 z-10 flex h-full items-center gap-1.5 overflow-hidden border-r border-bc-border/40 pr-2",
                              isSelected
                                ? "bg-bc-selected-bg"
                                : "bg-bc-bg"
                            )}
                          >
                            {entry.is_directory ? (
                              <button
                                type="button"
                                tabIndex={-1}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onToggleExpand(entry.relative_path);
                                }}
                                className="shrink-0 rounded p-0.5 text-bc-text-muted hover:bg-bc-border/50 hover:text-bc-text"
                                title={isExpanded ? "Collapse" : "Expand"}
                                aria-label={
                                  isExpanded ? `Collapse ${entry.name}` : `Expand ${entry.name}`
                                }
                              >
                                {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                              </button>
                            ) : (
                              <span className="w-[18px] shrink-0" />
                            )}
                            {isRenamingThisRow ? (
                              <span
                                className="inline-flex min-w-0 flex-1 items-center gap-1"
                                onClick={(e) => e.stopPropagation()}
                                onDoubleClick={(e) => e.stopPropagation()}
                              >
                                <input
                                  type="text"
                                  autoFocus
                                  value={inlineDraft}
                                  onChange={(e) => setInlineDraft(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter") {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      onCommitInlineEdit?.(inlineDraft);
                                    } else if (e.key === "Escape") {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      onCancelInlineEdit?.();
                                    }
                                  }}
                                  onBlur={() => {
                                    // Keep input open if an inline validation error is visible.
                                    if (!inlineEdit?.error) onCancelInlineEdit?.();
                                  }}
                                  data-testid="folder-inline-rename-input"
                                  aria-label={`Rename ${entry.name}`}
                                  className="min-w-0 flex-1 rounded border border-bc-blue bg-bc-bg px-1.5 py-0 font-mono text-xs text-bc-text outline-none"
                                />
                                {inlineEdit?.error && (
                                  <span
                                    data-testid="folder-inline-error"
                                    className="shrink-0 text-[10px] text-bc-diff"
                                    title={inlineEdit.error}
                                  >
                                    {inlineEdit.error}
                                  </span>
                                )}
                              </span>
                            ) : (
                              present && (
                                <span
                                  className={clsx(
                                    "inline-flex min-w-0 items-center gap-1 truncate",
                                    entry.is_directory && "font-medium",
                                    (ignored || isSessionIgnored) && "italic text-bc-text-muted",
                                    isSessionIgnored && "line-through"
                                  )}
                                >
                                  {sideInfo?.kind === "symlink" && (
                                    <Link2
                                      size={12}
                                      className="shrink-0 text-bc-link"
                                      aria-label="Symbolic link"
                                    />
                                  )}
                                  <span className="truncate">{sideDisplayName}</span>
                                  {entry.is_directory && childCount > 0 && (
                                    <span
                                      className="shrink-0 rounded bg-bc-border/60 px-1 py-px font-mono text-[10px] leading-tight text-bc-text-muted tabular-nums"
                                      title={`${childCount} direct item${childCount === 1 ? "" : "s"}`}
                                    >
                                      {childCount}
                                    </span>
                                  )}
                                </span>
                              )
                            )}
                            {present && entry.alignment && (
                              <span
                                data-testid="folder-aligned-badge"
                                className="inline-flex shrink-0 items-center gap-0.5 rounded border border-bc-blue/30 bg-bc-blue/10 px-1 py-0 text-[10px] leading-3 text-bc-blue"
                                title={`${entry.alignment.explicit ? "Manually aligned" : "Aligned by rule"}: ${entry.alignment.ruleLabel}`}
                              >
                                <Link2 size={9} />
                                aligned
                              </span>
                            )}
                            {present && entry.ambiguous && (
                              <span
                                data-testid="folder-ambiguous-badge"
                                className="shrink-0 rounded border border-amber-500/40 bg-amber-500/15 px-1 py-0 text-[10px] leading-3 font-medium text-amber-800 dark:text-amber-200"
                                title={`Ambiguous basename "${entry.collision_group ?? entry.name}" — align manually or pair by path suffix`}
                              >
                                ambiguous
                              </span>
                            )}
                            {present && suppressed && suppressedReason && side === "left" && (
                              <span
                                data-testid="folder-suppressed-reason"
                                className="shrink-0 rounded border border-teal-500/40 bg-teal-500/10 px-1 py-0 text-[10px] leading-3 text-teal-700 dark:text-teal-300"
                                title={suppressedReason}
                              >
                                {suppressedReason}
                              </span>
                            )}
                            {present && ignored && (
                              <span
                                className="flex shrink-0 items-center gap-0.5 rounded border border-bc-border bg-bc-panel px-1 py-0 text-[10px] leading-3 text-bc-text-muted"
                                title="Matched .gitignore"
                              >
                                <GitBranch size={10} />
                                gitignored
                              </span>
                            )}
                            {present && isSessionIgnored && (
                              <span
                                data-testid={`folder-session-ignored-badge-${entry.relative_path}`}
                                className="flex shrink-0 items-center gap-0.5 rounded border border-amber-500/40 bg-amber-500/10 px-1 py-0 text-[10px] leading-3 text-amber-700 dark:text-amber-300"
                                title="Marked ignored in this session (not .gitignore)"
                              >
                                ignored (session)
                              </span>
                            )}
                          </div>
                        );
                      }

                      // Absent orphan side renders completely blank cells (no "—" noise, preserves E2E invariant).
                      if (!present) {
                        return (
                          <div
                            key={col.def.id}
                            data-col={col.def.id}
                            style={{ width: col.state.width, flex: "0 0 auto" }}
                            className="h-full px-2"
                          />
                        );
                      }

                      if (col.def.id === "status") {
                        const badge = getContentMethodBadge(entry);
                        return (
                          <div
                            key="status"
                            data-col="status"
                            style={{ width: col.state.width, flex: "0 0 auto" }}
                            className="flex h-full items-center justify-center overflow-hidden px-1.5"
                          >
                            <StatusIcon
                              status={entry.status}
                              size={13}
                              showLabel
                              methodBadge={badge}
                              title={tooltip}
                            />
                          </div>
                        );
                      }

                      const rawVal = col.def.accessor(entry, side);
                      const formatted = col.def.format(rawVal, entry, side);

                      return (
                        <div
                          key={col.def.id}
                          data-col={col.def.id}
                          style={{ width: col.state.width, flex: "0 0 auto" }}
                          className={clsx(
                            "flex h-full items-center overflow-hidden px-2 text-xs text-bc-text-muted",
                            col.def.align === "right" && "justify-end text-right",
                            col.def.align === "center" && "justify-center text-center",
                            col.def.numeric && "font-mono tabular-nums",
                            entry.is_directory && col.def.id === "size" && formatted === "empty" && "italic"
                          )}
                          title={formatted || undefined}
                        >
                          <span className="truncate">{formatted}</span>
                        </div>
                      );
                    })}

                    {showCaptureTime && (
                      <div
                        style={{ width: CAPTURE_TIME_COL_WIDTH, flex: "0 0 auto" }}
                        className="flex h-full items-center justify-end overflow-hidden border-r border-bc-border/20 px-2 text-xs text-bc-text-muted tabular-nums"
                      >
                        <span className="truncate">
                          {present && sideCaptureTimeMs !== null && sideCaptureTimeMs !== undefined
                            ? formatTimestamp(sideCaptureTimeMs)
                            : ""}
                        </span>
                      </div>
                    )}

                    {/* Row inline action buttons (copy / delete / reviewed) */}
                    <div
                      style={{ width: ACTIONS_COL_WIDTH }}
                      className="flex h-full shrink-0 items-center justify-center gap-0.5 pr-1"
                    >
                      {present && (isHovered || isReviewed) && side === "left" && (
                        <button
                          type="button"
                          tabIndex={-1}
                          data-testid={`folder-review-toggle-${entry.relative_path}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleReviewed(entry.relative_path);
                          }}
                          title={isReviewed ? "Mark unreviewed (R)" : "Mark reviewed (R)"}
                          aria-label={isReviewed ? `Unmark ${entry.name} reviewed` : `Mark ${entry.name} reviewed`}
                          className={clsx(
                            "toolbar-btn rounded p-0.5",
                            isReviewed ? "text-bc-equal" : "text-bc-text-muted hover:text-bc-text"
                          )}
                        >
                          <Check size={12} />
                        </button>
                      )}
                      {isHovered && writable && present && canSelectRow && (
                        <>
                          {!entry.is_directory && (
                            <button
                              type="button"
                              tabIndex={-1}
                              onClick={(e) => {
                                e.stopPropagation();
                                onCopy(entry, copyDir);
                              }}
                              className="toolbar-btn rounded p-0.5 text-bc-text-muted hover:text-bc-text"
                              title={side === "left" ? "Copy to right" : "Copy to left"}
                            >
                              {side === "left" ? <ArrowRight size={12} /> : <ArrowLeft size={12} />}
                            </button>
                          )}
                          <button
                            type="button"
                            tabIndex={-1}
                            onClick={(e) => {
                              e.stopPropagation();
                              onDelete(side, entry);
                            }}
                            className="toolbar-btn rounded p-0.5 text-bc-text-muted hover:text-bc-diff"
                            title={side === "left" ? "Delete left" : "Delete right"}
                          >
                            <Trash2 size={12} />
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
    );
  };

  return (
    <div
      ref={wrapRef}
      data-testid="folder-panes-container"
      data-effective-layout={layoutPreset}
      style={
        {
          "--left-pane-grow": String(Math.round(splitRatio * 1000) / 10),
          "--right-pane-grow": String(Math.round((1 - splitRatio) * 1000) / 10),
        } as React.CSSProperties
      }
      className={clsx("flex h-full text-sm", isOverUnder ? "flex-col" : "flex-row")}
    >
      {renderPane("left")}
      {isOverUnder ? (
        <Splitter
          orientation="horizontal"
          value={splitRatio}
          unit="ratio"
          min={SPLIT_RATIO_MIN}
          max={SPLIT_RATIO_MAX}
          defaultValue={SPLIT_RATIO_DEFAULT}
          containerRef={wrapRef}
          label="Resize top and bottom folder comparison panes"
          testId="folder-pane-splitter"
          onChange={(nextRatio) => {
            const el = wrapRef.current;
            if (el) {
              el.style.setProperty("--left-pane-grow", String(nextRatio * 100));
              el.style.setProperty("--right-pane-grow", String((1 - nextRatio) * 100));
            }
            onSplitChange(nextRatio);
          }}
          onCommit={onSplitCommit}
          onReset={onSplitReset}
        />
      ) : (
        <>
          <div
            style={{ width: gutterWidthPx }}
            data-testid="folder-status-gutter"
            className="flex shrink-0 flex-col border-l border-r border-bc-border/60"
          >
            <button
              type="button"
              onClick={(e) => onSortClick("status", "left", e.shiftKey)}
              className="flex h-8 shrink-0 items-center justify-center gap-0.5 border-b border-bc-border bg-bc-panel/95 text-xs text-bc-text-muted hover:text-bc-text"
              title="Sort by comparison status (Shift+click for multi-key sort)"
              aria-label="Sort by comparison status"
            >
              <ArrowLeftRight size={13} />
              {(() => {
                const s = getSortBadge("status", "left");
                if (!s) return null;
                return (
                  <span className="text-[10px] font-bold text-bc-blue">
                    {s.direction === "asc" ? "↑" : "↓"}
                  </span>
                );
              })()}
            </button>
            <div
              ref={gutterBodyRef}
              onScroll={(e) => handlePaneScroll("gutter", e.currentTarget)}
              className="relative flex-1 overflow-hidden"
            >
              <div style={{ position: "relative", height: scrollMetrics.domHeight, width: "100%" }}>
                {visibleSlice.map((flatRow, offset) => {
                  const rowIdx = range.start + offset;
                  const { entry, suppressed, suppressedReason } = flatRow;
                  const rowOffset = model.offsetForIndex(rowIdx);
                  const domY = scrollMetrics.compressed
                    ? domScrollTop + (rowOffset - clampedTop)
                    : rowOffset;
                  const isSelected = selected === entry.relative_path;
                  const isHovered = hovered === entry.relative_path;
                  const canSelectRow = !suppressed || allowSelectSuppressed;
                  const baseTooltip = formatStatusTooltip(entry);
                  const tooltip = suppressedReason
                    ? `${baseTooltip} • Suppressed (${suppressedReason})`
                    : baseTooltip;
                  const badge = getContentMethodBadge(entry);
                  const statusDef = getStatusDefinition(entry.status);

                  return (
                    <div
                      key={entry.relative_path}
                      data-gutter-row={entry.relative_path}
                      data-suppressed={suppressed ? "true" : undefined}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        right: 0,
                        height: FOLDER_ROW_HEIGHT,
                        transform: `translate3d(0, ${domY}px, 0)`,
                      }}
                      className={clsx(
                        "flex items-center justify-center border-b border-bc-border/30 px-1",
                        canSelectRow ? "cursor-pointer" : "cursor-default",
                        isSelected
                          ? "bg-bc-selected-bg ring-1 ring-inset ring-bc-blue/40"
                          : suppressed
                            ? "bg-teal-500/[0.06] opacity-60"
                            : isHovered
                              ? "bg-bc-text/[0.05]"
                              : statusDef.rowTintClass
                      )}
                      onClick={() => {
                        if (canSelectRow) onSelect(entry.relative_path);
                      }}
                      onDoubleClick={() => {
                        if (entry.is_directory) onToggleExpand(entry.relative_path);
                        else if (canSelectRow) onOpen(entry);
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        onContextMenu(e.clientX, e.clientY, entry);
                      }}
                      onMouseEnter={() => setHovered(entry.relative_path)}
                      onMouseLeave={() => setHovered(null)}
                    >
                      <StatusIcon
                        status={entry.status}
                        size={14}
                        showLabel={statusLabelMode === "icon-text"}
                        methodBadge={badge}
                        title={tooltip}
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
          <Splitter
            orientation="vertical"
            value={splitRatio}
            unit="ratio"
            min={SPLIT_RATIO_MIN}
            max={SPLIT_RATIO_MAX}
            defaultValue={SPLIT_RATIO_DEFAULT}
            containerRef={wrapRef}
            fixedChromePx={gutterWidthPx}
            label="Resize left and right folder comparison panes"
            testId="folder-pane-splitter"
            onChange={(nextRatio) => {
              const el = wrapRef.current;
              if (el) {
                el.style.setProperty("--left-pane-grow", String(nextRatio * 100));
                el.style.setProperty("--right-pane-grow", String((1 - nextRatio) * 100));
              }
              onSplitChange(nextRatio);
            }}
            onCommit={onSplitCommit}
            onReset={onSplitReset}
          />
        </>
      )}
      {renderPane("right")}
    </div>
  );
}
