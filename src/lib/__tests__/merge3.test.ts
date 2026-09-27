import { describe, it, expect } from "vitest";
import { mergeThreeWay, resolveSegment } from "../merge3";

const join = (...parts: string[][]) => parts.map((p) => p.join("\n")).join("\n");

describe("mergeThreeWay", () => {
  it("auto-resolves an edit made only on the left", () => {
    const r = mergeThreeWay("a\nX\nb", "a\nY\nb", "a\nX\nb");
    expect(r.conflict_count).toBe(0);
    const out = r.segments.flatMap((s) => s.output);
    expect(out).toEqual(["a", "Y", "b"]);
  });

  it("auto-resolves an edit made only on the right", () => {
    const r = mergeThreeWay("a\nX\nb", "a\nX\nb", "a\nZ\nb");
    expect(r.conflict_count).toBe(0);
    expect(r.segments.flatMap((s) => s.output)).toEqual(["a", "Z", "b"]);
  });

  it("auto-resolves when both sides make the same change", () => {
    const r = mergeThreeWay("a\nX\nb", "a\nSAME\nb", "a\nSAME\nb");
    expect(r.conflict_count).toBe(0);
    expect(r.segments.flatMap((s) => s.output)).toEqual(["a", "SAME", "b"]);
  });

  it("reports a conflict when both sides change differently", () => {
    const r = mergeThreeWay("a\nX\nb", "a\nLEFT\nb", "a\nRIGHT\nb");
    expect(r.conflict_count).toBe(1);
    const conflict = r.segments.find((s) => !s.resolved)!;
    expect(conflict.left_lines).toEqual(["LEFT"]);
    expect(conflict.right_lines).toEqual(["RIGHT"]);
    expect(conflict.base_lines).toEqual(["X"]);
  });

  it("resolves conflicts correctly for every choice", () => {
    const r = mergeThreeWay("X", "LEFT", "RIGHT");
    const seg = r.segments.find((s) => !s.resolved)!;
    expect(resolveSegment(seg, "left")).toEqual(["LEFT"]);
    expect(resolveSegment(seg, "right")).toEqual(["RIGHT"]);
    expect(resolveSegment(seg, "base")).toEqual(["X"]);
    expect(resolveSegment(seg, "both")).toEqual(["LEFT", "RIGHT"]);
  });

  it("flags insert/insert at the same position as a conflict", () => {
    const base = ["a", "b"];
    const left = ["a", "FROM_LEFT", "b"];
    const right = ["a", "FROM_RIGHT", "b"];
    const r = mergeThreeWay(base.join("\n"), left.join("\n"), right.join("\n"));
    expect(r.conflict_count).toBe(1);
    const conflict = r.segments.find((s) => !s.resolved)!;
    expect(conflict.left_lines).toEqual(["FROM_LEFT"]);
    expect(conflict.right_lines).toEqual(["FROM_RIGHT"]);
  });

  it("allows independent inserts at different positions to auto-resolve", () => {
    const base = ["1", "2", "3"];
    const left = ["L0", "1", "2", "3"];
    const right = ["1", "2", "3", "R9"];
    const r = mergeThreeWay(base.join("\n"), left.join("\n"), right.join("\n"));
    expect(r.conflict_count).toBe(0);
    expect(r.segments.flatMap((s) => s.output)).toEqual(["L0", "1", "2", "3", "R9"]);
  });

  it("treats modify vs delete as a conflict", () => {
    const r = mergeThreeWay("a\nX\nb", "a\nMODIFIED\nb", "a\nb");
    expect(r.conflict_count).toBe(1);
    const conflict = r.segments.find((s) => !s.resolved)!;
    expect(conflict.left_lines).toEqual(["MODIFIED"]);
    expect(conflict.right_lines).toEqual([]);
  });

  it("treats delete/delete as auto-resolve", () => {
    const r = mergeThreeWay("a\nX\nb", "a\nb", "a\nb");
    expect(r.conflict_count).toBe(0);
    expect(r.segments.flatMap((s) => s.output)).toEqual(["a", "b"]);
  });

  it("maps coordinates so take-left returns the true left lines (multi-hunk)", () => {
    const base = ["k1", "A", "k2", "B", "k3"];
    const left = ["k1", "A2", "k2", "B2", "k3"];
    const right = ["k1", "A", "MID", "k2", "B", "k3"];
    const r = mergeThreeWay(join(base), join(left), join(right));
    // A2/B2 changes are disjoint from MID insert → auto-resolve each
    expect(r.conflict_count).toBe(0);
    const out = r.segments.flatMap((s) => s.output);
    // right's MID insert auto-resolves in; left's A2/B2 changes land at their true positions
    expect(out).toEqual(["k1", "A2", "MID", "k2", "B2", "k3"]);
  });

  it("handles empty base gracefully with conflicting additions", () => {
    const r = mergeThreeWay("", "L1", "R1");
    expect(r.conflict_count).toBe(1);
    expect(resolveSegment(r.segments.find((s) => !s.resolved)!, "both")).toEqual(["L1", "R1"]);
  });
});

describe("merged output serialization", () => {
  it("keeps the base's trailing newline unless a side changed it", async () => {
    const { mergeThreeWay, mergedText } = await import("../merge3");
    expect(mergedText(mergeThreeWay("a\nb\n", "a\nB\n", "a\nb\n"))).toBe("a\nB\n");
    expect(mergedText(mergeThreeWay("a\n", "a\n", "a"))).toBe("a");
    expect(mergedText(mergeThreeWay("a", "a", "a\n"))).toBe("a\n");
    expect(mergedText(mergeThreeWay("a", "a", "a"))).toBe("a");
  });

  it("reports unresolved conflicts so callers can refuse to save", async () => {
    const { mergeThreeWay } = await import("../merge3");
    const r = mergeThreeWay("x\n", "left\n", "right\n");
    expect(r.conflict_count).toBe(1);
    expect(r.total_output_lines).toBe(0);
  });
});
