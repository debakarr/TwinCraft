import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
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
  findTypeAheadMatchIndex,
  resolveTreeKeyAction,
  TypeAheadBuffer,
} from "@/lib/folder/keyboard";
import {
  applyRightClickSelection,
  applySelectionClick,
  clearSelection,
  collapseNestedEntries,
  invertVisibleSelection,
  moveSelectionCursor,
  selectAllVisible,
  toggleSelectionAtCursor,
  type FolderSelection,
  type SelectionStats,
} from "@/lib/folder/selection";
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
const AUTO_EXPAND_HOVER_MS = 600;

export type FolderFocusedPane = "left" | "right" | "gutter" | null;

export interface FolderVirtualTreeHandle {
  scrollToIndex(index: number, align?: "start" | "center" | "nearest"): void;
  scrollToPath(path: string, align?: "start" | "center" | "nearest"): void;
  scrollToOffset(offset: number): void;
  getScrollTop(): number;
  getVisibleRange(): { start: number; end: number };
  focusPane(side: "left" | "right"): void;
}

export interface InlineTreeEdit {
  mode: "rename" | "mkdir";
  /** Relative path of the row being renamed, or parent directory path ("" for root) when creating a folder. */
  targetPath: string;
  side: "left" | "right";
  initialName: string;
  error?: string | null;
}

export interface FolderDropPayload {
  fromSide: "left" | "right";
  toSide: "left" | "right";
  relPaths: string[];
  targetDir: string;
  move: boolean;
  createLink?: boolean;
}

export interface FolderVirtualTreeProps {
  ref?: React.Ref<FolderVirtualTreeHandle>;
  rows: readonly FolderFlatRow[];
  visibleKeys: readonly string[];
  pathToIndex: ReadonlyMap<string, number>;
  entryByPath: ReadonlyMap<string, FolderEntry>;
  columns: readonly ResolvedColumn[];
  sortState: FolderSortState;
  expanded: ReadonlySet<string>;
  selection: FolderSelection;
  selectionStats?: SelectionStats;
  focusedPane: FolderFocusedPane;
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
  pathBarLeft?: ReactNode;
  pathBarRight?: ReactNode;
  locale?: string;
  onSelectionChange: (next: FolderSelection) => void;
  onFocusPane: (pane: Exclude<FolderFocusedPane, null>) => void;
  onToggleExpand: (path: string) => void;
  onOpen: (entry: FolderEntry, opts?: { compareSubfolder?: boolean }) => void;
  onCopy: (entry: FolderEntry, dir: "left-to-right" | "right-to-left") => void;
  onDelete: (side: "left" | "right", entry: FolderEntry) => void;
  onContextMenu: (x: number, y: number, entry: FolderEntry, side: "left" | "right") => void;
  onToggleReviewed: (path: string) => void;
  onRenameKey?: (entry: FolderEntry, side: "left" | "right") => void;
  onDeleteKey?: (side: "left" | "right") => void;
  onCopyBuffer?: (side: "left" | "right") => void;
  onCutBuffer?: (side: "left" | "right") => void;
  onPasteBuffer?: (side: "left" | "right") => void;
  onFocusAddressBar?: (side: "left" | "right") => void;
  onNavigateUp?: (side: "left" | "right") => void;
  onPaneBack?: (side: "left" | "right") => void;
  onPaneForward?: (side: "left" | "right") => void;
  onGoToFolder?: (side: "left" | "right") => void;
  onCommitInlineEdit?: (name: string) => void;
  onCancelInlineEdit?: () => void;
  onDropEntries?: (payload: FolderDropPayload) => void;
  /** Shown instead of the rows when there is nothing to list. */
  emptyState?: React.ReactNode;
  onSortClick: (columnId: ColumnId, side: "left" | "right", shiftKey: boolean) => void;
  onResizeColumn: (columnId: ColumnId, width: number) => void;
  onAutoFitColumn: (columnId: ColumnId, side: "left" | "right", visibleRows: readonly FolderFlatRow[]) => void;
  onScrollTopChange?: (scrollTop: number) => void;
  onSplitChange: (ratio: number) => void;
  onSplitCommit: (ratio: number) => void;
  onSplitReset: () => void;
}

interface ActiveInternalDrag {
  fromSide: "left" | "right";
  relPaths: string[];
}

interface DropIndicatorState {
  side: "left" | "right";
  targetDir: string;
  valid: boolean;
}

interface FolderSideRowProps {
  flatRow: FolderFlatRow;
  rowIdx: number;
  domY: number;
  side: "left" | "right";
  columns: readonly ResolvedColumn[];
  isSelected: boolean;
  isCursor: boolean;
  isHovered: boolean;
  isExpanded: boolean;
  isReviewed: boolean;
  isSessionIgnored: boolean;
  isRenamingThisRow: boolean;
  isDropTarget: boolean;
  isInvalidDropTarget: boolean;
  rovingTabIndex: number;
  inlineDraft: string;
  inlineError: string | null | undefined;
  writable: boolean;
  allowSelectSuppressed: boolean;
  showCaptureTime: boolean;
  sideCaptureTimeMs: number | null | undefined;
  onInlineDraftChange: (v: string) => void;
  onCommitInlineEdit?: (name: string) => void;
  onCancelInlineEdit?: () => void;
  onRowClick: (rowIdx: number, flatRow: FolderFlatRow, side: "left" | "right", mod: boolean, shift: boolean) => void;
  onRowDoubleClick: (flatRow: FolderFlatRow) => void;
  onRowContextMenu: (x: number, y: number, flatRow: FolderFlatRow, side: "left" | "right") => void;
  onRowHover: (relPath: string | null) => void;
  onToggleExpand: (path: string) => void;
  onToggleReviewed: (path: string) => void;
  onCopy: (entry: FolderEntry, dir: "left-to-right" | "right-to-left") => void;
  onDelete: (side: "left" | "right", entry: FolderEntry) => void;
  onRowDragStart: (e: React.DragEvent<HTMLDivElement>, entry: FolderEntry, side: "left" | "right") => void;
  onRowDragOver: (e: React.DragEvent<HTMLDivElement>, entry: FolderEntry, side: "left" | "right") => void;
  onRowDrop: (e: React.DragEvent<HTMLDivElement>, entry: FolderEntry, side: "left" | "right") => void;
  onRowDragEnd: () => void;
}

const FolderSideRow = memo(function FolderSideRow({
  flatRow,
  rowIdx,
  domY,
  side,
  columns,
  isSelected,
  isCursor,
  isHovered,
  isExpanded,
  isReviewed,
  isSessionIgnored,
  isRenamingThisRow,
  isDropTarget,
  isInvalidDropTarget,
  rovingTabIndex,
  inlineDraft,
  inlineError,
  writable,
  allowSelectSuppressed,
  showCaptureTime,
  sideCaptureTimeMs,
  onInlineDraftChange,
  onCommitInlineEdit,
  onCancelInlineEdit,
  onRowClick,
  onRowDoubleClick,
  onRowContextMenu,
  onRowHover,
  onToggleExpand,
  onToggleReviewed,
  onCopy,
  onDelete,
  onRowDragStart,
  onRowDragOver,
  onRowDrop,
  onRowDragEnd,
}: FolderSideRowProps) {
  const { entry, depth, posInSet, setSize, childCount, suppressed, suppressedReason } = flatRow;
  const present = isEntryPresentOnSide(entry, side);
  const ignored = Boolean(entry.is_ignored);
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
      id={side === "left" ? `folder-tree-row-${rowIdx}` : undefined}
      role={side === "left" ? "treeitem" : undefined}
      tabIndex={side === "left" ? rovingTabIndex : undefined}
      aria-expanded={side === "left" && entry.is_directory ? isExpanded : undefined}
      aria-level={side === "left" ? depth + 1 : undefined}
      aria-selected={side === "left" ? isSelected : undefined}
      aria-disabled={suppressed && !allowSelectSuppressed ? true : undefined}
      aria-posinset={side === "left" ? posInSet : undefined}
      aria-setsize={side === "left" ? setSize : undefined}
      data-row={entry.relative_path}
      data-side={side}
      data-status={entry.status}
      data-selected={isSelected ? "true" : undefined}
      data-cursor={isCursor ? "true" : undefined}
      data-reviewed={isReviewed ? "true" : undefined}
      data-session-ignored={isSessionIgnored ? "true" : undefined}
      data-drop-folder={entry.is_directory ? entry.relative_path : undefined}
      data-drop-target={isDropTarget ? "true" : undefined}
      data-drop-invalid={isInvalidDropTarget ? "true" : undefined}
      draggable={writable && present && !isRenamingThisRow}
      onDragStart={(e) => onRowDragStart(e, entry, side)}
      onDragOver={(e) => onRowDragOver(e, entry, side)}
      onDrop={(e) => onRowDrop(e, entry, side)}
      onDragEnd={onRowDragEnd}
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
        "tree-row flex items-center border-b border-tc-border/30 outline-none",
        canSelectRow ? "cursor-pointer" : "cursor-default",
        isDropTarget && "bg-tc-blue/15 ring-2 ring-inset ring-tc-blue",
        isInvalidDropTarget && "bg-tc-diff/10 ring-2 ring-inset ring-tc-diff",
        !isDropTarget &&
          !isInvalidDropTarget &&
          (isSelected
            ? "bg-tc-selected-bg border-l-2 border-l-tc-blue ring-1 ring-inset ring-tc-blue/40"
            : isCursor
              ? "ring-1 ring-inset ring-tc-text/45"
              : suppressed
                ? "bg-teal-500/[0.06] text-teal-700 dark:text-teal-300 opacity-60"
                : isHovered
                  ? "bg-tc-text/[0.05]"
                  : statusDef.rowTintClass),
        isSelected && isCursor && "ring-2 ring-inset ring-tc-blue/70",
        !suppressed && (ignored || isSessionIgnored) && present && "opacity-60"
      )}
      onMouseDown={(e) => {
        if (e.shiftKey) e.preventDefault();
      }}
      onClick={(e) => {
        if (canSelectRow) {
          onRowClick(rowIdx, flatRow, side, e.metaKey || e.ctrlKey, e.shiftKey);
        }
      }}
      onDoubleClick={() => onRowDoubleClick(flatRow)}
      onContextMenu={(e) => {
        e.preventDefault();
        onRowContextMenu(e.clientX, e.clientY, flatRow, side);
      }}
      onMouseEnter={() => onRowHover(entry.relative_path)}
      onMouseLeave={() => onRowHover(null)}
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
                "sticky left-0 z-10 flex h-full items-center gap-1.5 overflow-hidden border-r border-tc-border/40 pr-2",
                isSelected ? "bg-tc-selected-bg" : "bg-tc-bg"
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
                  className="shrink-0 rounded p-0.5 text-tc-text-muted hover:bg-tc-border/50 hover:text-tc-text"
                  title={isExpanded ? "Collapse" : "Expand"}
                  aria-label={isExpanded ? `Collapse ${entry.name}` : `Expand ${entry.name}`}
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
                    onChange={(e) => onInlineDraftChange(e.target.value)}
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
                      if (!inlineError) onCancelInlineEdit?.();
                    }}
                    data-testid="folder-inline-rename-input"
                    aria-label={`Rename ${entry.name}`}
                    className="min-w-0 flex-1 rounded border border-tc-blue bg-tc-bg px-1.5 py-0 font-mono text-xs text-tc-text outline-none"
                  />
                  {inlineError && (
                    <span
                      data-testid="folder-inline-error"
                      className="shrink-0 text-[10px] text-tc-diff"
                      title={inlineError}
                    >
                      {inlineError}
                    </span>
                  )}
                </span>
              ) : (
                present && (
                  <span
                    className={clsx(
                      "inline-flex min-w-0 items-center gap-1 truncate",
                      entry.is_directory && "font-medium",
                      (ignored || isSessionIgnored) && "italic text-tc-text-muted",
                      isSessionIgnored && "line-through"
                    )}
                  >
                    {sideInfo?.kind === "symlink" && (
                      <Link2 size={12} className="shrink-0 text-tc-link" aria-label="Symbolic link" />
                    )}
                    <span className="truncate">{sideDisplayName}</span>
                    {entry.is_directory && childCount > 0 && (
                      <span
                        className="shrink-0 rounded bg-tc-border/60 px-1 py-px font-mono text-[10px] leading-tight text-tc-text-muted tabular-nums"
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
                  className="inline-flex shrink-0 items-center gap-0.5 rounded border border-tc-blue/30 bg-tc-blue/10 px-1 py-0 text-[10px] leading-3 text-tc-blue"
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
                  className="flex shrink-0 items-center gap-0.5 rounded border border-tc-border bg-tc-panel px-1 py-0 text-[10px] leading-3 text-tc-text-muted"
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
              "flex h-full items-center overflow-hidden px-2 text-xs text-tc-text-muted",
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
          className="flex h-full items-center justify-end overflow-hidden border-r border-tc-border/20 px-2 text-xs text-tc-text-muted tabular-nums"
        >
          <span className="truncate">
            {present && sideCaptureTimeMs !== null && sideCaptureTimeMs !== undefined
              ? formatTimestamp(sideCaptureTimeMs)
              : ""}
          </span>
        </div>
      )}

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
            title={isReviewed ? "Mark unreviewed" : "Mark reviewed"}
            aria-label={isReviewed ? `Unmark ${entry.name} reviewed` : `Mark ${entry.name} reviewed`}
            className={clsx(
              "toolbar-btn rounded p-0.5",
              isReviewed ? "text-tc-equal" : "text-tc-text-muted hover:text-tc-text"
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
                className="toolbar-btn rounded p-0.5 text-tc-text-muted hover:text-tc-text"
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
              className="toolbar-btn rounded p-0.5 text-tc-text-muted hover:text-tc-diff"
              title={side === "left" ? "Delete left" : "Delete right"}
            >
              <Trash2 size={12} />
            </button>
          </>
        )}
      </div>
    </div>
  );
});

interface FolderGutterRowProps {
  flatRow: FolderFlatRow;
  rowIdx: number;
  domY: number;
  isSelected: boolean;
  isCursor: boolean;
  isHovered: boolean;
  allowSelectSuppressed: boolean;
  statusLabelMode: StatusLabelMode;
  onRowClick: (rowIdx: number, flatRow: FolderFlatRow, side: "left" | "right", mod: boolean, shift: boolean) => void;
  onRowDoubleClick: (flatRow: FolderFlatRow) => void;
  onRowContextMenu: (x: number, y: number, flatRow: FolderFlatRow, side: "left" | "right") => void;
  onRowHover: (relPath: string | null) => void;
}

const FolderGutterRow = memo(function FolderGutterRow({
  flatRow,
  rowIdx,
  domY,
  isSelected,
  isCursor,
  isHovered,
  allowSelectSuppressed,
  statusLabelMode,
  onRowClick,
  onRowDoubleClick,
  onRowContextMenu,
  onRowHover,
}: FolderGutterRowProps) {
  const { entry, suppressed, suppressedReason } = flatRow;
  const canSelectRow = !suppressed || allowSelectSuppressed;
  const baseTooltip = formatStatusTooltip(entry);
  const tooltip = suppressedReason
    ? `${baseTooltip} • Suppressed (${suppressedReason})`
    : baseTooltip;
  const badge = getContentMethodBadge(entry);
  const statusDef = getStatusDefinition(entry.status);

  return (
    <div
      data-gutter-row={entry.relative_path}
      data-selected={isSelected ? "true" : undefined}
      data-cursor={isCursor ? "true" : undefined}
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
        "flex items-center justify-center border-b border-tc-border/30 px-1",
        canSelectRow ? "cursor-pointer" : "cursor-default",
        isSelected
          ? "bg-tc-selected-bg ring-1 ring-inset ring-tc-blue/50"
          : isCursor
            ? "ring-1 ring-inset ring-tc-text/45"
            : suppressed
              ? "bg-teal-500/[0.06] opacity-60"
              : isHovered
                ? "bg-tc-text/[0.05]"
                : statusDef.rowTintClass,
        isSelected && isCursor && "ring-2 ring-inset ring-tc-blue/75"
      )}
      onMouseDown={(e) => {
        if (e.shiftKey) e.preventDefault();
      }}
      onClick={(e) => {
        if (canSelectRow) {
          onRowClick(rowIdx, flatRow, "left", e.metaKey || e.ctrlKey, e.shiftKey);
        }
      }}
      onDoubleClick={() => onRowDoubleClick(flatRow)}
      onContextMenu={(e) => {
        e.preventDefault();
        onRowContextMenu(e.clientX, e.clientY, flatRow, "left");
      }}
      onMouseEnter={() => onRowHover(entry.relative_path)}
      onMouseLeave={() => onRowHover(null)}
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
});

export function FolderVirtualTree({
  ref,
  rows,
  visibleKeys,
  pathToIndex,
  entryByPath,
  columns,
  sortState,
  expanded,
  selection,
  selectionStats,
  focusedPane,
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
  pathBarLeft,
  pathBarRight,
  locale,
  onSelectionChange,
  onFocusPane,
  onToggleExpand,
  onOpen,
  onCopy,
  onDelete,
  onContextMenu,
  onToggleReviewed,
  onRenameKey,
  onDeleteKey,
  onCopyBuffer,
  onCutBuffer,
  onPasteBuffer,
  onFocusAddressBar,
  onNavigateUp,
  onPaneBack,
  onPaneForward,
  onGoToFolder,
  onCommitInlineEdit,
  onCancelInlineEdit,
  onDropEntries,
  emptyState,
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
  const [dropIndicator, setDropIndicator] = useState<DropIndicatorState | null>(null);
  const [viewportHeight, setViewportHeight] = useState(540);
  const [typeAheadQuery, setTypeAheadQuery] = useState("");

  const activeDragRef = useRef<ActiveInternalDrag | null>(null);
  const autoExpandTimerRef = useRef<{ folder: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const typeAheadRef = useRef(new TypeAheadBuffer());
  const typeAheadClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearAutoExpandTimer = useCallback(() => {
    if (autoExpandTimerRef.current) {
      clearTimeout(autoExpandTimerRef.current.timer);
      autoExpandTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearAutoExpandTimer();
      if (typeAheadClearTimerRef.current) clearTimeout(typeAheadClearTimerRef.current);
    };
  }, [clearAutoExpandTimer]);

  useEffect(() => {
    if (inlineEdit) {
      setInlineDraft(inlineEdit.initialName);
    }
  }, [inlineEdit?.mode, inlineEdit?.targetPath, inlineEdit?.side, inlineEdit?.initialName]);

  const virtualScrollTopRef = useRef(0);
  const [, setScrollTick] = useState(0);
  const syncingRef = useRef(false);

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
        const idx = pathToIndex.get(path) ?? rows.findIndex((r) => r.key === path);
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
      focusPane(side: "left" | "right") {
        const target = side === "left" ? leftBodyRef.current : rightBodyRef.current;
        target?.focus();
      },
    }),
    [rows, pathToIndex, scrollToIndex, applyVirtualTop]
  );

  const handlePaneScroll = useCallback(
    (side: "left" | "right" | "gutter", el: HTMLDivElement) => {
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

  const cursorIndex = useMemo(() => {
    if (!selection.cursor) return -1;
    return pathToIndex.get(selection.cursor) ?? -1;
  }, [selection.cursor, pathToIndex]);

  const rovingIdx = cursorIndex >= 0 ? cursorIndex : rows.length > 0 ? 0 : -1;
  const rovingRowMounted = rovingIdx >= range.start && rovingIdx < range.end;

  const isRowSelectable = useCallback(
    (path: string): boolean => {
      if (allowSelectSuppressed) return true;
      const idx = pathToIndex.get(path);
      if (idx === undefined) return true;
      return !rows[idx]?.suppressed;
    },
    [allowSelectSuppressed, pathToIndex, rows]
  );

  // Keep roving focus synced when a treeitem already holds DOM focus and moves via keyboard.
  useEffect(() => {
    const activeEl = document.activeElement as HTMLElement | null;
    if (!activeEl || !leftBodyRef.current) return;
    if (
      activeEl !== leftBodyRef.current &&
      leftBodyRef.current.contains(activeEl) &&
      activeEl.getAttribute("role") === "treeitem" &&
      rovingIdx >= 0
    ) {
      const nextEl = document.getElementById(`folder-tree-row-${rovingIdx}`);
      if (nextEl && nextEl !== activeEl) {
        nextEl.focus({ preventScroll: true });
      }
    }
  }, [rovingIdx, range.start, range.end]);

  // F6 / Shift+F6 pane focus cycle: left pane <-> gutter <-> right pane <-> status bar.
  const handleF6Cycle = useCallback(
    (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.key !== "F6" || e.ctrlKey || e.metaKey || e.altKey) return false;
      const shellRoot = wrapRef.current?.closest('[data-layout-preset]') as HTMLElement | null;
      const statusEl = shellRoot?.querySelector<HTMLElement>('[data-layout-region="statusBar"]') ?? null;
      const targets: Array<{ el: HTMLElement | null; pane?: Exclude<FolderFocusedPane, null> }> = [
        { el: leftBodyRef.current, pane: "left" as const },
        ...(!isOverUnder ? [{ el: gutterBodyRef.current, pane: "gutter" as const }] : []),
        { el: rightBodyRef.current, pane: "right" as const },
        ...(statusEl && statusEl.offsetParent !== null ? [{ el: statusEl }] : []),
      ].filter((t) => Boolean(t.el));

      if (targets.length === 0) return false;
      e.preventDefault();
      e.stopPropagation();

      const active = document.activeElement as HTMLElement | null;
      const curIdx = targets.findIndex(
        (t) => t.el && active && (t.el === active || t.el.contains(active))
      );
      const dir = e.shiftKey ? -1 : 1;
      const nextIdx =
        curIdx < 0
          ? dir === 1
            ? 0
            : targets.length - 1
          : (curIdx + dir + targets.length) % targets.length;
      const target = targets[nextIdx];
      if (!target.el) return true;

      if (target.pane === "left" && rovingRowMounted && rovingIdx >= 0) {
        const rowEl = document.getElementById(`folder-tree-row-${rovingIdx}`);
        (rowEl ?? target.el).focus();
      } else {
        if (!target.el.hasAttribute("tabindex")) target.el.setAttribute("tabindex", "-1");
        target.el.focus();
      }
      if (target.pane) onFocusPane(target.pane);
      return true;
    },
    [isOverUnder, onFocusPane, rovingIdx, rovingRowMounted]
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>, side: "left" | "right") => {
      if (handleF6Cycle(e)) return;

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

      const pageStep = Math.max(1, Math.floor(viewportHeight / FOLDER_ROW_HEIGHT) - 1);
      const activeTypeAhead = typeAheadRef.current.current();
      const action = resolveTreeKeyAction(e, {
        rows,
        cursorIndex,
        expanded,
        pageStep,
        hasTypeAhead: activeTypeAhead.length > 0,
        targetIsButton: target?.tagName === "BUTTON",
        pathToIndex,
      });

      if (!action) return;

      e.preventDefault();
      e.stopPropagation();

      if (action.type !== "type-ahead" && action.type !== "clear-typeahead" && typeAheadRef.current.current().length > 0) {
        typeAheadRef.current.clear();
        setTypeAheadQuery("");
      }

      switch (action.type) {
        case "focus-address":
          onFocusAddressBar?.(side);
          return;
        case "nav-up":
          onNavigateUp?.(side);
          return;
        case "nav-back":
          onPaneBack?.(side);
          return;
        case "nav-forward":
          onPaneForward?.(side);
          return;
        case "goto-folder":
          onGoToFolder?.(side);
          return;
        case "move": {
          const nextRow = rows[action.index];
          if (!nextRow) return;
          onSelectionChange(
            moveSelectionCursor(selection, nextRow.key, action.index, visibleKeys, {
              shift: action.shift,
              pathToIndex,
            })
          );
          scrollToIndex(action.index, action.align);
          return;
        }
        case "expand":
          onToggleExpand(action.path);
          return;
        case "collapse":
          onToggleExpand(action.path);
          return;
        case "open": {
          const row = rows[action.index];
          if (!row) return;
          if (row.entry.is_directory && !action.compareSubfolder) {
            onToggleExpand(row.key);
          } else {
            onOpen(row.entry, { compareSubfolder: action.compareSubfolder });
          }
          return;
        }
        case "toggle-space": {
          const row = rows[action.index];
          if (!row) return;
          if (row.suppressed && !allowSelectSuppressed) return;
          onSelectionChange(
            toggleSelectionAtCursor(selection, row.key, action.index, visibleKeys, {
              shift: action.shift,
              pathToIndex,
            })
          );
          return;
        }
        case "select-all":
          onSelectionChange(selectAllVisible(selection, visibleKeys, isRowSelectable));
          return;
        case "invert-selection":
          onSelectionChange(invertVisibleSelection(selection, visibleKeys, isRowSelectable));
          return;
        case "clear-typeahead":
          typeAheadRef.current.clear();
          setTypeAheadQuery("");
          return;
        case "clear-selection":
          onSelectionChange(clearSelection(selection));
          return;
        case "rename": {
          const row = rows[action.index];
          if (row && onRenameKey) onRenameKey(row.entry, side);
          return;
        }
        case "delete":
          onDeleteKey?.(side);
          return;
        case "copy-buffer":
          onCopyBuffer?.(side);
          return;
        case "cut-buffer":
          onCutBuffer?.(side);
          return;
        case "paste-buffer":
          onPasteBuffer?.(side);
          return;
        case "context-menu": {
          const row = rows[action.index];
          if (!row) return;
          const rowEl = document.querySelector<HTMLElement>(
            `[data-side="${side}"][data-row="${CSS.escape(row.key)}"]`
          );
          const rect = rowEl?.getBoundingClientRect();
          onContextMenu(rect ? rect.left + 40 : 120, rect ? rect.bottom : 120, row.entry, side);
          return;
        }
        case "type-ahead": {
          const query = typeAheadRef.current.feed(action.char);
          setTypeAheadQuery(query);
          if (typeAheadClearTimerRef.current) clearTimeout(typeAheadClearTimerRef.current);
          typeAheadClearTimerRef.current = setTimeout(() => {
            typeAheadRef.current.clear();
            setTypeAheadQuery("");
          }, 550);

          const matchIdx = findTypeAheadMatchIndex(rows, query, cursorIndex, locale);
          if (matchIdx >= 0) {
            const matchRow = rows[matchIdx];
            onSelectionChange(
              moveSelectionCursor(selection, matchRow.key, matchIdx, visibleKeys, {
                shift: false,
                pathToIndex,
              })
            );
            scrollToIndex(matchIdx, "nearest");
          }
          return;
        }
      }
    },
    [
      handleF6Cycle,
      viewportHeight,
      rows,
      cursorIndex,
      expanded,
      pathToIndex,
      onFocusAddressBar,
      onNavigateUp,
      onPaneBack,
      onPaneForward,
      onGoToFolder,
      onSelectionChange,
      selection,
      visibleKeys,
      scrollToIndex,
      onToggleExpand,
      onOpen,
      allowSelectSuppressed,
      isRowSelectable,
      onRenameKey,
      onDeleteKey,
      onCopyBuffer,
      onCutBuffer,
      onPasteBuffer,
      onContextMenu,
      locale,
    ]
  );

  const handleRowClick = useCallback(
    (
      rowIdx: number,
      flatRow: FolderFlatRow,
      side: "left" | "right",
      mod: boolean,
      shift: boolean
    ) => {
      onFocusPane(side);
      onSelectionChange(
        applySelectionClick(selection, {
          path: flatRow.key,
          index: rowIdx,
          visible: visibleKeys,
          pathToIndex,
          mod,
          shift,
        })
      );
    },
    [onFocusPane, onSelectionChange, selection, visibleKeys, pathToIndex]
  );

  const handleRowDoubleClick = useCallback(
    (flatRow: FolderFlatRow) => {
      if (flatRow.entry.is_directory) {
        onToggleExpand(flatRow.key);
      } else if (!flatRow.suppressed || allowSelectSuppressed) {
        onOpen(flatRow.entry);
      }
    },
    [onToggleExpand, allowSelectSuppressed, onOpen]
  );

  const handleRowContextMenu = useCallback(
    (x: number, y: number, flatRow: FolderFlatRow, side: "left" | "right") => {
      onFocusPane(side);
      const nextSel = applyRightClickSelection(selection, flatRow.key);
      if (nextSel !== selection) {
        onSelectionChange(nextSel);
      }
      onContextMenu(x, y, flatRow.entry, side);
    },
    [onFocusPane, selection, onSelectionChange, onContextMenu]
  );

  const handleRowDragStart = useCallback(
    (e: React.DragEvent<HTMLDivElement>, entry: FolderEntry, side: "left" | "right") => {
      if (!writable || !isEntryPresentOnSide(entry, side)) return;
      let relPaths: string[];
      if (selection.selected.has(entry.relative_path)) {
        const selectedEntries: FolderEntry[] = [];
        for (const p of selection.selected) {
          const found = entryByPath.get(p);
          if (found && isEntryPresentOnSide(found, side)) {
            selectedEntries.push(found);
          }
        }
        relPaths = collapseNestedEntries(selectedEntries).map((en) => en.relative_path);
      } else {
        onSelectionChange(
          applySelectionClick(selection, {
            path: entry.relative_path,
            index: pathToIndex.get(entry.relative_path) ?? -1,
            visible: visibleKeys,
            pathToIndex,
            mod: false,
            shift: false,
          })
        );
        relPaths = [entry.relative_path];
      }
      if (relPaths.length === 0) return;

      activeDragRef.current = { fromSide: side, relPaths };
      const payload = JSON.stringify({ fromSide: side, relPaths });
      e.dataTransfer.setData("application/x-twincraft-entries", payload);
      e.dataTransfer.setData(
        "application/x-twincraft-entry",
        JSON.stringify({ fromSide: side, relPath: relPaths[0] })
      );
      e.dataTransfer.effectAllowed = "copyMove";
    },
    [writable, selection, entryByPath, onSelectionChange, pathToIndex, visibleKeys]
  );

  const isDragTargetValid = useCallback(
    (drag: ActiveInternalDrag | null, toSide: "left" | "right", targetDir: string): boolean => {
      if (!writable || !drag) return false;
      if (drag.fromSide === toSide) return false;
      void targetDir;
      return drag.relPaths.length > 0;
    },
    [writable]
  );

  const handleRowDragOver = useCallback(
    (e: React.DragEvent<HTMLDivElement>, entry: FolderEntry, side: "left" | "right") => {
      if (
        !activeDragRef.current &&
        !e.dataTransfer.types.includes("application/x-twincraft-entries") &&
        !e.dataTransfer.types.includes("application/x-twincraft-entry")
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();

      const drag = activeDragRef.current;
      const targetDir = entry.is_directory
        ? entry.relative_path
        : entry.relative_path.includes("/")
          ? entry.relative_path.slice(0, entry.relative_path.lastIndexOf("/"))
          : "";
      const valid = isDragTargetValid(drag, side, targetDir);
      e.dataTransfer.dropEffect = !valid
        ? "none"
        : e.metaKey || e.ctrlKey
          ? "move"
          : e.altKey
            ? "link"
            : "copy";

      setDropIndicator((prev) =>
        prev && prev.side === side && prev.targetDir === targetDir && prev.valid === valid
          ? prev
          : { side, targetDir, valid }
      );

      if (valid && entry.is_directory && !expanded.has(entry.relative_path)) {
        if (autoExpandTimerRef.current?.folder !== entry.relative_path) {
          clearAutoExpandTimer();
          const folderKey = entry.relative_path;
          autoExpandTimerRef.current = {
            folder: folderKey,
            timer: setTimeout(() => {
              autoExpandTimerRef.current = null;
              onToggleExpand(folderKey);
            }, AUTO_EXPAND_HOVER_MS),
          };
        }
      } else {
        clearAutoExpandTimer();
      }
    },
    [isDragTargetValid, expanded, clearAutoExpandTimer, onToggleExpand]
  );

  const handleDropCommon = useCallback(
    (e: React.DragEvent<HTMLDivElement>, toSide: "left" | "right", targetDir: string) => {
      clearAutoExpandTimer();
      setDropIndicator(null);
      const dragSnapshot = activeDragRef.current;
      activeDragRef.current = null;
      if (!writable || !onDropEntries) return;

      let fromSide = dragSnapshot?.fromSide;
      let relPaths = dragSnapshot?.relPaths;

      const multiRaw = e.dataTransfer.getData("application/x-twincraft-entries");
      if (multiRaw) {
        try {
          const parsed = JSON.parse(multiRaw) as { fromSide?: "left" | "right"; relPaths?: string[] };
          if (parsed.fromSide && Array.isArray(parsed.relPaths)) {
            fromSide = parsed.fromSide;
            relPaths = parsed.relPaths;
          }
        } catch {
          // ignore
        }
      } else {
        const legacyRaw = e.dataTransfer.getData("application/x-twincraft-entry");
        if (legacyRaw) {
          try {
            const parsed = JSON.parse(legacyRaw) as { fromSide?: "left" | "right"; relPath?: string };
            if (parsed.fromSide && parsed.relPath) {
              fromSide = parsed.fromSide;
              relPaths = [parsed.relPath];
            }
          } catch {
            // ignore
          }
        }
      }

      if (!fromSide || !relPaths || relPaths.length === 0) return;
      e.preventDefault();
      e.stopPropagation();

      if (fromSide === toSide) return;

      onDropEntries({
        fromSide,
        toSide,
        relPaths,
        targetDir,
        move: e.metaKey || e.ctrlKey,
        createLink: e.altKey && !(e.metaKey || e.ctrlKey),
      });
    },
    [clearAutoExpandTimer, writable, onDropEntries]
  );

  const handleRowDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>, entry: FolderEntry, side: "left" | "right") => {
      const targetDir = entry.is_directory
        ? entry.relative_path
        : entry.relative_path.includes("/")
          ? entry.relative_path.slice(0, entry.relative_path.lastIndexOf("/"))
          : "";
      handleDropCommon(e, side, targetDir);
    },
    [handleDropCommon]
  );

  const handleRowDragEnd = useCallback(() => {
    clearAutoExpandTimer();
    setDropIndicator(null);
    activeDragRef.current = null;
  }, [clearAutoExpandTimer]);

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

  const multiSelectionTooltip = useMemo(() => {
    if (!selectionStats || selectionStats.count <= 1) return undefined;
    const parts: string[] = [];
    if (selectionStats.different > 0) parts.push(`${selectionStats.different} different`);
    if (selectionStats.leftOnly > 0) parts.push(`${selectionStats.leftOnly} left-only`);
    if (selectionStats.rightOnly > 0) parts.push(`${selectionStats.rightOnly} right-only`);
    if (selectionStats.equal > 0) parts.push(`${selectionStats.equal} same`);
    return parts.join(", ") || `${selectionStats.count} selected`;
  }, [selectionStats]);

  const renderPane = (side: "left" | "right") => {
    const bodyRef = side === "left" ? leftBodyRef : rightBodyRef;
    const headerRef = side === "left" ? leftHeaderRef : rightHeaderRef;
    const pathBar = side === "left" ? pathBarLeft : pathBarRight;
    const showCaptureTime =
      snapshotCaptureTime !== undefined && snapshotCaptureTime[side] !== undefined;
    const sideCaptureTimeMs = showCaptureTime ? snapshotCaptureTime[side] : null;
    const paneTotalWidth = totalColumnsWidth + (showCaptureTime ? CAPTURE_TIME_COL_WIDTH : 0);
    const isPaneFocused = focusedPane === side;
    const paneRootDrop =
      dropIndicator?.side === side && dropIndicator.targetDir === "";

    return (
      <div
        data-testid={`folder-pane-${side}`}
        data-focused={isPaneFocused ? "true" : undefined}
        onMouseDown={() => onFocusPane(side)}
        className={clsx(
          "relative flex min-w-0 min-h-0 flex-col",
          side === "left" ? "diff-pane-left" : "diff-pane-right",
          isPaneFocused && "ring-1 ring-inset ring-tc-blue"
        )}
      >
        {pathBar}

        {/* Synchronized horizontal header */}
        <div
          ref={headerRef}
          className="h-8 shrink-0 overflow-hidden border-b border-tc-border bg-tc-panel/95 select-none"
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
                      "sticky left-0 z-20 border-r border-tc-border/60 bg-tc-panel/95",
                    colIdx > 0 && "border-r border-tc-border/30"
                  )}
                >
                  <button
                    type="button"
                    disabled={!col.def.sortable}
                    data-testid={`folder-sort-btn-${side}-${col.def.id}`}
                    onClick={(e) => onSortClick(col.def.id, side, e.shiftKey)}
                    title={`Sort by ${col.def.label} (Shift+click for multi-key sort)`}
                    className={clsx(
                      "flex w-full items-center gap-1 rounded px-0.5 py-0.5 text-xs font-medium text-tc-text-muted hover:text-tc-text",
                      col.def.align === "right" && "justify-end",
                      col.def.align === "center" && "justify-center"
                    )}
                  >
                    <span className="truncate">{col.def.label}</span>
                    {sortInfo && (
                      <span
                        data-testid={`folder-sort-indicator-${side}-${col.def.id}`}
                        className="inline-flex shrink-0 items-center gap-0.5 text-tc-blue"
                      >
                        <span>{sortInfo.direction === "asc" ? "↑" : "↓"}</span>
                        {sortInfo.priority !== null && (
                          <span
                            data-testid={`folder-sort-priority-${side}-${col.def.id}`}
                            className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-tc-blue/15 font-mono text-[9px] font-bold"
                          >
                            {sortInfo.priority}
                          </span>
                        )}
                      </span>
                    )}
                  </button>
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
                    className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-tc-blue/40"
                  />
                </div>
              );
            })}
            {showCaptureTime && (
              <div
                data-testid={`folder-capture-time-col-${side}`}
                style={{ width: CAPTURE_TIME_COL_WIDTH, flex: "0 0 auto" }}
                className="flex h-full items-center justify-end border-r border-tc-border/30 px-2 text-xs font-medium text-tc-text-muted select-none"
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
            className="flex items-center gap-2 border-b border-tc-blue/40 bg-tc-blue/10 px-3 py-1.5 text-xs"
          >
            <span className="shrink-0 font-medium text-tc-text">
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
              className="min-w-0 flex-1 rounded border border-tc-blue bg-tc-bg px-2 py-0.5 font-mono text-xs text-tc-text outline-none"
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
              className="toolbar-btn rounded border border-tc-border px-2 py-0.5 text-xs"
            >
              Cancel
            </button>
            {inlineEdit.error && (
              <span data-testid="folder-inline-error" className="text-tc-diff">
                {inlineEdit.error}
              </span>
            )}
          </div>
        )}

        {/* Virtualized scroll viewport */}
        <div
          ref={bodyRef}
          role={side === "left" ? "tree" : "presentation"}
          aria-label={side === "left" ? "Folder comparison tree" : "Right folder comparison pane"}
          aria-multiselectable={side === "left" ? "true" : undefined}
          aria-activedescendant={
            side === "left" && rovingRowMounted && rovingIdx >= 0
              ? `folder-tree-row-${rovingIdx}`
              : undefined
          }
          tabIndex={side === "left" ? (rovingRowMounted ? -1 : 0) : 0}
          onFocus={() => onFocusPane(side)}
          onKeyDown={(e) => handleKeyDown(e, side)}
          onScroll={(e) => handlePaneScroll(side, e.currentTarget)}
          onDragOver={(e) => {
            if (
              !activeDragRef.current &&
              !e.dataTransfer.types.includes("application/x-twincraft-entries") &&
              !e.dataTransfer.types.includes("application/x-twincraft-entry")
            ) {
              return;
            }
            e.preventDefault();
            const valid = isDragTargetValid(activeDragRef.current, side, "");
            e.dataTransfer.dropEffect = !valid
              ? "none"
              : e.metaKey || e.ctrlKey
                ? "move"
                : e.altKey
                  ? "link"
                  : "copy";
            clearAutoExpandTimer();
            setDropIndicator((prev) =>
              prev && prev.side === side && prev.targetDir === "" && prev.valid === valid
                ? prev
                : { side, targetDir: "", valid }
            );
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              clearAutoExpandTimer();
              if (dropIndicator?.side === side) setDropIndicator(null);
            }
          }}
          onDrop={(e) => handleDropCommon(e, side, "")}
          data-testid={`folder-scroll-${side}`}
          data-drop-root={paneRootDrop ? "true" : undefined}
          data-drop-valid={paneRootDrop ? String(dropIndicator.valid) : undefined}
          className={clsx(
            "relative flex-1 overflow-auto outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-tc-blue",
            paneRootDrop &&
              (dropIndicator.valid
                ? "ring-2 ring-inset ring-tc-blue/60 bg-tc-blue/5"
                : "ring-2 ring-inset ring-tc-diff/60 bg-tc-diff/5")
          )}
        >
          {rows.length === 0 ? (
            (emptyState ?? <div className="px-3 py-8 text-center text-tc-text-muted">No items to display</div>)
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
                const { entry } = flatRow;
                const rowOffset = model.offsetForIndex(rowIdx);
                const domY = scrollMetrics.compressed
                  ? domScrollTop + (rowOffset - clampedTop)
                  : rowOffset;

                const isSelected = selection.selected.has(entry.relative_path);
                const isCursor = selection.cursor === entry.relative_path;
                const isHovered = hovered === entry.relative_path;
                const isExpanded = entry.is_directory && expanded.has(entry.relative_path);
                const isReviewed = reviewed.has(entry.relative_path);
                const isSessionIgnored = Boolean(
                  sessionIgnored &&
                    (sessionIgnored.has(entry.relative_path) ||
                      [...sessionIgnored].some((p) => entry.relative_path.startsWith(p + "/")))
                );
                const isRenamingThisRow =
                  inlineEdit?.mode === "rename" &&
                  inlineEdit.targetPath === entry.relative_path &&
                  inlineEdit.side === side;
                const isDropTarget =
                  Boolean(
                    dropIndicator &&
                      dropIndicator.side === side &&
                      dropIndicator.valid &&
                      entry.is_directory &&
                      dropIndicator.targetDir === entry.relative_path
                  );
                const isInvalidDropTarget =
                  Boolean(
                    dropIndicator &&
                      dropIndicator.side === side &&
                      !dropIndicator.valid &&
                      entry.is_directory &&
                      dropIndicator.targetDir === entry.relative_path
                  );

                return (
                  <FolderSideRow
                    key={entry.relative_path}
                    flatRow={flatRow}
                    rowIdx={rowIdx}
                    domY={domY}
                    side={side}
                    columns={columns}
                    isSelected={isSelected}
                    isCursor={isCursor}
                    isHovered={isHovered}
                    isExpanded={isExpanded}
                    isReviewed={isReviewed}
                    isSessionIgnored={isSessionIgnored}
                    isRenamingThisRow={isRenamingThisRow}
                    isDropTarget={isDropTarget}
                    isInvalidDropTarget={isInvalidDropTarget}
                    rovingTabIndex={rowIdx === rovingIdx ? 0 : -1}
                    inlineDraft={isRenamingThisRow ? inlineDraft : ""}
                    inlineError={isRenamingThisRow ? inlineEdit?.error : undefined}
                    writable={writable}
                    allowSelectSuppressed={allowSelectSuppressed}
                    showCaptureTime={showCaptureTime}
                    sideCaptureTimeMs={sideCaptureTimeMs}
                    onInlineDraftChange={setInlineDraft}
                    onCommitInlineEdit={onCommitInlineEdit}
                    onCancelInlineEdit={onCancelInlineEdit}
                    onRowClick={handleRowClick}
                    onRowDoubleClick={handleRowDoubleClick}
                    onRowContextMenu={handleRowContextMenu}
                    onRowHover={setHovered}
                    onToggleExpand={onToggleExpand}
                    onToggleReviewed={onToggleReviewed}
                    onCopy={onCopy}
                    onDelete={onDelete}
                    onRowDragStart={handleRowDragStart}
                    onRowDragOver={handleRowDragOver}
                    onRowDrop={handleRowDrop}
                    onRowDragEnd={handleRowDragEnd}
                  />
                );
              })}
            </div>
          )}
        </div>

        {isPaneFocused && typeAheadQuery && (
          <div
            data-testid="folder-typeahead-pill"
            className="pointer-events-none absolute right-3 bottom-2 z-30 rounded border border-tc-blue/40 bg-tc-panel/95 px-2 py-0.5 font-mono text-[11px] text-tc-text shadow"
          >
            Jump: {typeAheadQuery}
          </div>
        )}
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
            data-focused={focusedPane === "gutter" ? "true" : undefined}
            className={clsx(
              "flex shrink-0 flex-col border-l border-r border-tc-border/60",
              focusedPane === "gutter" && "ring-1 ring-inset ring-tc-blue"
            )}
          >
            <button
              type="button"
              onClick={(e) => onSortClick("status", "left", e.shiftKey)}
              className="flex h-8 shrink-0 items-center justify-center gap-0.5 border-b border-tc-border bg-tc-panel/95 text-xs text-tc-text-muted hover:text-tc-text"
              title={
                multiSelectionTooltip
                  ? `${multiSelectionTooltip} · Sort by comparison status`
                  : "Sort by comparison status (Shift+click for multi-key sort)"
              }
              aria-label="Sort by comparison status"
            >
              <ArrowLeftRight size={13} />
              {(() => {
                const s = getSortBadge("status", "left");
                if (!s) return null;
                return (
                  <span className="text-[10px] font-bold text-tc-blue">
                    {s.direction === "asc" ? "↑" : "↓"}
                  </span>
                );
              })()}
            </button>
            {selectionStats && selectionStats.count > 1 && (
              <div
                data-testid="folder-gutter-multi-summary"
                title={multiSelectionTooltip}
                className="flex shrink-0 flex-col items-center justify-center border-b border-tc-border/60 bg-tc-selected-bg/70 px-1 py-0.5 text-[10px] font-mono font-semibold text-tc-blue tabular-nums"
              >
                <span>{selectionStats.count}×</span>
                {statusLabelMode === "icon-text" && multiSelectionTooltip && (
                  <span className="truncate max-w-full text-[9px] font-normal">
                    {multiSelectionTooltip}
                  </span>
                )}
              </div>
            )}
            <div
              ref={gutterBodyRef}
              tabIndex={0}
              aria-label="Folder comparison status gutter"
              onFocus={() => onFocusPane("gutter")}
              onKeyDown={(e) => handleKeyDown(e, "left")}
              onScroll={(e) => handlePaneScroll("gutter", e.currentTarget)}
              className="relative flex-1 overflow-hidden outline-none"
            >
              <div style={{ position: "relative", height: scrollMetrics.domHeight, width: "100%" }}>
                {visibleSlice.map((flatRow, offset) => {
                  const rowIdx = range.start + offset;
                  const { entry } = flatRow;
                  const rowOffset = model.offsetForIndex(rowIdx);
                  const domY = scrollMetrics.compressed
                    ? domScrollTop + (rowOffset - clampedTop)
                    : rowOffset;

                  return (
                    <FolderGutterRow
                      key={entry.relative_path}
                      flatRow={flatRow}
                      rowIdx={rowIdx}
                      domY={domY}
                      isSelected={selection.selected.has(entry.relative_path)}
                      isCursor={selection.cursor === entry.relative_path}
                      isHovered={hovered === entry.relative_path}
                      allowSelectSuppressed={allowSelectSuppressed}
                      statusLabelMode={statusLabelMode}
                      onRowClick={handleRowClick}
                      onRowDoubleClick={handleRowDoubleClick}
                      onRowContextMenu={handleRowContextMenu}
                      onRowHover={setHovered}
                    />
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
