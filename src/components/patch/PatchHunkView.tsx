import { useMemo, useState } from "react";
import { clsx } from "clsx";
import { Check, ChevronDown, Copy, Slash } from "lucide-react";
import {
  buildSideBySideHunkRows,
  type HunkResult,
  type PatchHunk,
  type SideBySidePatchLineRow,
} from "@/lib/patch";
import type { InlineDiff } from "@/types";

interface PatchHunkViewProps {
  hunk: PatchHunk;
  hunkIndex: number;
  hunkResult?: HunkResult;
  skipped: boolean;
  collapseContext: boolean;
  highlighted?: boolean;
  onToggleSkip: (hunkIndex: number) => void;
  onCopyHunk: (hunk: PatchHunk) => void;
  hunkRef?: (el: HTMLElement | null) => void;
}

export function renderInlineSegments(
  text: string | null,
  side: "left" | "right",
  diffs?: InlineDiff[]
) {
  if (text === null) return "\u00a0";
  if (!diffs || diffs.length === 0) return text || "\u00a0";
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  diffs.forEach((seg, idx) => {
    const start = side === "left" ? seg.left_start : seg.right_start;
    const end = side === "left" ? seg.left_end : seg.right_end;
    if (start > cursor) {
      parts.push(<span key={`eq-${idx}`}>{text.slice(cursor, start)}</span>);
    }
    if (end > start) {
      parts.push(
        <span key={`diff-${idx}`} className="diff-inline-highlight">
          {text.slice(start, end)}
        </span>
      );
    }
    cursor = Math.max(cursor, end);
  });
  if (cursor < text.length) {
    parts.push(<span key="tail">{text.slice(cursor)}</span>);
  }
  return parts.length > 0 ? parts : "\u00a0";
}

function HunkStatusBadge({ result, skipped }: { result?: HunkResult; skipped: boolean }) {
  if (skipped) {
    return (
      <span className="rounded bg-tc-border/60 px-1.5 py-0.5 text-[10px] font-medium text-tc-text-muted">
        Skipped
      </span>
    );
  }
  if (!result) return null;
  if (result.status === "applied") {
    return (
      <span className="rounded bg-tc-equal/15 px-1.5 py-0.5 text-[10px] font-medium text-tc-equal">
        {result.fuzz ? `Applies (fuzz L${result.fuzz})` : "Applies cleanly"}
      </span>
    );
  }
  if (result.status === "offset") {
    const sign = (result.offset ?? 0) >= 0 ? "+" : "";
    return (
      <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
        Offset {sign}
        {result.offset ?? 0}
        {result.fuzz ? ` · fuzz L${result.fuzz}` : ""}
      </span>
    );
  }
  if (result.status === "already-applied") {
    return (
      <span className="rounded bg-tc-blue/15 px-1.5 py-0.5 text-[10px] font-medium text-tc-blue">
        Already applied
      </span>
    );
  }
  return (
    <span
      className="rounded bg-tc-diff/15 px-1.5 py-0.5 text-[10px] font-medium text-tc-diff"
      title={result.reason}
    >
      Rejected{result.reason ? `: ${result.reason}` : ""}
    </span>
  );
}

function SideBySideLine({ row }: { row: SideBySidePatchLineRow }) {
  const leftCls =
    row.change === "remove"
      ? "diff-deleted-left"
      : row.change === "modify"
        ? "diff-modified-left"
        : row.oldText === null
          ? "diff-eof-crosshatch"
          : "diff-equal";
  const rightCls =
    row.change === "add"
      ? "diff-added-right"
      : row.change === "modify"
        ? "diff-modified-right"
        : row.newText === null
          ? "diff-eof-crosshatch"
          : "diff-equal";

  return (
    <div className="grid grid-cols-2 divide-x divide-tc-border/60 font-mono text-xs leading-5">
      <div className={clsx("flex min-w-0", leftCls)}>
        <span className="w-11 shrink-0 select-none border-r border-tc-border/40 pr-2 text-right text-[11px] text-tc-text-muted tabular-nums">
          {row.oldLine ?? ""}
        </span>
        <span className="w-4 shrink-0 select-none text-center text-tc-text-muted">
          {row.change === "remove" || row.change === "modify" ? "-" : " "}
        </span>
        <span className="min-w-0 flex-1 whitespace-pre-wrap break-all pr-2">
          {renderInlineSegments(row.oldText, "left", row.inlineDiffs)}
        </span>
      </div>
      <div className={clsx("flex min-w-0", rightCls)}>
        <span className="w-11 shrink-0 select-none border-r border-tc-border/40 pr-2 text-right text-[11px] text-tc-text-muted tabular-nums">
          {row.newLine ?? ""}
        </span>
        <span className="w-4 shrink-0 select-none text-center text-tc-text-muted">
          {row.change === "add" || row.change === "modify" ? "+" : " "}
        </span>
        <span className="min-w-0 flex-1 whitespace-pre-wrap break-all pr-2">
          {renderInlineSegments(row.newText, "right", row.inlineDiffs)}
        </span>
      </div>
    </div>
  );
}

export function PatchHunkView({
  hunk,
  hunkIndex,
  hunkResult,
  skipped,
  collapseContext,
  highlighted,
  onToggleSkip,
  onCopyHunk,
  hunkRef,
}: PatchHunkViewProps) {
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [copied, setCopied] = useState(false);

  const rows = useMemo(
    () =>
      buildSideBySideHunkRows(hunk, {
        collapseThreshold: collapseContext ? 6 : 0,
        keepContext: 2,
        expandedIds,
        idPrefix: `h${hunkIndex}`,
      }),
    [hunk, collapseContext, expandedIds, hunkIndex]
  );

  const handleCopy = () => {
    onCopyHunk(hunk);
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  const range = (s: number, c: number) => (c === 1 ? `${s}` : `${s},${c}`);
  const headerText = `@@ -${range(hunk.oldStart, hunk.oldCount)} +${range(hunk.newStart, hunk.newCount)} @@${hunk.heading ? " " + hunk.heading : ""}`;

  return (
    <section
      ref={hunkRef}
      data-testid={`patch-hunk-${hunkIndex}`}
      data-hunk-status={skipped ? "skipped" : hunkResult?.status ?? "pending"}
      className={clsx(
        "overflow-hidden rounded-lg border bg-tc-panel/40",
        highlighted
          ? "border-tc-blue ring-2 ring-tc-blue/30"
          : hunkResult?.status === "rejected" && !skipped
            ? "border-tc-diff/50"
            : "border-tc-border",
        skipped && "opacity-60"
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-tc-border bg-tc-blue/5 px-3 py-1.5 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono text-[11px] font-medium text-tc-blue">
            {headerText}
          </span>
          <HunkStatusBadge result={hunkResult} skipped={skipped} />
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid={`hunk-toggle-${hunkIndex}`}
            aria-pressed={!skipped}
            onClick={() => onToggleSkip(hunkIndex)}
            title={skipped ? "Include this hunk when applying" : "Skip this hunk when applying"}
            className={clsx(
              "toolbar-btn flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium",
              skipped
                ? "border-tc-border text-tc-text-muted hover:text-tc-text"
                : "border-tc-equal/40 bg-tc-equal/10 text-tc-equal"
            )}
          >
            {skipped ? (
              <>
                <Slash size={11} /> Skipped
              </>
            ) : (
              <>
                <Check size={11} /> Apply
              </>
            )}
          </button>
          <button
            type="button"
            data-testid={`hunk-copy-${hunkIndex}`}
            onClick={handleCopy}
            title="Copy hunk as unified diff"
            className="toolbar-btn flex items-center gap-1 rounded border border-tc-border px-2 py-0.5 text-[11px] text-tc-text-muted hover:text-tc-text"
          >
            <Copy size={11} /> {copied ? "Copied" : "Copy"}
          </button>
        </div>
      </div>

      <div className="divide-y divide-tc-border/20">
        {rows.map((row, rIdx) => {
          if (row.kind === "collapsed") {
            return (
              <button
                key={row.id}
                type="button"
                data-testid={`expand-context-${row.id}`}
                onClick={() =>
                  setExpandedIds((prev) => {
                    const next = new Set(prev);
                    next.add(row.id);
                    return next;
                  })
                }
                className="flex w-full items-center justify-center gap-1.5 bg-tc-panel/80 py-1 text-[11px] text-tc-text-muted hover:bg-tc-blue/10 hover:text-tc-blue"
              >
                <ChevronDown size={12} /> Expand {row.count} unchanged line{row.count === 1 ? "" : "s"}
              </button>
            );
          }
          return <SideBySideLine key={rIdx} row={row} />;
        })}
      </div>

      {(hunk.oldNoNewline || hunk.newNoNewline) && (
        <div className="grid grid-cols-2 divide-x divide-tc-border/60 border-t border-tc-border/40 bg-tc-panel/50 px-3 py-0.5 font-mono text-[10px] italic text-tc-text-muted">
          <div>{hunk.oldNoNewline ? "\\ No newline at end of file" : ""}</div>
          <div className="pl-2">{hunk.newNoNewline ? "\\ No newline at end of file" : ""}</div>
        </div>
      )}
    </section>
  );
}
