import type { MergeSegmentRange } from "@/lib/editor/mergeOutput";
import type { MergeSegment } from "@/types";

export interface ConflictMarkerSpan {
  startLine: number; // 0-based inclusive
  endLine: number; // 0-based exclusive
}

/**
 * Detect standard 3-way conflict marker blocks (`<<<<<<<` ... `=======` ... `>>>>>>>`)
 * in a merge output document.
 */
export function findConflictMarkerSpans(doc: string): ConflictMarkerSpan[] {
  if (!doc) return [];
  const lines = doc.split(/\r?\n/);
  const spans: ConflictMarkerSpan[] = [];
  let openLine = -1;
  let sawSep = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("<<<<<<<")) {
      openLine = i;
      sawSep = false;
    } else if (openLine >= 0 && line.startsWith("=======")) {
      sawSep = true;
    } else if (openLine >= 0 && sawSep && line.startsWith(">>>>>>>")) {
      spans.push({ startLine: openLine, endLine: i + 1 });
      openLine = -1;
      sawSep = false;
    }
  }
  return spans;
}

export interface ReevaluatedMergeConflicts {
  segments: MergeSegment[];
  ranges: MergeSegmentRange[];
  conflictCount: number;
  changed: boolean;
}

/**
 * Re-evaluate merge conflict state after a replace/edit in the merge output document:
 * - If markers inside an unresolved conflict segment were removed (leaving non-marker text),
 *   marks that segment resolved.
 * - If conflict markers were introduced inside a resolved segment, marks that segment unresolved.
 * - Counts both unresolved segments and any standalone conflict marker blocks.
 */
export function reevaluateMergeConflicts(
  prevDoc: string,
  nextDoc: string,
  segments: MergeSegment[],
  ranges: MergeSegmentRange[]
): ReevaluatedMergeConflicts {
  const prevSpans = findConflictMarkerSpans(prevDoc);
  const nextSpans = findConflictMarkerSpans(nextDoc);

  const rangeOverlapsSpan = (r: MergeSegmentRange, spans: ConflictMarkerSpan[]) =>
    spans.some((s) => s.startLine < Math.max(r.endLine, r.startLine + 1) && s.endLine > r.startLine);

  let changed = false;
  const nextSegments = segments.slice();
  const nextRanges = ranges.map((r) => {
    const hadMarkers = rangeOverlapsSpan(r, prevSpans);
    const hasMarkers = rangeOverlapsSpan(r, nextSpans);

    if (hasMarkers && r.resolved) {
      changed = true;
      nextSegments[r.segIdx] = { ...nextSegments[r.segIdx], resolved: false };
      return { ...r, resolved: false };
    }
    if (hadMarkers && !hasMarkers && !r.resolved) {
      changed = true;
      const lines = nextDoc.split(/\r?\n/);
      const output = lines.slice(r.startLine, r.endLine);
      nextSegments[r.segIdx] = { ...nextSegments[r.segIdx], resolved: true, output };
      return { ...r, resolved: true };
    }
    return r;
  });

  const unresolvedSegments = nextSegments.filter((s) => !s.resolved).length;
  // Include any conflict marker blocks that exist even if all segments were previously resolved
  // (e.g. markers pasted/replaced outside a conflict segment).
  const conflictCount = Math.max(unresolvedSegments, nextSpans.length);
  if (conflictCount !== segments.filter((s) => !s.resolved).length) {
    changed = true;
  }

  return {
    segments: nextSegments,
    ranges: nextRanges,
    conflictCount,
    changed,
  };
}
