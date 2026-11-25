import type { DiffLine } from "@/types";
import { computeLineStarts, getLineRange } from "./document";
import type { DiffDecorationKind, InlineDecorationRange, SideDecorations } from "./types";

export const EMPTY_DECORATIONS: SideDecorations = {
  lineClasses: new Map(),
  inlineRanges: [],
};

/**
 * Convert `DiffLine[]` for one side into `SideDecorations` with 1-based line
 * classes and document-offset inline ranges strictly clamped to line bounds.
 */
export function buildSideDecorations(
  lines: DiffLine[],
  side: "left" | "right",
  doc: string,
  currentRowIndex?: number
): SideDecorations {
  const lineClasses = new Map<number, DiffDecorationKind>();
  const inlineRanges: InlineDecorationRange[] = [];
  const starts = computeLineStarts(doc);
  let currentLine: number | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = side === "left" ? line.line_number_left : line.line_number_right;
    if (lineNo === null || lineNo < 1 || lineNo > starts.length) continue;

    if (currentRowIndex !== undefined && i === currentRowIndex) {
      currentLine = lineNo;
    }

    const kind = line.change_type;
    if (kind !== "equal") {
      lineClasses.set(lineNo, kind);
    }

    if (kind === "modified" && line.inline_diffs.length > 0) {
      const { from: lineFrom, to: lineTo } = getLineRange(doc, starts, lineNo);
      const lineLen = lineTo - lineFrom;
      for (let j = 0; j < line.inline_diffs.length; j++) {
        const d = line.inline_diffs[j];
        const relStart = side === "left" ? d.left_start : d.right_start;
        const relEnd = side === "left" ? d.left_end : d.right_end;
        const clampedStart = Math.max(0, Math.min(lineLen, relStart));
        const clampedEnd = Math.max(clampedStart, Math.min(lineLen, relEnd));
        if (clampedEnd > clampedStart) {
          inlineRanges.push({
            from: lineFrom + clampedStart,
            to: lineFrom + clampedEnd,
            kind: "modified",
          });
        }
      }
    }
  }

  return {
    lineClasses,
    inlineRanges,
    currentLine,
  };
}
