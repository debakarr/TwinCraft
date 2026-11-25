import { describe, it, expect } from "vitest";
import {
  detectLineEndings,
  eolGlyph,
  hasRenderableWhitespace,
  tokenizeWhitespace,
} from "../whitespace";

describe("whitespace tokenization", () => {
  it("tokenizes spaces, tabs, nbsp, and zero-width characters while preserving exact text", () => {
    const sample = "a b\tc\u00a0d\u200be";
    expect(hasRenderableWhitespace(sample)).toBe(true);
    expect(hasRenderableWhitespace("plainText123")).toBe(false);

    const pieces = tokenizeWhitespace(sample);
    expect(pieces).toEqual([
      { kind: "text", text: "a" },
      { kind: "space", text: " " },
      { kind: "text", text: "b" },
      { kind: "tab", text: "\t" },
      { kind: "text", text: "c" },
      { kind: "nbsp", text: "\u00a0" },
      { kind: "text", text: "d" },
      { kind: "zw", text: "\u200b" },
      { kind: "text", text: "e" },
    ]);
    // Rejoining yields byte-identical original text (guarantees lossless copy)
    expect(pieces.map((p) => p.text).join("")).toBe(sample);
  });

  it("detects LF, CRLF, CR, and Mixed line endings with per-line accuracy", () => {
    const lf = detectLineEndings("a\nb\nc\n");
    expect(lf.summary).toBe("LF");
    expect(lf.trailingNewline).toBe(true);
    expect(lf.perLine).toEqual(["lf", "lf", "lf"]);

    const crlf = detectLineEndings("a\r\nb\r\nc");
    expect(crlf.summary).toBe("CRLF");
    expect(crlf.trailingNewline).toBe(false);
    expect(crlf.perLine).toEqual(["crlf", "crlf", "none"]);

    const cr = detectLineEndings("a\rb\r");
    expect(cr.summary).toBe("CR");
    expect(cr.perLine).toEqual(["cr", "cr"]);

    const mixed = detectLineEndings("a\r\nb\nc\rd");
    expect(mixed.summary).toBe("Mixed");
    expect(mixed.perLine).toEqual(["crlf", "lf", "cr", "none"]);

    expect(eolGlyph("crlf")).toBe("␍␊");
    expect(eolGlyph("lf")).toBe("␊");
    expect(eolGlyph("cr")).toBe("␍");
    expect(eolGlyph("none")).toBe("");
  });
});
