import { describe, it, expect } from "vitest";
import { copyBlock, copyAll } from "../textOps";
import { diffText } from "../textDiff";
import type { DiffLine } from "@/types";

function setup(left: string, right: string) {
  const r = diffText(left, right);
  return { lines: r.lines, stats: r.stats };
}

const groupOf = (lines: DiffLine[], groupIndex: number): number[] => {
  const groups: number[][] = [];
  let cur: number[] | null = null;
  lines.forEach((l, i) => {
    if (l.change_type !== "equal") {
      if (cur && i === cur[cur.length - 1] + 1) cur.push(i);
      else {
        cur = [i];
        groups.push(cur);
      }
    }
  });
  return groups[groupIndex];
};

describe("copyBlock", () => {
  it("copies a modified block left to right", () => {
    const { lines, stats } = setup("a\nOLD\nb", "a\nNEW\nb");
    const res = copyBlock(lines, groupOf(lines, 0), stats, "left-to-right");
    expect(res.lines[1].right_content).toBe("OLD");
    expect(res.lines[1].change_type).toBe("equal");
    expect(res.stats.modified_lines).toBe(0);
    expect(res.stats.equal_lines).toBe(3);
  });

  it("copies a modified block right to left", () => {
    const { lines, stats } = setup("a\nOLD\nb", "a\nNEW\nb");
    const res = copyBlock(lines, groupOf(lines, 0), stats, "right-to-left");
    expect(res.lines[1].left_content).toBe("NEW");
    expect(res.lines[1].change_type).toBe("equal");
  });

  it("fills a deleted-only block when copying left to right", () => {
    const { lines, stats } = setup("a\nGONE\nc", "a\nc");
    const g = groupOf(lines, 0);
    expect(lines[g[0]].change_type).toBe("deleted");
    const res = copyBlock(lines, g, stats, "left-to-right");
    expect(res.lines[g[0]].right_content).toBe("GONE");
    expect(res.lines[g[0]].change_type).toBe("equal");
    expect(res.stats.deleted_lines).toBe(0);
    expect(res.stats.equal_lines).toBe(3);
  });

  it("fills an inserted-only block when copying right to left", () => {
    const { lines, stats } = setup("a\nc", "a\nEXTRA\nc");
    const g = groupOf(lines, 0);
    expect(lines[g[0]].change_type).toBe("inserted");
    const res = copyBlock(lines, g, stats, "right-to-left");
    expect(res.lines[g[0]].left_content).toBe("EXTRA");
    expect(res.lines[g[0]].change_type).toBe("equal");
    expect(res.stats.inserted_lines).toBe(0);
    expect(res.stats.equal_lines).toBe(3);
  });

  it("skips rows whose source side is missing (cannot erase right-only via L→R)", () => {
    const { lines, stats } = setup("a\nc", "a\nEXTRA\nc");
    const g = groupOf(lines, 0);
    const res = copyBlock(lines, g, stats, "left-to-right");
    expect(res.lines[g[0]].change_type).toBe("inserted");
    expect(res.lines[g[0]].right_content).toBe("EXTRA");
    expect(res.stats.inserted_lines).toBe(1);
  });

  it("leaves equal rows and out-of-group rows alone", () => {
    const { lines, stats } = setup("x\nA1\nm\nB1\ny", "x\nA2\nm\nB2\ny");
    const second = groupOf(lines, 1)!;
    const res = copyBlock(lines, second, stats, "left-to-right");
    expect(res.lines[1].change_type).toBe("modified");
    expect(res.lines[3].change_type).toBe("equal");
  });
});

describe("copyAll", () => {
  it("left to right makes right an exact mirror of left", () => {
    const left = "alpha\nbeta one\ngamma\nextra-left";
    const right = "alpha\nbeta TWO\ndelta";
    const { lines, stats } = setup(left, right);
    const res = copyAll(lines, stats, "left-to-right");

    const reconstructedRight = res.lines
      .map((l) => l.right_content)
      .filter((c) => c !== null)
      .join("\n");
    expect(reconstructedRight).toBe(left);
    expect(res.stats.equal_lines).toBe(res.lines.length);
    expect(res.stats.modified_lines).toBe(0);
  });

  it("right to left drops left-only rows entirely", () => {
    const left = "keep1\nonly-left-line\nkeep2";
    const right = "keep1\nchanged\nkeep2";
    const { lines, stats } = setup(left, right);
    const res = copyAll(lines, stats, "right-to-left");

    const reconstructedLeft = res.lines
      .map((l) => l.left_content)
      .filter((c) => c !== null)
      .join("\n");
    expect(reconstructedLeft).toBe(right);
    expect(res.lines.some((l) => l.left_content?.includes("only-left"))).toBe(false);
  });

  it("handles files that are completely different", () => {
    const { lines, stats } = setup("one\ntwo", "three\nfour\nfive");
    const res = copyAll(lines, stats, "left-to-right");
    const right = res.lines.map((l) => l.right_content).join("\n");
    expect(right).toBe("one\ntwo");
  });

  it("identical files stay identical", () => {
    const { lines, stats } = setup("same\nlines", "same\nlines");
    const res = copyAll(lines, stats, "left-to-right");
    expect(res.lines.every((l) => l.change_type === "equal")).toBe(true);
  });
});
