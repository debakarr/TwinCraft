import { useMemo, useRef, useCallback } from "react";
import { clsx } from "clsx";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCheck,
  GitMerge,
  PanelLeft,
  PanelRight,
  RotateCcw,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { VirtualRows, type VirtualRowsHandle } from "@/components/virtual";
import {
  formatSegmentRangeSummary,
  getChangeTypeLabel,
  getSegmentPreviewText,
  getSegmentStatusLabel,
  type MergeCounters,
  type QueueFilter,
  type Resolution,
  type SegmentReview,
} from "@/lib/merge";
import type { MergeChangeType, MergeResult } from "@/types";

export interface ConflictQueuePanelProps {
  result: MergeResult;
  items: SegmentReview[];
  counters: MergeCounters;
  cursor: number;
  filter: QueueFilter;
  searchQuery: string;
  selectedIndices: number[];
  dock: "left" | "right";
  readOnly: boolean;
  onFilterChange: (filter: QueueFilter) => void;
  onSearchChange: (q: string) => void;
  onSelectSegment: (segIdx: number, focusTarget?: boolean) => void;
  onToggleMultiSelect: (segIdx: number, shiftKey: boolean) => void;
  onClearSelection: () => void;
  onToggleReviewed: (segIdx: number) => void;
  onQuickResolve: (segIdx: number, resolution: Resolution) => void;
  onRequestBulkResolve: (scope: "filter" | "selected" | "filter-unresolved", resolution: Resolution) => void;
  onBulkMarkReviewed: (scope: "filter" | "selected") => void;
  onRequestResetAll: () => void;
  onToggleDock: () => void;
  onClose: () => void;
}

const FILTER_OPTIONS: Array<{ value: QueueFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "unresolved", label: "Unresolved" },
  { value: "conflicts", label: "Conflicts" },
  { value: "resolved", label: "Resolved" },
  { value: "auto", label: "Auto" },
];

function ChangeTypeBadge({ type, unresolved }: { type: MergeChangeType; unresolved: boolean }) {
  if (unresolved || type === "conflict") {
    return (
      <span
        className={clsx(
          "inline-flex items-center gap-0.5 text-[10px] font-semibold",
          unresolved ? "text-bc-conflict" : "text-bc-equal"
        )}
        title={getChangeTypeLabel(type)}
      >
        <AlertTriangle size={11} aria-hidden="true" />
      </span>
    );
  }
  if (type === "left_changed") {
    return (
      <span className="inline-flex items-center text-sky-600 dark:text-sky-400" title="Left change">
        <ArrowLeft size={11} aria-hidden="true" />
      </span>
    );
  }
  if (type === "right_changed") {
    return (
      <span className="inline-flex items-center text-emerald-600 dark:text-emerald-400" title="Right change">
        <ArrowRight size={11} aria-hidden="true" />
      </span>
    );
  }
  return (
    <span className="inline-flex items-center text-violet-600 dark:text-violet-400" title="Both same">
      <GitMerge size={11} aria-hidden="true" />
    </span>
  );
}

interface QueueRowItem {
  key: string;
  review: SegmentReview;
  height: number;
}

const QUEUE_ROW_HEIGHT = 64;

/**
 * Self-contained side panel showing the virtualized conflict/segment review queue,
 * filters, search, multi-selection, bulk actions, and keyboard navigation.
 */
export function ConflictQueuePanel({
  result,
  items,
  counters,
  cursor,
  filter,
  searchQuery,
  selectedIndices,
  dock,
  readOnly,
  onFilterChange,
  onSearchChange,
  onSelectSegment,
  onToggleMultiSelect,
  onClearSelection,
  onToggleReviewed,
  onQuickResolve,
  onRequestBulkResolve,
  onBulkMarkReviewed,
  onRequestResetAll,
  onToggleDock,
  onClose,
}: ConflictQueuePanelProps) {
  const listRef = useRef<VirtualRowsHandle>(null);
  const selectedSet = useMemo(() => new Set(selectedIndices), [selectedIndices]);

  const queueRows = useMemo<QueueRowItem[]>(
    () =>
      items.map((review) => ({
        key: `queue-seg-${review.index}`,
        review,
        height: QUEUE_ROW_HEIGHT,
      })),
    [items]
  );

  const activeQueueIndex = useMemo(
    () => items.findIndex((it) => it.index === cursor),
    [items, cursor]
  );

  const handleQueueKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "SELECT")) return;
      if (items.length === 0) return;

      const curPos = activeQueueIndex >= 0 ? activeQueueIndex : 0;
      const curRev = items[curPos];
      if (!curRev) return;

      if (e.key === "ArrowDown" && !e.altKey) {
        e.preventDefault();
        const nextPos = Math.min(items.length - 1, curPos + 1);
        onSelectSegment(items[nextPos].index, false);
        listRef.current?.scrollToIndex(nextPos, "nearest");
        return;
      }
      if (e.key === "ArrowUp" && !e.altKey) {
        e.preventDefault();
        const prevPos = Math.max(0, curPos - 1);
        onSelectSegment(items[prevPos].index, false);
        listRef.current?.scrollToIndex(prevPos, "nearest");
        return;
      }
      if (e.key === "Enter" && !e.altKey) {
        e.preventDefault();
        onSelectSegment(curRev.index, true);
        return;
      }
      if (e.key === " " && !e.altKey) {
        e.preventDefault();
        onToggleReviewed(curRev.index);
        return;
      }
      if (!readOnly && e.altKey && e.key === "ArrowLeft") {
        e.preventDefault();
        e.stopPropagation();
        onQuickResolve(curRev.index, { kind: "left" });
        return;
      }
      if (!readOnly && e.altKey && e.key === "ArrowRight") {
        e.preventDefault();
        e.stopPropagation();
        onQuickResolve(curRev.index, { kind: "right" });
        return;
      }
      if (!readOnly && e.altKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        e.stopPropagation();
        onQuickResolve(
          curRev.index,
          e.shiftKey ? { kind: "both", order: "left-right" } : { kind: "base" }
        );
      }
    },
    [items, activeQueueIndex, readOnly, onSelectSegment, onToggleReviewed, onQuickResolve]
  );

  const hasSelection = selectedIndices.length > 0;
  const bulkScope = hasSelection ? "selected" : "filter";

  const renderQueueRow = useCallback(
    (row: QueueRowItem) => {
      const rev = row.review;
      const seg = result.segments[rev.index];
      const isCursor = rev.index === cursor;
      const isChecked = selectedSet.has(rev.index);
      const isUnresolved = rev.resolution.kind === "unresolved";
      const statusLabel = getSegmentStatusLabel(rev);
      const rangeSummary = formatSegmentRangeSummary(rev.ranges);
      const preview = seg ? getSegmentPreviewText(seg, 56) : "";

      return (
        <div
          role="gridcell"
          data-cursor={isCursor ? "true" : undefined}
          data-testid={`queue-item-${rev.index}`}
          data-status={rev.resolution.kind}
          data-auto={rev.auto ? "true" : "false"}
          data-reviewed={rev.reviewed ? "true" : "false"}
          onClick={(e) => {
            if (e.ctrlKey || e.metaKey || e.shiftKey) {
              onToggleMultiSelect(rev.index, e.shiftKey);
            } else {
              onSelectSegment(rev.index, true);
            }
          }}
          className={clsx(
            "flex h-full cursor-pointer items-start gap-2 border-b border-bc-border/40 px-2.5 py-1.5 text-xs transition-colors",
            isCursor
              ? "bg-bc-blue/12 border-l-2 border-l-bc-blue"
              : "hover:bg-bc-bg/70",
            isChecked && "bg-bc-blue/5"
          )}
        >
          <input
            type="checkbox"
            aria-label={`Select segment ${rev.index + 1}`}
            checked={isChecked}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => onToggleMultiSelect(rev.index, (e.nativeEvent as MouseEvent).shiftKey)}
            className="-m-1 h-6 w-6 shrink-0 p-1 accent-bc-blue"
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-1">
              <span className="flex items-center gap-1 font-medium text-bc-text truncate">
                <ChangeTypeBadge type={rev.changeType} unresolved={isUnresolved} />
                <span>#{rev.index + 1}</span>
                <span className="text-[10px] font-normal text-bc-text-muted truncate">
                  {rangeSummary}
                </span>
              </span>
              <span className="flex items-center gap-1 shrink-0">
                {rev.auto && (
                  <span className="inline-flex items-center gap-0.5 rounded bg-sky-500/15 px-1 py-px text-[10px] font-medium text-sky-700 dark:text-sky-300">
                    <Sparkles size={8} /> Auto
                  </span>
                )}
                <span
                  className={clsx(
                    "rounded px-1.5 py-px text-[10px] font-medium",
                    isUnresolved
                      ? "bg-red-500/15 text-bc-conflict"
                      : rev.resolution.kind === "custom"
                        ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                        : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                  )}
                >
                  {statusLabel}
                </span>
                {rev.reviewed && (
                  <span
                    title="Reviewed"
                    className="inline-flex items-center text-emerald-600 dark:text-emerald-400"
                  >
                    <Check size={11} />
                  </span>
                )}
              </span>
            </div>
            <div className="mt-0.5 truncate font-mono text-[11px] text-bc-text-muted">
              {preview}
            </div>
          </div>
        </div>
      );
    },
    [result.segments, cursor, selectedSet, onSelectSegment, onToggleMultiSelect]
  );

  return (
    <aside
      aria-label="Merge review queue"
      data-testid="conflict-queue-panel"
      data-dock={dock}
      onKeyDown={handleQueueKeyDown}
      className={clsx(
        "flex h-full w-72 shrink-0 flex-col bg-bc-panel/80",
        dock === "left" ? "border-r border-bc-border" : "border-l border-bc-border"
      )}
    >
      {/* Header with non-placeholder Conflict N of M & Segment N of M */}
      <div className="flex items-center justify-between border-b border-bc-border px-2.5 py-1.5">
        <div className="min-w-0">
          <div className="text-xs font-semibold text-bc-text">Review Queue</div>
          <div
            data-testid="queue-counter-summary"
            className="text-[11px] text-bc-text-muted tabular-nums"
          >
            {counters.unresolvedCount > 0
              ? `Conflict ${counters.currentConflictNumber} of ${counters.unresolvedCount}`
              : "0 conflicts remaining"}{" "}
            · Segment {counters.currentSegmentNumber} of {counters.totalSegments}
          </div>
        </div>
        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            title={dock === "left" ? "Dock queue to right" : "Dock queue to left"}
            aria-label={dock === "left" ? "Dock queue to right" : "Dock queue to left"}
            onClick={onToggleDock}
            className="toolbar-btn rounded p-1 text-bc-text-muted hover:text-bc-text"
          >
            {dock === "left" ? <PanelRight size={14} /> : <PanelLeft size={14} />}
          </button>
          <button
            type="button"
            title="Hide review queue"
            aria-label="Hide review queue"
            onClick={onClose}
            className="toolbar-btn rounded p-1 text-bc-text-muted hover:text-bc-text"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* Filters */}
      <div
        role="tablist"
        aria-label="Queue filter"
        className="flex flex-wrap items-center gap-1 border-b border-bc-border/60 px-2 py-1.5"
      >
        {FILTER_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={filter === opt.value}
            data-testid={`queue-filter-${opt.value}`}
            onClick={() => onFilterChange(opt.value)}
            className={clsx(
              "rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors",
              filter === opt.value
                ? "bg-bc-blue/15 text-bc-blue ring-1 ring-bc-blue/30"
                : "text-bc-text-muted hover:bg-bc-bg hover:text-bc-text"
            )}
          >
            {opt.label}
          </button>
        ))}
      </div>

      {/* Search */}
      <div className="border-b border-bc-border/60 px-2 py-1.5">
        <div className="relative flex items-center">
          <Search size={12} className="pointer-events-none absolute left-2 text-bc-text-muted" />
          <input
            type="search"
            data-testid="queue-search-input"
            aria-label="Search segments in queue"
            placeholder="Search segments..."
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            className="w-full rounded border border-bc-border bg-bc-bg py-1 pl-6 pr-2 text-xs text-bc-text placeholder:text-bc-text-muted focus:border-bc-blue focus:outline-none"
          />
        </div>
      </div>

      {/* Bulk actions bar operating on current filter or multi-selection */}
      <div className="border-b border-bc-border/60 bg-bc-bg/40 px-2 py-1.5 text-[11px]">
        <div className="flex items-center justify-between gap-1 text-bc-text-muted mb-1">
          <span>
            {hasSelection
              ? `${selectedIndices.length} selected`
              : `${items.length} in filter`}
          </span>
          {hasSelection && (
            <button
              type="button"
              onClick={onClearSelection}
              className="text-[10px] text-bc-blue hover:underline"
            >
              Clear selection
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            disabled={readOnly || (hasSelection ? selectedIndices.length === 0 : items.length === 0)}
            data-testid="queue-bulk-left"
            title={
              readOnly
                ? "Session is locked"
                : hasSelection
                  ? "Resolve selected with Left"
                  : "Resolve all in current filter with Left"
            }
            onClick={() => onRequestBulkResolve(bulkScope, { kind: "left" })}
            className="toolbar-btn rounded border border-bc-border px-1.5 py-0.5 text-[10px] text-bc-text hover:border-bc-blue disabled:opacity-40"
          >
            {hasSelection ? "Selected → L" : "Filter → L"}
          </button>
          <button
            type="button"
            disabled={readOnly || (hasSelection ? selectedIndices.length === 0 : items.length === 0)}
            data-testid="queue-bulk-right"
            title={
              readOnly
                ? "Session is locked"
                : hasSelection
                  ? "Resolve selected with Right"
                  : "Resolve all in current filter with Right"
            }
            onClick={() => onRequestBulkResolve(bulkScope, { kind: "right" })}
            className="toolbar-btn rounded border border-bc-border px-1.5 py-0.5 text-[10px] text-bc-text hover:border-bc-blue disabled:opacity-40"
          >
            {hasSelection ? "Selected → R" : "Filter → R"}
          </button>
          <button
            type="button"
            disabled={readOnly || (hasSelection ? selectedIndices.length === 0 : items.length === 0)}
            data-testid="queue-bulk-base"
            title={
              readOnly
                ? "Session is locked"
                : hasSelection
                  ? "Resolve selected with Base"
                  : "Resolve all in current filter with Base"
            }
            onClick={() => onRequestBulkResolve(bulkScope, { kind: "base" })}
            className="toolbar-btn rounded border border-bc-border px-1.5 py-0.5 text-[10px] text-bc-text hover:border-bc-blue disabled:opacity-40"
          >
            {hasSelection ? "Selected → B" : "Filter → B"}
          </button>
          <button
            type="button"
            disabled={hasSelection ? selectedIndices.length === 0 : items.length === 0}
            data-testid="queue-mark-reviewed"
            title="Mark matching segments reviewed without changing output"
            onClick={() => onBulkMarkReviewed(bulkScope)}
            className="toolbar-btn inline-flex items-center gap-0.5 rounded border border-bc-border px-1.5 py-0.5 text-[10px] text-bc-text hover:border-bc-blue disabled:opacity-40"
          >
            <CheckCheck size={10} /> Reviewed
          </button>
          <button
            type="button"
            disabled={readOnly || counters.nonStableCount === 0}
            data-testid="queue-reset-all"
            title={readOnly ? "Session is locked" : "Reset all resolutions to engine defaults"}
            onClick={onRequestResetAll}
            className="toolbar-btn inline-flex items-center gap-0.5 rounded border border-bc-border px-1.5 py-0.5 text-[10px] text-bc-text-muted hover:border-bc-diff hover:text-bc-diff disabled:opacity-40"
          >
            <RotateCcw size={10} /> Reset all
          </button>
        </div>
      </div>

      {/* Virtualized segment list */}
      <div className="flex-1 min-h-0 overflow-hidden">
        <VirtualRows
          ref={listRef}
          rows={queueRows}
          rowHeight={QUEUE_ROW_HEIGHT}
          overscan={6}
          colCount={1}
          ariaLabel="Conflict and segment list"
          activeIndex={activeQueueIndex}
          renderRow={renderQueueRow}
          testId="conflict-queue-list"
          emptyState={
            <div className="p-4 text-center text-xs text-bc-text-muted">
              No segments match the current filter.
            </div>
          }
        />
      </div>

      {/* Footer stats */}
      <div className="border-t border-bc-border/60 px-2.5 py-1.5 text-[10px] text-bc-text-muted flex items-center justify-between">
        <span>Auto: {counters.autoResolvedCount} · User: {counters.userResolvedCount}</span>
        <span>Reviewed: {counters.reviewedCount}/{counters.nonStableCount}</span>
      </div>
    </aside>
  );
}
