import type { MergeChangeType, MergeResult, MergeSegment } from "@/types";
import { applyTextChange, computeLineStarts, offsetToLineCol } from "./document";
import type { DiffDecorationKind, SideDecorations, TextChange } from "./types";

/** Half-open 0-based line range `[startLine, endLine)` for one merge segment in the output doc. */
export interface MergeSegmentRange {
  segIdx: number;
  startLine: number;
  endLine: number;
  changeType: MergeChangeType;
  resolved: boolean;
}

export function buildConflictMarkerLines(seg: MergeSegment): string[] {
  return [
    "<<<<<<< LEFT",
    ...seg.left_lines,
    "=======",
    ...seg.right_lines,
    ">>>>>>> RIGHT",
  ];
}

/**
 * Build the initial editable output document and per-segment line ranges for `MergeResult`.
 * When `forceMarkers` is false, matches `mergedText(result)` exactly (unresolved conflicts have
 * empty `[line, line)` ranges represented by decorations). When `forceMarkers` is true, inserts
 * standard conflict markers into the output doc.
 */
export function buildInitialMergeOutput(
  result: MergeResult,
  forceMarkers = false
): { doc: string; ranges: MergeSegmentRange[] } {
  const lines: string[] = [];
  const ranges: MergeSegmentRange[] = [];

  for (let i = 0; i < result.segments.length; i++) {
    const seg = result.segments[i];
    const startLine = lines.length;
    const segLines = !seg.resolved && forceMarkers ? buildConflictMarkerLines(seg) : seg.output;
    for (let k = 0; k < segLines.length; k++) {
      lines.push(segLines[k]);
    }
    ranges.push({
      segIdx: i,
      startLine,
      endLine: lines.length,
      changeType: seg.change_type,
      resolved: seg.resolved,
    });
  }

  const doc = lines.join("\n") + (result.trailing_newline && lines.length > 0 ? "\n" : "");
  return { doc, ranges };
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

/**
 * Recompute every segment's `[startLine, endLine)` range after an arbitrary text change
 * in the output document so subsequent Take actions replace the exact shifted lines.
 */
export function remapSegmentRanges(
  ranges: MergeSegmentRange[],
  oldDoc: string,
  change: TextChange
): MergeSegmentRange[] {
  const oldStarts = computeLineStarts(oldDoc);
  const editStartLine = offsetToLineCol(oldStarts, change.from).line - 1; // 0-based
  const removedNewlines = countNewlines(oldDoc.slice(change.from, change.to));
  const insertedNewlines = countNewlines(change.insert);
  const lineDelta = insertedNewlines - removedNewlines;
  const editEndLine = editStartLine + removedNewlines;

  if (lineDelta === 0) return ranges;

  return ranges.map((r) => {
    // Segment strictly before the edit: untouched.
    if (r.endLine < editStartLine) return r;
    if (r.endLine === editStartLine && r.startLine < editStartLine) return r;

    // Segment strictly after the edit: shift both bounds by lineDelta.
    if (r.startLine > editEndLine) {
      return {
        ...r,
        startLine: Math.max(0, r.startLine + lineDelta),
        endLine: Math.max(0, r.endLine + lineDelta),
      };
    }

    // Empty segment located exactly at or after the edit start:
    if (r.startLine === r.endLine) {
      if (r.startLine > editStartLine) {
        const shifted = Math.max(editStartLine, r.startLine + lineDelta);
        return { ...r, startLine: shifted, endLine: shifted };
      }
      return r;
    }

    // Edit starts inside or overlaps this segment: adjust endLine (and startLine if edit started before).
    const nextStart = r.startLine <= editStartLine ? r.startLine : Math.max(editStartLine, r.startLine + lineDelta);
    const nextEnd = Math.max(nextStart, r.endLine + lineDelta);
    return {
      ...r,
      startLine: nextStart,
      endLine: nextEnd,
    };
  });
}

function splitLogicalLines(doc: string): { lines: string[]; hasTrailingNewline: boolean } {
  if (doc.length === 0) return { lines: [], hasTrailingNewline: false };
  const hasTrailingNewline = doc.endsWith("\n");
  const body = hasTrailingNewline ? doc.slice(0, -1) : doc;
  return {
    lines: body.length === 0 && !hasTrailingNewline ? [] : body.split("\n"),
    hasTrailingNewline,
  };
}

/**
 * Transactionally replace segment `segIdx`'s current output range with `replacementLines`,
 * preserving manual edits in all other segments and returning `{ doc, change, ranges }`.
 */
export function applySegmentTakeToDoc(
  doc: string,
  ranges: MergeSegmentRange[],
  segIdx: number,
  replacementLines: string[],
  defaultTrailingNewline: boolean
): { doc: string; change: TextChange; ranges: MergeSegmentRange[] } | null {
  const target = ranges.find((r) => r.segIdx === segIdx);
  if (!target) return null;

  const { lines, hasTrailingNewline } = splitLogicalLines(doc);
  const start = Math.max(0, Math.min(lines.length, target.startLine));
  const end = Math.max(start, Math.min(lines.length, target.endLine));

  const oldCount = end - start;
  const newCount = replacementLines.length;
  const lineDelta = newCount - oldCount;

  const nextLines = [
    ...lines.slice(0, start),
    ...replacementLines,
    ...lines.slice(end),
  ];

  const trailing = doc.length > 0 ? hasTrailingNewline : defaultTrailingNewline;
  const nextDoc = nextLines.join("\n") + (trailing && nextLines.length > 0 ? "\n" : "");

  // Compute exact minimal character-level TextChange so UndoStack stays delta-compact.
  const oldStarts = computeLineStarts(doc);
  let from = start < oldStarts.length ? oldStarts[start] : doc.length;
  let to = end < oldStarts.length ? oldStarts[end] : doc.length;

  // Fallback to prefix/suffix diff if trailing newline boundaries shifted.
  let insert = replacementLines.join("\n");
  if (replacementLines.length > 0 && end < lines.length) {
    insert += "\n";
  } else if (replacementLines.length > 0 && end === lines.length && trailing) {
    insert += "\n";
  }

  // Verify exact reconstruction; if edge case (e.g. empty doc or inserting at EOF without prior \n),
  // compute exact minimal splice directly against `nextDoc`.
  if (applyTextChange(doc, { from, to, insert }) !== nextDoc) {
    let p = 0;
    const minLen = Math.min(doc.length, nextDoc.length);
    while (p < minLen && doc.charCodeAt(p) === nextDoc.charCodeAt(p)) p++;
    let oldE = doc.length;
    let newE = nextDoc.length;
    while (oldE > p && newE > p && doc.charCodeAt(oldE - 1) === nextDoc.charCodeAt(newE - 1)) {
      oldE--;
      newE--;
    }
    from = p;
    to = oldE;
    insert = nextDoc.slice(p, newE);
  }

  const nextRanges = ranges.map((r) => {
    if (r.segIdx === segIdx) {
      return {
        ...r,
        startLine: start,
        endLine: start + newCount,
        resolved: true,
      };
    }
    if (r.segIdx > segIdx) {
      return {
        ...r,
        startLine: Math.max(0, r.startLine + lineDelta),
        endLine: Math.max(0, r.endLine + lineDelta),
      };
    }
    return r;
  });

  return {
    doc: nextDoc,
    change: { from, to, insert },
    ranges: nextRanges,
  };
}

/** Build `SideDecorations` for the merge output `EditorPane` from current segment ranges. */
export function buildMergeOutputDecorations(
  ranges: MergeSegmentRange[],
  currentConflictSegIdx?: number
): SideDecorations {
  const lineClasses = new Map<number, DiffDecorationKind>();
  let currentLine: number | undefined;

  for (const r of ranges) {
    if (r.segIdx === currentConflictSegIdx) {
      currentLine = r.startLine + 1;
    }
    if (r.changeType === "stable") continue;
    let kind: DiffDecorationKind = "modified";
    if (!r.resolved) kind = "deleted";
    else if (r.changeType === "right_changed") kind = "inserted";
    else if (r.changeType === "left_changed" || r.changeType === "conflict") kind = "modified";
    else if (r.changeType === "both_same") kind = "inserted";

    if (r.startLine === r.endLine) {
      // Unresolved conflict with 0 output lines: decorate anchor line so conflict location is visible.
      if (!r.resolved) {
        lineClasses.set(r.startLine + 1, "deleted");
      }
      continue;
    }
    for (let line = r.startLine; line < r.endLine; line++) {
      lineClasses.set(line + 1, kind);
    }
  }

  return {
    lineClasses,
    inlineRanges: [],
    currentLine,
  };
}
