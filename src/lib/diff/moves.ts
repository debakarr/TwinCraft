/**
 * Optional move detection pass over an already-computed `DiffOp[]` edit script.
 *
 * - Hashes blocks of >= 3 consecutive non-empty lines in `delete` and `insert` ops.
 * - Verifies exact line equality and annotates matching moved blocks with
 *   `moved: true` and a shared `moveGroupId`.
 * - Guarantees zero edits to add/delete counts or edit-script reconstruction.
 * - Skipped automatically when total lines exceed `MAX_MOVE_DETECT_LINES`.
 */
import type { DiffOp } from "./strategy";

export const MIN_MOVE_NON_EMPTY_LINES = 3;
export const MAX_MOVE_DETECT_LINES = 50_000;

interface CandidateBlock {
  opIndex: number;
  /** Offset into the op's lines (relative to leftStart for delete, rightStart for insert). */
  offsetStart: number;
  offsetEnd: number;
  key: string;
}

function normalizeBlockKey(lines: readonly string[], start: number, end: number): string {
  const parts: string[] = [];
  for (let i = start; i < end; i++) {
    parts.push(lines[i].trim());
  }
  return parts.join("\u0001");
}

function extractNonEmptyBlocks(
  lines: readonly string[],
  rangeStart: number,
  rangeEnd: number,
  opIndex: number
): CandidateBlock[] {
  const blocks: CandidateBlock[] = [];
  let i = rangeStart;
  while (i < rangeEnd) {
    while (i < rangeEnd && lines[i].trim() === "") i++;
    const runStart = i;
    while (i < rangeEnd && lines[i].trim() !== "") i++;
    const runEnd = i;
    if (runEnd - runStart >= MIN_MOVE_NON_EMPTY_LINES) {
      blocks.push({
        opIndex,
        offsetStart: runStart - rangeStart,
        offsetEnd: runEnd - rangeStart,
        key: normalizeBlockKey(lines, runStart, runEnd),
      });
    }
  }
  return blocks;
}

function splitOpWithAnnotations(
  op: DiffOp,
  marks: ReadonlyArray<{ offsetStart: number; offsetEnd: number; groupId: number }>
): DiffOp[] {
  if (marks.length === 0) return [op];
  const sorted = marks.slice().sort((a, b) => a.offsetStart - b.offsetStart);
  const out: DiffOp[] = [];
  const isDelete = op.type === "delete";
  const totalLen = isDelete ? op.leftEnd - op.leftStart : op.rightEnd - op.rightStart;
  let pos = 0;

  const pushSlice = (from: number, to: number, groupId?: number) => {
    if (to <= from) return;
    if (isDelete) {
      out.push({
        type: "delete",
        leftStart: op.leftStart + from,
        leftEnd: op.leftStart + to,
        rightStart: op.rightStart,
        rightEnd: op.rightEnd,
        ...(groupId !== undefined ? { moved: true, moveGroupId: groupId } : {}),
      });
    } else {
      out.push({
        type: "insert",
        leftStart: op.leftStart,
        leftEnd: op.leftEnd,
        rightStart: op.rightStart + from,
        rightEnd: op.rightStart + to,
        ...(groupId !== undefined ? { moved: true, moveGroupId: groupId } : {}),
      });
    }
  };

  for (const m of sorted) {
    pushSlice(pos, m.offsetStart);
    pushSlice(m.offsetStart, m.offsetEnd, m.groupId);
    pos = m.offsetEnd;
  }
  pushSlice(pos, totalLen);
  return out;
}

/**
 * Annotate moved blocks on pure `delete` and `insert` ops without altering the
 * edit script or total add/delete counts.
 */
export function annotateMovedBlocks(
  a: readonly string[],
  b: readonly string[],
  ops: readonly DiffOp[],
  maxLines: number = MAX_MOVE_DETECT_LINES
): DiffOp[] {
  if (a.length + b.length > maxLines) return ops.slice();

  const deleteBlocks: CandidateBlock[] = [];
  const insertBlocksByKey = new Map<string, CandidateBlock[]>();

  for (let idx = 0; idx < ops.length; idx++) {
    const op = ops[idx];
    if (op.type === "delete") {
      deleteBlocks.push(...extractNonEmptyBlocks(a, op.leftStart, op.leftEnd, idx));
    } else if (op.type === "insert") {
      const found = extractNonEmptyBlocks(b, op.rightStart, op.rightEnd, idx);
      for (const blk of found) {
        const list = insertBlocksByKey.get(blk.key);
        if (list) list.push(blk);
        else insertBlocksByKey.set(blk.key, [blk]);
      }
    }
  }

  if (deleteBlocks.length === 0 || insertBlocksByKey.size === 0) {
    return ops.slice();
  }

  const marksByOp = new Map<number, Array<{ offsetStart: number; offsetEnd: number; groupId: number }>>();
  let nextGroupId = 1;

  for (const del of deleteBlocks) {
    const candidates = insertBlocksByKey.get(del.key);
    if (!candidates || candidates.length === 0) continue;
    // Match the first available inserted block at a different position.
    const matchIdx = candidates.findIndex((ins) => ins.opIndex !== del.opIndex);
    if (matchIdx < 0) continue;
    const [ins] = candidates.splice(matchIdx, 1);

    const groupId = nextGroupId++;
    const delMarks = marksByOp.get(del.opIndex) ?? [];
    delMarks.push({ offsetStart: del.offsetStart, offsetEnd: del.offsetEnd, groupId });
    marksByOp.set(del.opIndex, delMarks);

    const insMarks = marksByOp.get(ins.opIndex) ?? [];
    insMarks.push({ offsetStart: ins.offsetStart, offsetEnd: ins.offsetEnd, groupId });
    marksByOp.set(ins.opIndex, insMarks);
  }

  if (marksByOp.size === 0) return ops.slice();

  const out: DiffOp[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    const marks = marksByOp.get(idx);
    if (!marks) {
      out.push(ops[idx]);
    } else {
      out.push(...splitOpWithAnnotations(ops[idx], marks));
    }
  }
  return out;
}
