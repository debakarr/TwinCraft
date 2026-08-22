import { describe, it, expect } from "vitest";
import { diffText, toLines, computeInlineDiff } from "../textDiff";
import { defaultTextOptions } from "../textDiff";

describe("toLines", () => {
  it("splits LF lines", () => {
    expect(toLines("a\nb\nc")).toEqual(["a", "b", "c"]);
  });

  it("normalizes CRLF and CR", () => {
    expect(toLines("a\r\nb\rc")).toEqual(["a", "b", "c"]);
  });

  it("does not emit a phantom trailing empty line", () => {
    expect(toLines("a\n")).toEqual(["a"]);
  });
});

describe("diffText basics", () => {
  it("marks identical files as all equal", () => {
    const r = diffText("a\nb\nc", "a\nb\nc");
    expect(r.stats.equal_lines).toBe(3);
    expect(r.stats.modified_lines).toBe(0);
  });

  it("pairs replaced lines into single modified rows", () => {
    const r = diffText("x\nold\ny", "x\nnew\ny");
    const mod = r.lines.filter((l) => l.change_type === "modified");
    expect(mod).toHaveLength(1);
    expect(mod[0].left_content).toBe("old");
    expect(mod[0].right_content).toBe("new");
  });

  it("handles pure insertion on the right", () => {
    const r = diffText("a\nc", "a\nb\nc");
    const ins = r.lines.find((l) => l.change_type === "inserted");
    expect(ins?.right_content).toBe("b");
    expect(r.stats.inserted_lines).toBe(1);
  });

  it("handles pure deletion on the left", () => {
    const r = diffText("a\nb\nc", "a\nc");
    const del = r.lines.find((l) => l.change_type === "deleted");
    expect(del?.left_content).toBe("b");
    expect(r.stats.deleted_lines).toBe(1);
  });

  it("produces inline diffs for modified rows", () => {
    const r = diffText("hello world", "hello there world");
    const mod = r.lines.find((l) => l.change_type === "modified")!;
    expect(mod.inline_diffs.length).toBeGreaterThan(0);
  });
});

describe("diffText options", () => {
  it("ignore_case treats case differences as equal", () => {
    const r = diffText("Hello", "hello", { ...defaultTextOptions, ignore_case: true });
    expect(r.stats.equal_lines).toBe(1);
  });

  it("ignore_whitespace ignores indentation changes", () => {
    const r = diffText("  indented", "indented", { ...defaultTextOptions, ignore_whitespace: true });
    expect(r.stats.equal_lines).toBe(1);
  });

  it("ignore_blank_lines skips blank-only differences", () => {
    const r = diffText("a\n\nb", "a\nb", { ...defaultTextOptions, ignore_blank_lines: true });
    expect(r.lines.some((l) => l.change_type !== "equal" && l.left_content !== null && l.right_content !== null && l.left_content !== l.right_content)).toBe(false);
    // significant anchors a,b must still align
    const sigEqual = r.lines.filter(
      (l) => (l.left_content === "a" || l.left_content === "b") && l.right_content === l.left_content
    );
    expect(sigEqual.length).toBe(2);
  });

  it("without options blank lines count as differences", () => {
    const r = diffText("a\n\nb", "a\nb");
    expect(r.lines.some((l) => l.change_type !== "equal")).toBe(true);
  });
});

describe("computeInlineDiff", () => {
  it("returns no segments for identical strings", () => {
    expect(computeInlineDiff("same text", "same text").changed).toBe(false);
  });

  it("locates changed word ranges correctly", () => {
    const left = "foo bar baz";
    const right = "foo BAR baz";
    const { segments } = computeInlineDiff(left, right);
    expect(segments).toHaveLength(1);
    expect(left.slice(segments[0].left_start, segments[0].left_end)).toContain("bar");
    expect(right.slice(segments[0].right_start, segments[0].right_end)).toContain("BAR");
  });
});
