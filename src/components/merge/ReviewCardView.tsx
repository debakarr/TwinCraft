import { useMemo } from "react";
import { clsx } from "clsx";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Pencil,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import { computeWordInlineDiff } from "@/lib/diff/wordDiff";
import {
  formatSegmentRangeSummary,
  getChangeTypeLabel,
  getSegmentStatusLabel,
  isResolutionDisabled,
  resolutionLines,
  type MergeCounters,
  type SegmentReview,
} from "@/lib/merge";
import type { MergeResult } from "@/types";
import { TakeBothMenu } from "./TakeBothMenu";

export interface ReviewCardViewProps {
  result: MergeResult;
  review: SegmentReview | null;
  counters: MergeCounters;
  readOnly: boolean;
  onResolve: (segIdx: number, choice: "left" | "right" | "base" | "both", bothOrder?: "left-right" | "right-left") => void;
  onEditOutput: (segIdx: number) => void;
  onToggleReviewed: (segIdx: number) => void;
  onReset: (segIdx: number) => void;
  onNoteChange: (segIdx: number, note: string) => void;
  onPrev: () => void;
  onNext: () => void;
}

function renderDiffLine(line: string, refLine: string | undefined, highlightClass: string) {
  if (refLine === undefined || line === refLine || line.length + refLine.length > 2000) {
    return line || "\u00a0";
  }
  const diff = computeWordInlineDiff(refLine, line, 2000);
  if (diff.segments.length === 0) return line || "\u00a0";
  const parts: React.ReactNode[] = [];
  let pos = 0;
  for (let i = 0; i < diff.segments.length; i++) {
    const s = diff.segments[i];
    if (s.right_start > pos) parts.push(line.slice(pos, s.right_start));
    if (s.right_end > s.right_start) {
      parts.push(
        <mark key={i} className={highlightClass}>
          {line.slice(s.right_start, s.right_end)}
        </mark>
      );
    }
    pos = Math.max(pos, s.right_end);
  }
  if (pos < line.length) parts.push(line.slice(pos));
  return parts;
}

/**
 * Linear "Review" preset card view: stacks Base, Left, Right, and current Output
 * vertically for focused decision-by-decision conflict resolution.
 */
export function ReviewCardView({
  result,
  review,
  counters,
  readOnly,
  onResolve,
  onEditOutput,
  onToggleReviewed,
  onReset,
  onNoteChange,
  onPrev,
  onNext,
}: ReviewCardViewProps) {
  const seg = review ? result.segments[review.index] : null;

  const avail = useMemo(() => {
    if (!seg) return null;
    return {
      left: isResolutionDisabled(seg, "left"),
      base: isResolutionDisabled(seg, "base"),
      right: isResolutionDisabled(seg, "right"),
      both: isResolutionDisabled(seg, "both"),
    };
  }, [seg]);

  if (!review || !seg || !avail) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-sm text-dv-text-muted">
        Select a segment from the queue to review.
      </div>
    );
  }

  const outLines = resolutionLines(seg, review.resolution);
  const statusLabel = getSegmentStatusLabel(review);
  const isUnresolved = review.resolution.kind === "unresolved";

  return (
    <div
      data-testid="review-card-view"
      className="flex h-full flex-col overflow-y-auto bg-dv-bg p-4 gap-3"
    >
      {/* Card Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dv-border bg-dv-panel px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold text-dv-text">
            Segment {review.index + 1} of {counters.totalSegments}
          </span>
          <span className="rounded bg-dv-bg px-2 py-0.5 text-xs text-dv-text-muted">
            {getChangeTypeLabel(review.changeType)}
          </span>
          {review.auto && (
            <span className="inline-flex items-center gap-0.5 rounded bg-sky-500/15 px-2 py-0.5 text-xs font-medium text-sky-700 dark:text-sky-300">
              <Sparkles size={11} /> Auto
            </span>
          )}
          <span
            className={clsx(
              "rounded px-2 py-0.5 text-xs font-semibold",
              isUnresolved
                ? "bg-red-500/15 text-dv-conflict"
                : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
            )}
          >
            {statusLabel}
          </span>
          <span className="text-xs text-dv-text-muted">
            {formatSegmentRangeSummary(review.ranges)}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onPrev}
            className="toolbar-btn inline-flex items-center gap-1 rounded border border-dv-border px-2 py-1 text-xs"
          >
            <ChevronLeft size={13} /> Previous
          </button>
          <button
            type="button"
            onClick={onNext}
            className="toolbar-btn inline-flex items-center gap-1 rounded border border-dv-border px-2 py-1 text-xs"
          >
            Next <ChevronRight size={13} />
          </button>
        </div>
      </div>

      {/* Stacked Base / Left / Right panes */}
      <div className="grid grid-cols-1 gap-2">
        <section className="rounded-md border border-dv-border bg-dv-panel/50 overflow-hidden">
          <div className="border-b border-dv-border/60 bg-dv-panel px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide text-dv-text-muted">
            Base ({seg.base_lines.length} {seg.base_lines.length === 1 ? "line" : "lines"})
          </div>
          <pre className="p-2 text-xs font-mono overflow-x-auto text-dv-text-muted">
            {seg.base_lines.length === 0 ? "(empty)" : seg.base_lines.join("\n")}
          </pre>
        </section>

        <section className="rounded-md border border-dv-border bg-dv-panel/50 overflow-hidden">
          <div className="border-b border-dv-border/60 bg-dv-panel px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide text-sky-700 dark:text-sky-300">
            Left ({seg.left_lines.length} {seg.left_lines.length === 1 ? "line" : "lines"})
          </div>
          <div className="p-2 text-xs font-mono overflow-x-auto whitespace-pre">
            {seg.left_lines.length === 0 ? (
              <span className="text-dv-text-muted italic">(empty)</span>
            ) : (
              seg.left_lines.map((line, i) => (
                <div key={i}>
                  {renderDiffLine(
                    line,
                    seg.base_lines[i],
                    "rounded-xs bg-amber-400/35 dark:bg-amber-500/35 text-inherit px-px"
                  )}
                </div>
              ))
            )}
          </div>
        </section>

        <section className="rounded-md border border-dv-border bg-dv-panel/50 overflow-hidden">
          <div className="border-b border-dv-border/60 bg-dv-panel px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide text-emerald-700 dark:text-emerald-300">
            Right ({seg.right_lines.length} {seg.right_lines.length === 1 ? "line" : "lines"})
          </div>
          <div className="p-2 text-xs font-mono overflow-x-auto whitespace-pre">
            {seg.right_lines.length === 0 ? (
              <span className="text-dv-text-muted italic">(empty)</span>
            ) : (
              seg.right_lines.map((line, i) => (
                <div key={i}>
                  {renderDiffLine(
                    line,
                    seg.base_lines[i],
                    "rounded-xs bg-emerald-400/35 dark:bg-emerald-500/35 text-inherit px-px"
                  )}
                </div>
              ))
            )}
          </div>
        </section>
      </div>

      {/* Action Bar */}
      <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-dv-border bg-dv-panel px-3 py-2">
        <button
          type="button"
          disabled={readOnly || avail.left.disabled}
          title={readOnly ? "Session is locked" : avail.left.reason ?? "Take Left (Alt+←)"}
          onClick={() => onResolve(review.index, "left")}
          className="toolbar-btn rounded border border-dv-border px-2.5 py-1 text-xs font-medium hover:border-dv-blue disabled:opacity-40"
        >
          Take Left
        </button>
        <button
          type="button"
          disabled={readOnly || avail.base.disabled}
          title={readOnly ? "Session is locked" : avail.base.reason ?? "Take Base (Alt+B)"}
          onClick={() => onResolve(review.index, "base")}
          className="toolbar-btn rounded border border-dv-border px-2.5 py-1 text-xs font-medium hover:border-dv-blue disabled:opacity-40"
        >
          Take Base
        </button>
        <button
          type="button"
          disabled={readOnly || avail.right.disabled}
          title={readOnly ? "Session is locked" : avail.right.reason ?? "Take Right (Alt+→)"}
          onClick={() => onResolve(review.index, "right")}
          className="toolbar-btn rounded border border-dv-border px-2.5 py-1 text-xs font-medium hover:border-dv-blue disabled:opacity-40"
        >
          Take Right
        </button>
        <TakeBothMenu
          leftLines={seg.left_lines}
          rightLines={seg.right_lines}
          disabled={readOnly || avail.both.disabled}
          disabledReason={readOnly ? "Session is locked" : avail.both.reason}
          label="Take Both"
          buttonClassName="px-2.5 py-1 font-medium"
          onSelect={(order) => onResolve(review.index, "both", order)}
        />
        <button
          type="button"
          disabled={readOnly}
          onClick={() => onEditOutput(review.index)}
          className="toolbar-btn inline-flex items-center gap-1 rounded border border-dv-border px-2.5 py-1 text-xs hover:border-dv-blue disabled:opacity-40"
        >
          <Pencil size={12} /> Edit output
        </button>
        <button
          type="button"
          aria-pressed={review.reviewed}
          onClick={() => onToggleReviewed(review.index)}
          className={clsx(
            "toolbar-btn inline-flex items-center gap-1 rounded border px-2.5 py-1 text-xs",
            review.reviewed
              ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
              : "border-dv-border text-dv-text-muted hover:border-dv-blue"
          )}
        >
          <Check size={12} /> {review.reviewed ? "Reviewed" : "Mark reviewed"}
        </button>
        <button
          type="button"
          disabled={readOnly}
          onClick={() => onReset(review.index)}
          className="toolbar-btn inline-flex items-center gap-1 rounded border border-dv-border px-2.5 py-1 text-xs text-dv-text-muted hover:border-dv-blue disabled:opacity-40"
        >
          <RotateCcw size={12} /> Reset
        </button>
      </div>

      {/* Output Preview + Optional Note */}
      <section className="rounded-md border border-dv-border bg-dv-panel/50 overflow-hidden">
        <div className="border-b border-dv-border/60 bg-dv-panel px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide text-dv-text-muted">
          Resulting Output ({outLines.length} {outLines.length === 1 ? "line" : "lines"})
        </div>
        <pre className="p-2 text-xs font-mono overflow-x-auto text-dv-text">
          {isUnresolved
            ? "(unresolved conflict — choose a side or edit output)"
            : outLines.length === 0
              ? "(empty)"
              : outLines.join("\n")}
        </pre>
      </section>

      <div className="flex items-center gap-2">
        <label htmlFor="segment-review-note" className="text-xs text-dv-text-muted shrink-0">
          Report note:
        </label>
        <input
          id="segment-review-note"
          data-testid="review-card-note"
          type="text"
          disabled={readOnly}
          value={review.note ?? ""}
          onChange={(e) => onNoteChange(review.index, e.target.value)}
          placeholder="Optional note included in the merge report..."
          className="flex-1 rounded border border-dv-border bg-dv-bg px-2 py-1 text-xs text-dv-text focus:border-dv-blue focus:outline-none disabled:opacity-50"
        />
      </div>
    </div>
  );
}
