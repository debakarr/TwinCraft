import { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import {
  DEFAULT_DIFF_OPTIONS,
  InvalidAlignmentError,
  InvalidDiffPatternError,
  compileNeverAlignPatterns,
  mergeDiffOptions,
  resolveAlignments,
  type AlignmentCommand,
  type DiffAlgorithm,
  type DiffOptions,
  type WordSegmenterKind,
} from "@/lib/diff";
import {
  SlidersHorizontal,
  Link2,
  Focus,
  Unlink,
  MoveVertical,
  X,
} from "lucide-react";
import { clsx } from "clsx";

export interface LineRangeSelection {
  /** 1-based inclusive start line number. */
  start: number;
  /** 1-based inclusive end line number. */
  end: number;
}

const VALID_ALGORITHMS = new Set<DiffAlgorithm>([
  "auto",
  "myers",
  "patience",
  "histogram",
  "anchor",
]);

const VALID_SEGMENTERS = new Set<WordSegmenterKind>(["whitespace", "intl"]);

export function readPersistedDiffOptions(
  sessionOptions?: Record<string, unknown>
): DiffOptions {
  if (!sessionOptions || typeof sessionOptions !== "object") {
    return mergeDiffOptions();
  }
  const raw =
    sessionOptions.diffOptions && typeof sessionOptions.diffOptions === "object"
      ? (sessionOptions.diffOptions as Record<string, unknown>)
      : {};
  const rawAlignments = Array.isArray(sessionOptions.alignments)
    ? sessionOptions.alignments
    : Array.isArray(raw.alignments)
      ? raw.alignments
      : [];

  const alignments: AlignmentCommand[] = [];
  for (const item of rawAlignments) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.kind !== "pair" && rec.kind !== "isolate" && rec.kind !== "unalign") continue;
    if (
      !Array.isArray(rec.left) ||
      rec.left.length !== 2 ||
      !Array.isArray(rec.right) ||
      rec.right.length !== 2
    ) {
      continue;
    }
    const [ls, le] = rec.left;
    const [rs, re] = rec.right;
    if (
      typeof ls === "number" &&
      typeof le === "number" &&
      typeof rs === "number" &&
      typeof re === "number" &&
      Number.isInteger(ls) &&
      Number.isInteger(le) &&
      Number.isInteger(rs) &&
      Number.isInteger(re)
    ) {
      alignments.push({ kind: rec.kind, left: [ls, le], right: [rs, re] });
    }
  }

  const algorithm =
    typeof raw.algorithm === "string" && VALID_ALGORITHMS.has(raw.algorithm as DiffAlgorithm)
      ? (raw.algorithm as DiffAlgorithm)
      : DEFAULT_DIFF_OPTIONS.algorithm;
  const wordSegmenter =
    typeof raw.wordSegmenter === "string" &&
    VALID_SEGMENTERS.has(raw.wordSegmenter as WordSegmenterKind)
      ? (raw.wordSegmenter as WordSegmenterKind)
      : DEFAULT_DIFF_OPTIONS.wordSegmenter;
  const neverAlign = Array.isArray(raw.neverAlign)
    ? raw.neverAlign.filter((s): s is string => typeof s === "string" && s.length > 0)
    : [];

  return mergeDiffOptions({
    algorithm,
    timeoutMs: typeof raw.timeoutMs === "number" ? raw.timeoutMs : DEFAULT_DIFF_OPTIONS.timeoutMs,
    skewTolerance:
      typeof raw.skewTolerance === "number"
        ? raw.skewTolerance
        : DEFAULT_DIFF_OPTIONS.skewTolerance,
    closeness: typeof raw.closeness === "number" ? raw.closeness : DEFAULT_DIFF_OPTIONS.closeness,
    neverAlign,
    detectMoves: typeof raw.detectMoves === "boolean" ? raw.detectMoves : false,
    wordSegmenter,
    alignments,
  });
}

export interface DiffStrategyControlsProps {
  diffOptions: DiffOptions;
  onChangeDiffOptions: (next: DiffOptions) => void;
  leftSelection: LineRangeSelection | null;
  rightSelection: LineRangeSelection | null;
  onChangeLeftSelection: (sel: LineRangeSelection | null) => void;
  onChangeRightSelection: (sel: LineRangeSelection | null) => void;
  totalLeftLines: number;
  totalRightLines: number;
  disabled?: boolean;
}

export function DiffStrategyControls({
  diffOptions,
  onChangeDiffOptions,
  leftSelection,
  rightSelection,
  onChangeLeftSelection,
  onChangeRightSelection,
  totalLeftLines,
  totalRightLines,
  disabled,
}: DiffStrategyControlsProps) {
  const [open, setOpen] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number } | null>(null);
  const [neverAlignDraft, setNeverAlignDraft] = useState(() =>
    diffOptions.neverAlign.join("\n")
  );
  const [panelError, setPanelError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setNeverAlignDraft(diffOptions.neverAlign.join("\n"));
  }, [diffOptions.neverAlign]);

  useEffect(() => {
    if (!open) return;
    const updatePos = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = 320;
      const left = Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width));
      setPopoverPos({ top: rect.bottom + 6, left });
    };
    updatePos();
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        containerRef.current?.contains(target) ||
        popoverRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("resize", updatePos);
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("resize", updatePos);
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const applyAlignmentCommand = (kind: AlignmentCommand["kind"]) => {
    setPanelError(null);
    if (!leftSelection || !rightSelection) {
      setPanelError("Select a line range on both Left and Right panes first.");
      return;
    }
    const ls = Math.min(leftSelection.start, leftSelection.end) - 1;
    const le = Math.max(leftSelection.start, leftSelection.end);
    const rs = Math.min(rightSelection.start, rightSelection.end) - 1;
    const re = Math.max(rightSelection.start, rightSelection.end);
    const cmd: AlignmentCommand = { kind, left: [ls, le], right: [rs, re] };
    const candidate = [...diffOptions.alignments, cmd];
    try {
      const resolved = resolveAlignments(
        candidate,
        Math.max(0, totalLeftLines),
        Math.max(0, totalRightLines)
      );
      onChangeDiffOptions({
        ...diffOptions,
        alignments: resolved,
      });
    } catch (err) {
      if (err instanceof InvalidAlignmentError) {
        setPanelError(err.message);
      } else {
        setPanelError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const removeAlignmentAt = (index: number) => {
    setPanelError(null);
    const next = diffOptions.alignments.filter((_, i) => i !== index);
    onChangeDiffOptions({ ...diffOptions, alignments: next });
  };

  const applyNeverAlign = () => {
    setPanelError(null);
    const patterns = neverAlignDraft
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    try {
      compileNeverAlignPatterns(patterns);
      onChangeDiffOptions({ ...diffOptions, neverAlign: patterns });
    } catch (err) {
      if (err instanceof InvalidDiffPatternError) {
        setPanelError(err.message);
      } else {
        setPanelError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const hasBothSelections = leftSelection !== null && rightSelection !== null;
  const activeCount = diffOptions.alignments.length;

  return (
    <div ref={containerRef} className="relative flex items-center gap-1">
      <select
        aria-label="Diff algorithm"
        data-testid="diff-algorithm-select"
        title="Diff algorithm"
        disabled={disabled}
        value={diffOptions.algorithm}
        onChange={(e) =>
          onChangeDiffOptions({
            ...diffOptions,
            algorithm: e.target.value as DiffAlgorithm,
          })
        }
        className="h-7 rounded-md border border-bc-border bg-bc-panel px-2 text-xs text-bc-text focus:outline-none focus:ring-1 focus:ring-bc-blue disabled:opacity-40"
      >
        <option value="auto">Algo: Auto</option>
        <option value="patience">Algo: Patience</option>
        <option value="myers">Algo: Myers</option>
        <option value="histogram">Algo: Histogram</option>
        <option value="anchor">Algo: Anchor</option>
      </select>

      <button
        type="button"
        title="Detect moved blocks"
        aria-label="Moves: detect moved blocks"
        aria-pressed={diffOptions.detectMoves}
        data-testid="detect-moves-toggle"
        disabled={disabled}
        onClick={() =>
          onChangeDiffOptions({
            ...diffOptions,
            detectMoves: !diffOptions.detectMoves,
          })
        }
        className={clsx(
          "toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
          diffOptions.detectMoves
            ? "bg-bc-blue/10 text-bc-blue ring-1 ring-bc-blue/20"
            : "text-bc-text-muted hover:text-bc-text",
          disabled && "cursor-not-allowed opacity-40"
        )}
      >
        <MoveVertical size={14} />
        Moves
      </button>

      <button
        ref={triggerRef}
        type="button"
        title="Diff strategy and alignment controls"
        aria-label="Align: diff strategy and alignment controls"
        aria-expanded={open}
        data-testid="diff-alignment-menu-btn"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        className={clsx(
          "toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
          open || activeCount > 0
            ? "bg-bc-blue/10 text-bc-blue ring-1 ring-bc-blue/20"
            : "text-bc-text-muted hover:text-bc-text",
          disabled && "cursor-not-allowed opacity-40"
        )}
      >
        <SlidersHorizontal size={14} />
        Align{activeCount > 0 ? ` (${activeCount})` : ""}
      </button>

      {open && popoverPos && createPortal(
        <div
          ref={popoverRef}
          role="dialog"
          aria-label="Diff strategy and alignment settings"
          data-testid="diff-alignment-popover"
          style={{ position: "fixed", top: popoverPos.top, left: popoverPos.left }}
          className="z-50 w-80 rounded-lg border border-bc-border bg-bc-panel p-3 text-xs text-bc-text shadow-xl"
        >
          <div className="mb-2 flex items-center justify-between">
            <span className="font-semibold">Strategy & Alignment</span>
            <button
              type="button"
              aria-label="Close alignment settings"
              onClick={() => setOpen(false)}
              className="rounded p-0.5 text-bc-text-muted hover:text-bc-text"
            >
              <X size={14} />
            </button>
          </div>

          <div className="space-y-2.5">
            <div className="grid grid-cols-2 gap-2">
              <label className="flex flex-col gap-1">
                <span className="text-bc-text-muted">
                  Closeness ({diffOptions.closeness.toFixed(2)})
                </span>
                <input
                  type="range"
                  aria-label="Closeness threshold"
                  data-testid="diff-closeness-input"
                  min={0}
                  max={1}
                  step={0.05}
                  value={diffOptions.closeness}
                  onChange={(e) =>
                    onChangeDiffOptions({
                      ...diffOptions,
                      closeness: Number(e.target.value),
                    })
                  }
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-bc-text-muted">Skew tolerance</span>
                <input
                  type="number"
                  aria-label="Skew tolerance"
                  data-testid="diff-skew-input"
                  min={0}
                  max={64}
                  value={diffOptions.skewTolerance}
                  onChange={(e) =>
                    onChangeDiffOptions({
                      ...diffOptions,
                      skewTolerance: Math.max(0, Math.min(64, Number(e.target.value) || 0)),
                    })
                  }
                  className="rounded border border-bc-border bg-bc-bg px-2 py-1 text-xs"
                />
              </label>
            </div>

            <label className="flex items-center justify-between gap-2">
              <span className="text-bc-text-muted">Word segmenter</span>
              <select
                aria-label="Word segmenter"
                data-testid="word-segmenter-select"
                value={diffOptions.wordSegmenter}
                onChange={(e) =>
                  onChangeDiffOptions({
                    ...diffOptions,
                    wordSegmenter: e.target.value as WordSegmenterKind,
                  })
                }
                className="rounded border border-bc-border bg-bc-bg px-2 py-1 text-xs"
              >
                <option value="whitespace">Whitespace (Code)</option>
                <option value="intl">Intl.Segmenter (CJK / Unicode)</option>
              </select>
            </label>

            <div className="flex flex-col gap-1">
              <span className="text-bc-text-muted">Never-align regexes (one per line)</span>
              <div className="flex gap-1">
                <textarea
                  aria-label="Never align regexes"
                  data-testid="never-align-input"
                  rows={2}
                  value={neverAlignDraft}
                  onChange={(e) => setNeverAlignDraft(e.target.value)}
                  placeholder="e.g. ^\s*[{}]\s*$"
                  className="flex-1 rounded border border-bc-border bg-bc-bg px-2 py-1 font-mono text-[11px]"
                />
                <button
                  type="button"
                  onClick={applyNeverAlign}
                  className="self-end rounded border border-bc-border bg-bc-bg px-2 py-1 text-xs hover:border-bc-blue hover:text-bc-blue"
                >
                  Apply
                </button>
              </div>
            </div>

            <div className="border-t border-bc-border pt-2">
              <div className="mb-1.5 font-medium text-bc-text-muted">
                Manual alignment (1-based line ranges)
              </div>
              <div className="mb-2 grid grid-cols-2 gap-2">
                <div className="flex items-center gap-1">
                  <span className="text-bc-text-muted">L:</span>
                  <input
                    type="number"
                    aria-label="Left start line"
                    data-testid="align-left-start"
                    min={1}
                    max={Math.max(1, totalLeftLines)}
                    value={leftSelection?.start ?? ""}
                    placeholder="start"
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (!v) {
                        onChangeLeftSelection(null);
                      } else {
                        onChangeLeftSelection({
                          start: v,
                          end: Math.max(v, leftSelection?.end ?? v),
                        });
                      }
                    }}
                    className="w-14 rounded border border-bc-border bg-bc-bg px-1.5 py-0.5 text-xs"
                  />
                  <span>–</span>
                  <input
                    type="number"
                    aria-label="Left end line"
                    data-testid="align-left-end"
                    min={1}
                    max={Math.max(1, totalLeftLines)}
                    value={leftSelection?.end ?? ""}
                    placeholder="end"
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (!v) {
                        onChangeLeftSelection(null);
                      } else {
                        onChangeLeftSelection({
                          start: Math.min(leftSelection?.start ?? v, v),
                          end: v,
                        });
                      }
                    }}
                    className="w-14 rounded border border-bc-border bg-bc-bg px-1.5 py-0.5 text-xs"
                  />
                </div>
                <div className="flex items-center gap-1">
                  <span className="text-bc-text-muted">R:</span>
                  <input
                    type="number"
                    aria-label="Right start line"
                    data-testid="align-right-start"
                    min={1}
                    max={Math.max(1, totalRightLines)}
                    value={rightSelection?.start ?? ""}
                    placeholder="start"
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (!v) {
                        onChangeRightSelection(null);
                      } else {
                        onChangeRightSelection({
                          start: v,
                          end: Math.max(v, rightSelection?.end ?? v),
                        });
                      }
                    }}
                    className="w-14 rounded border border-bc-border bg-bc-bg px-1.5 py-0.5 text-xs"
                  />
                  <span>–</span>
                  <input
                    type="number"
                    aria-label="Right end line"
                    data-testid="align-right-end"
                    min={1}
                    max={Math.max(1, totalRightLines)}
                    value={rightSelection?.end ?? ""}
                    placeholder="end"
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (!v) {
                        onChangeRightSelection(null);
                      } else {
                        onChangeRightSelection({
                          start: Math.min(rightSelection?.start ?? v, v),
                          end: v,
                        });
                      }
                    }}
                    className="w-14 rounded border border-bc-border bg-bc-bg px-1.5 py-0.5 text-xs"
                  />
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  data-testid="align-pair-btn"
                  disabled={!hasBothSelections}
                  onClick={() => applyAlignmentCommand("pair")}
                  className="inline-flex items-center gap-1 rounded border border-bc-border bg-bc-bg px-2 py-1 text-xs hover:border-bc-blue hover:text-bc-blue disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Link2 size={12} /> Align selection
                </button>
                <button
                  type="button"
                  data-testid="align-isolate-btn"
                  disabled={!hasBothSelections}
                  onClick={() => applyAlignmentCommand("isolate")}
                  className="inline-flex items-center gap-1 rounded border border-bc-border bg-bc-bg px-2 py-1 text-xs hover:border-bc-blue hover:text-bc-blue disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Focus size={12} /> Isolate selection
                </button>
                <button
                  type="button"
                  data-testid="align-unalign-btn"
                  disabled={!hasBothSelections && activeCount === 0}
                  onClick={() => {
                    if (hasBothSelections) {
                      applyAlignmentCommand("unalign");
                    } else {
                      onChangeDiffOptions({ ...diffOptions, alignments: [] });
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded border border-bc-border bg-bc-bg px-2 py-1 text-xs hover:border-bc-diff hover:text-bc-diff disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Unlink size={12} /> Unalign
                </button>
              </div>

              {panelError && (
                <div role="alert" data-testid="align-error" className="mt-1.5 text-bc-diff">
                  {panelError}
                </div>
              )}

              {activeCount > 0 && (
                <ul data-testid="active-alignments-list" className="mt-2 space-y-1">
                  {diffOptions.alignments.map((cmd, idx) => (
                    <li
                      key={`${cmd.kind}-${cmd.left[0]}-${cmd.left[1]}-${cmd.right[0]}-${cmd.right[1]}-${idx}`}
                      className="flex items-center justify-between rounded bg-bc-bg px-2 py-1 text-[11px]"
                    >
                      <span>
                        <strong className="capitalize">{cmd.kind}</strong>: L{cmd.left[0] + 1}–
                        {cmd.left[1]} ↔ R{cmd.right[0] + 1}–{cmd.right[1]}
                      </span>
                      <button
                        type="button"
                        aria-label={`Remove alignment ${idx + 1}`}
                        onClick={() => removeAlignmentAt(idx)}
                        className="rounded p-0.5 text-bc-text-muted hover:text-bc-diff"
                      >
                        <X size={12} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
