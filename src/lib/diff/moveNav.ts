/**
 * Navigation over moved blocks found by `detectMovedBlocks` (see `moves.ts`).
 *
 * A move is a pair of blocks that share a `move_group_id`: the rows where the
 * text was removed (left side) and the rows where it reappears (right side).
 * These helpers are pure functions over the aligned `DiffLine[]` rows so the
 * view, tests and any future CLI output agree on what a "moved block" is.
 */
import type { DiffLine } from "@/types";

export interface MoveBlock {
  groupId: number;
  /** Which side the block's text lives on: left (moved from) or right (moved to). */
  side: "left" | "right";
  /** First row index (inclusive). */
  start: number;
  /** Last row index (exclusive). */
  end: number;
}

function rowSide(row: DiffLine): "left" | "right" {
  return row.change_type === "deleted" || (row.left_content !== null && row.right_content === null)
    ? "left"
    : "right";
}

/** Group consecutive moved rows into blocks, in row order. */
export function buildMoveBlocks(lines: readonly DiffLine[]): MoveBlock[] {
  const blocks: MoveBlock[] = [];
  let current: MoveBlock | null = null;
  for (let i = 0; i < lines.length; i++) {
    const row = lines[i];
    if (!row.moved || row.move_group_id === undefined) {
      current = null;
      continue;
    }
    const side = rowSide(row);
    if (current && current.groupId === row.move_group_id && current.side === side && current.end === i) {
      current.end = i + 1;
      continue;
    }
    current = { groupId: row.move_group_id, side, start: i, end: i + 1 };
    blocks.push(current);
  }
  return blocks;
}

/** Number of distinct moves (a move has a "from" and a "to" block). */
export function countMoves(blocks: readonly MoveBlock[]): number {
  return new Set(blocks.map((b) => b.groupId)).size;
}

/** The block containing `row`, if any. */
export function moveBlockAt(blocks: readonly MoveBlock[], row: number): MoveBlock | null {
  for (const b of blocks) {
    if (row >= b.start && row < b.end) return b;
    if (b.start > row) break;
  }
  return null;
}

/**
 * The next (or previous) moved block after (or before) `row`, wrapping around.
 * A row inside a block counts as that block, so "next" skips to the following one.
 */
export function findAdjacentMoveBlock(
  blocks: readonly MoveBlock[],
  row: number,
  dir: "next" | "prev"
): MoveBlock | null {
  if (blocks.length === 0) return null;
  if (dir === "next") {
    return blocks.find((b) => b.start > row) ?? blocks[0];
  }
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.start < row && !(row >= b.start && row < b.end)) return b;
  }
  return blocks[blocks.length - 1];
}

/** The other end of the move that `row` is part of (from → to, to → from). */
export function findMoveCounterpart(blocks: readonly MoveBlock[], row: number): MoveBlock | null {
  const here = moveBlockAt(blocks, row);
  if (!here) return null;
  return blocks.find((b) => b.groupId === here.groupId && b.side !== here.side) ?? null;
}
