import { describe, it, expect } from "vitest";
import {
  computeAlignmentDetails,
  computeFileInfo,
  computeHexDetails,
  computeTextDetails,
  detectEncodingFromBytes,
} from "../details";
import { detectLineEndings } from "../whitespace";
import { DEFAULT_RULES } from "@/lib/compare/rules";
import { DEFAULT_DIFF_OPTIONS } from "@/lib/diff/strategy";
import { getFormat } from "@/lib/formats/registry";
import type { DiffLine } from "@/types";

describe("detail panels pure computation", () => {
  it("computes accurate text details", () => {
    const leftDoc = "hello world\nsecond line\n";
    const rightDoc = "hello earth\r\nsecond line\r\nthird";
    const data = computeTextDetails({
      activeSide: "left",
      line: 2,
      column: 5,
      selectionLength: 3,
      leftDoc,
      rightDoc,
      leftLineEndings: detectLineEndings(leftDoc),
      rightLineEndings: detectLineEndings(rightDoc),
      format: getFormat("text.typescript"),
      rules: DEFAULT_RULES,
    });

    expect(data.line).toBe(2);
    expect(data.column).toBe(5);
    expect(data.selectionLength).toBe(3);
    expect(data.left.lines).toBe(2);
    expect(data.left.words).toBe(4);
    expect(data.left.lineEndings).toBe("LF");
    expect(data.left.trailingNewline).toBe(true);
    expect(data.right.lines).toBe(3);
    expect(data.right.lineEndings).toBe("CRLF");
    expect(data.right.trailingNewline).toBe(false);
    expect(data.formatId).toBe("text.typescript");
  });

  it("computes hex dump rows and LE/BE endian values", () => {
    const bytes = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x41, 0x42, 0x00, 0x7f]);
    const hex = computeHexDetails(bytes, 0, 16);
    expect(hex.totalBytes).toBe(8);
    expect(hex.rows).toHaveLength(1);
    expect(hex.rows[0].hex.slice(0, 4)).toEqual(["01", "02", "03", "04"]);
    expect(hex.rows[0].ascii).toBe("....AB..");
    expect(hex.uint8).toBe(1);
    expect(hex.uint16LE).toBe(0x0201);
    expect(hex.uint16BE).toBe(0x0102);
    expect(hex.uint32LE).toBe(0x04030201);
    expect(hex.uint32BE).toBe(0x01020304);
  });

  it("explains alignment reasons for equal, paired, manual, moved, and unpaired rows", () => {
    const lines: DiffLine[] = [
      {
        line_number_left: 1,
        line_number_right: 1,
        left_content: "const a = 1;",
        right_content: "const a = 2;",
        content: "const a = 1;",
        change_type: "modified",
        inline_diffs: [],
      },
      {
        line_number_left: 2,
        line_number_right: null,
        left_content: "totally different left line",
        right_content: null,
        content: "totally different left line",
        change_type: "deleted",
        inline_diffs: [],
      },
      {
        line_number_left: null,
        line_number_right: 2,
        left_content: null,
        right_content: "1234567890",
        content: "1234567890",
        change_type: "inserted",
        inline_diffs: [],
      },
    ];

    const paired = computeAlignmentDetails({
      row: lines[0],
      lines,
      rowIndex: 0,
      diffOptions: DEFAULT_DIFF_OPTIONS,
    });
    expect(paired.status).toBe("paired");
    expect(paired.similarity).toBeGreaterThan(0.8);
    expect(paired.reason).toContain("Paired as modified");

    const unpaired = computeAlignmentDetails({
      row: lines[1],
      lines,
      rowIndex: 1,
      diffOptions: { ...DEFAULT_DIFF_OPTIONS, closeness: 0.6 },
    });
    expect(unpaired.status).toBe("unpaired");
    expect(unpaired.reason).toContain("closeness threshold");

    const neverAligned = computeAlignmentDetails({
      row: lines[1],
      lines,
      rowIndex: 1,
      diffOptions: { ...DEFAULT_DIFF_OPTIONS, neverAlign: ["^totally"] },
    });
    expect(neverAligned.reason).toContain("never-align pattern");

    const manual = computeAlignmentDetails({
      row: { ...lines[0], manual: true },
      lines,
      rowIndex: 0,
      diffOptions: DEFAULT_DIFF_OPTIONS,
    });
    expect(manual.status).toBe("manual");

    const moved = computeAlignmentDetails({
      row: { ...lines[1], moved: true, move_group_id: 3 },
      lines,
      rowIndex: 1,
      diffOptions: DEFAULT_DIFF_OPTIONS,
    });
    expect(moved.status).toBe("moved");
    expect(moved.reason).toContain("#3");
  });

  it("detects BOM encodings and extracts file info", () => {
    expect(detectEncodingFromBytes(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]))).toBe("UTF-8 (BOM)");
    expect(detectEncodingFromBytes(new Uint8Array([0xff, 0xfe, 0x61, 0x00]))).toBe("UTF-16 LE");
    expect(detectEncodingFromBytes(new Uint8Array([0x68, 0x69]))).toBe("UTF-8 (ASCII)");

    const info = computeFileInfo({
      path: "mem://file-1/demo.md",
      displayName: "demo.md",
      size: 1024,
      lastModified: 1700000000000,
      readOnly: true,
      encoding: "UTF-8",
      format: getFormat("text.markdown"),
    });
    expect(info.provider).toBe("mem");
    expect(info.readOnly).toBe(true);
    expect(info.formatLabel).toBe("Markdown");
  });
});
