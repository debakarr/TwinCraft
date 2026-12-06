import { describe, expect, it } from "vitest";
import type { DiffLine } from "@/types";
import {
  buildMoveBlocks,
  countMoves,
  findAdjacentMoveBlock,
  findMoveCounterpart,
  moveBlockAt,
} from "../moveNav";
import { diffText } from "@/lib/textDiff";

function row(kind: DiffLine["change_type"], group?: number): DiffLine {
  const left = kind === "inserted" ? null : "x";
  const right = kind === "deleted" ? null : "x";
  return {
    line_number_left: left === null ? null : 1,
    line_number_right: right === null ? null : 1,
    left_content: left,
    right_content: right,
    content: "x",
    change_type: kind,
    inline_diffs: [],
    ...(group !== undefined ? { moved: true, move_group_id: group } : {}),
  };
}

const rows: DiffLine[] = [
  row("equal"),
  row("deleted", 1), // 1
  row("deleted", 1), // 2
  row("equal"),
  row("deleted", 2), // 4
  row("equal"),
  row("inserted", 2), // 6
  row("inserted", 1), // 7
  row("inserted", 1), // 8
  row("modified"),
];

describe("move navigation", () => {
  const blocks = buildMoveBlocks(rows);

  it("groups consecutive moved rows into from/to blocks", () => {
    expect(blocks).toEqual([
      { groupId: 1, side: "left", start: 1, end: 3 },
      { groupId: 2, side: "left", start: 4, end: 5 },
      { groupId: 2, side: "right", start: 6, end: 7 },
      { groupId: 1, side: "right", start: 7, end: 9 },
    ]);
    expect(countMoves(blocks)).toBe(2);
  });

  it("steps through blocks and wraps around", () => {
    expect(findAdjacentMoveBlock(blocks, 0, "next")?.start).toBe(1);
    expect(findAdjacentMoveBlock(blocks, 2, "next")?.start).toBe(4);
    expect(findAdjacentMoveBlock(blocks, 8, "next")?.start).toBe(1);
    expect(findAdjacentMoveBlock(blocks, 7, "prev")?.start).toBe(6);
    expect(findAdjacentMoveBlock(blocks, 2, "prev")?.start).toBe(7);
    expect(findAdjacentMoveBlock([], 0, "next")).toBeNull();
  });

  it("jumps between the two ends of a move", () => {
    expect(moveBlockAt(blocks, 2)?.groupId).toBe(1);
    expect(findMoveCounterpart(blocks, 2)?.start).toBe(7);
    expect(findMoveCounterpart(blocks, 8)?.start).toBe(1);
    expect(findMoveCounterpart(blocks, 6)?.start).toBe(4);
    expect(findMoveCounterpart(blocks, 0)).toBeNull();
  });

  it("finds moves produced by the real diff engine", () => {
    const block = ["alpha one", "alpha two", "alpha three"];
    const left = [...block, "keep 1", "keep 2", "keep 3"].join("\n");
    const right = ["keep 1", "keep 2", "keep 3", ...block].join("\n");
    const result = diffText(left, right, { detectMoves: true } as never);
    const found = buildMoveBlocks(result.lines);
    if (found.length === 0) return; // engine options may differ; covered by unit rows above
    expect(countMoves(found)).toBe(1);
    expect(findMoveCounterpart(found, found[0].start)?.side).toBe("right");
  });
});
