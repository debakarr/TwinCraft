import { memo } from "react";
import { clsx } from "clsx";
import { ChevronsUpDown, ChevronUp, ChevronDown } from "lucide-react";
import { DEFAULT_EXPAND_STEP } from "@/lib/views/textDisplay";

export interface CollapsedRowProps {
  from: number;
  to: number;
  count: number;
  direction: "before" | "after" | "between";
  height: number;
  isActive: boolean;
  index: number;
  onExpand: (from: number, to: number, mode: "up" | "down" | "all", rowIndex: number) => void;
  onSelectRow: (rowIndex: number) => void;
}

/**
 * Pure, memoized row marker representing a collapsed range of diff lines.
 * Supports expand-up, expand-down, and expand-all actions with stable keys.
 */
export const CollapsedRow = memo(function CollapsedRow({
  from,
  to,
  count,
  direction,
  height,
  isActive,
  index,
  onExpand,
  onSelectRow,
}: CollapsedRowProps) {
  const showDirectional = count > DEFAULT_EXPAND_STEP;
  const label = `${count} hidden ${count === 1 ? "line" : "lines"} (rows ${from + 1}–${to + 1})`;

  return (
    <div
      role="gridcell"
      aria-colspan={2}
      data-testid={`collapsed-row-${from}-${to}`}
      data-collapsed-from={from}
      data-collapsed-to={to}
      data-collapsed-count={count}
      onMouseDown={() => onSelectRow(index)}
      className={clsx(
        "flex w-full h-full items-center justify-between gap-2 border-y border-dv-border/60 bg-dv-panel/80 px-3 text-xs text-dv-text-muted select-none",
        isActive && "outline-1 -outline-offset-1 outline-dv-blue/70 bg-dv-blue/5"
      )}
      style={{ height, minHeight: height }}
    >
      <div className="flex items-center gap-1.5 min-w-0">
        <ChevronsUpDown size={12} className="shrink-0 text-dv-blue" aria-hidden="true" />
        <span className="truncate font-sans">{label}</span>
      </div>
      <div className="flex items-center gap-1 shrink-0 font-sans">
        {showDirectional && direction !== "before" && (
          <button
            type="button"
            title={`Expand ${DEFAULT_EXPAND_STEP} lines down`}
            aria-label={`Expand ${DEFAULT_EXPAND_STEP} lines down from row ${from + 1}`}
            data-testid={`expand-down-${from}-${to}`}
            onClick={(e) => {
              e.stopPropagation();
              onExpand(from, to, "down", index);
            }}
            className="toolbar-btn inline-flex items-center gap-0.5 rounded border border-dv-border bg-dv-bg px-1.5 py-0.5 text-[11px] text-dv-text hover:border-dv-blue hover:text-dv-blue"
          >
            <ChevronDown size={11} /> +{DEFAULT_EXPAND_STEP}
          </button>
        )}
        {showDirectional && direction !== "after" && (
          <button
            type="button"
            title={`Expand ${DEFAULT_EXPAND_STEP} lines up`}
            aria-label={`Expand ${DEFAULT_EXPAND_STEP} lines up before row ${to + 1}`}
            data-testid={`expand-up-${from}-${to}`}
            onClick={(e) => {
              e.stopPropagation();
              onExpand(from, to, "up", index);
            }}
            className="toolbar-btn inline-flex items-center gap-0.5 rounded border border-dv-border bg-dv-bg px-1.5 py-0.5 text-[11px] text-dv-text hover:border-dv-blue hover:text-dv-blue"
          >
            <ChevronUp size={11} /> +{DEFAULT_EXPAND_STEP}
          </button>
        )}
        <button
          type="button"
          title={`Expand all ${count} hidden lines`}
          aria-label={`Expand all ${count} hidden lines`}
          data-testid={`expand-all-${from}-${to}`}
          onClick={(e) => {
            e.stopPropagation();
            onExpand(from, to, "all", index);
          }}
          className="toolbar-btn inline-flex items-center gap-0.5 rounded border border-dv-border bg-dv-bg px-1.5 py-0.5 text-[11px] font-medium text-dv-blue hover:border-dv-blue"
        >
          Expand all
        </button>
      </div>
    </div>
  );
});
