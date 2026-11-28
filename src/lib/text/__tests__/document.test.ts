import { describe, expect, it, beforeEach } from "vitest";
import {
  ReadOnlyEncodingError,
  UnrepresentableCharacterError,
  canEncodeEncoding,
  checkEncodeText,
  convertLineEndings,
  decodeText,
  encodeText,
  ensureFinalNewline,
  formatEncodingLabel,
  normalizeEncodingLabel,
  previewTextTransform,
  spacesToTabs,
  tabsToSpaces,
  trimTrailingWhitespace,
} from "../index";
import { DEFAULT_RULES, contentEqual, getGrammar, mergeRules } from "@/lib/compare";
import { diffText } from "@/lib/textDiff";
import { MemoryProvider, fsRegistry, readPathBytes } from "@/lib/fs";
import { readFileDocument, saveTextToFile } from "@/lib/api";
import { perfBudget } from "@/test/perfBudget";

function withBom(bom: number[], body: Uint8Array): Uint8Array {
  const out = new Uint8Array(bom.length + body.byteLength);
  out.set(bom, 0);
  out.set(body, bom.length);
  return out;
}

describe("TextDocument decodeText & encodeText", () => {
  it("decodes UTF-8, UTF-8 BOM, UTF-16LE/BE, and UTF-32LE/BE including non-BMP characters", () => {
    const sample = "Hello café 😀 𝄞\nLine 2\n";
    const encodings = ["utf-8", "utf-16le", "utf-16be", "utf-32le", "utf-32be"] as const;

    for (const enc of encodings) {
      const encoded = encodeText(
        {
          text: sample,
          encoding: enc,
          bom: true,
          confidence: "bom",
          lineEnding: "\n",
          mixedLineEndings: false,
          lineEndingCounts: { "\n": 2, "\r\n": 0, "\r": 0 },
          finalNewline: true,
        },
        { bomPolicy: "add" }
      );
      const decoded = decodeText(encoded);
      expect(decoded.encoding, enc).toBe(enc);
      expect(decoded.bom, enc).toBe(true);
      expect(decoded.confidence, enc).toBe("bom");
      expect(decoded.text, enc).toBe(sample);
      expect(decoded.finalNewline, enc).toBe(true);

      // Round-trip: decode -> encode -> decode equals
      const reEncoded = encodeText(decoded);
      const reDecoded = decodeText(reEncoded);
      expect(reDecoded.text, `${enc} round-trip`).toBe(sample);
      expect(reDecoded.encoding, `${enc} round-trip`).toBe(enc);
      expect(reDecoded.bom, `${enc} round-trip`).toBe(true);
    }
  });

  it("handles BOM policies (preserve, strip, add) for UTF-8", () => {
    const raw = withBom([0xef, 0xbb, 0xbf], new TextEncoder().encode("alpha\nbeta\n"));
    const doc = decodeText(raw);
    expect(doc.bom).toBe(true);
    expect(doc.text).toBe("alpha\nbeta\n");

    const preserved = encodeText(doc, { bomPolicy: "preserve" });
    expect(Array.from(preserved.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);

    const stripped = encodeText(doc, { bomPolicy: "strip" });
    expect(Array.from(stripped.subarray(0, 3))).not.toEqual([0xef, 0xbb, 0xbf]);
    expect(decodeText(stripped).bom).toBe(false);

    const added = encodeText(decodeText(stripped), { bomPolicy: "add" });
    expect(Array.from(added.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
  });

  it("falls back to windows-1252 on invalid UTF-8 bytes and round-trips cleanly", () => {
    // "café — €10" in Windows-1252: 63 61 66 E9 20 97 20 80 31 30
    const cp1252Bytes = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x20, 0x97, 0x20, 0x80, 0x31, 0x30]);
    const doc = decodeText(cp1252Bytes);
    expect(doc.encoding).toBe("windows-1252");
    expect(doc.confidence).toBe("low");
    expect(doc.text).toBe("café \u2014 \u20ac10");

    const reEncoded = encodeText(doc);
    expect(Array.from(reEncoded)).toEqual(Array.from(cp1252Bytes));
    expect(decodeText(reEncoded).text).toBe(doc.text);
  });

  it("detects windows-1251 Cyrillic and round-trips via 256-entry table", () => {
    // "Привет мир" in Windows-1251
    const cp1251 = new Uint8Array([
      0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x20, 0xec, 0xe8, 0xf0,
    ]);
    const doc = decodeText(cp1251);
    expect(doc.encoding).toBe("windows-1251");
    expect(doc.text).toBe("Привет мир");

    const reEncoded = encodeText(doc);
    expect(Array.from(reEncoded)).toEqual(Array.from(cp1251));
  });

  it("detects Shift_JIS, EUC-KR, and GB18030 heuristically and marks them read-only for encode", () => {
    // Shift_JIS: "こんにちは世界"
    const sjis = new Uint8Array([
      0x82, 0xb1, 0x82, 0xf1, 0x82, 0xc9, 0x82, 0xbf, 0x82, 0xcd, 0x90, 0xa2, 0x8a, 0x45,
    ]);
    const sjisDoc = decodeText(sjis);
    expect(sjisDoc.encoding).toBe("shift_jis");
    expect(sjisDoc.text).toBe("こんにちは世界");
    expect(canEncodeEncoding("shift_jis")).toBe(false);
    expect(() => encodeText(sjisDoc)).toThrow(ReadOnlyEncodingError);

    // EUC-KR: "안녕하세요"
    const eucKr = new Uint8Array([
      0xbe, 0xc8, 0xb3, 0xe7, 0xc7, 0xcf, 0xbc, 0xbc, 0xbf, 0xe4,
    ]);
    const krDoc = decodeText(eucKr);
    expect(krDoc.encoding).toBe("euc-kr");
    expect(krDoc.text).toBe("안녕하세요");
    expect(() => encodeText(krDoc)).toThrow(ReadOnlyEncodingError);

    // GB18030: "你好世界测试"
    const gb = new Uint8Array([
      0xc4, 0xe3, 0xba, 0xc3, 0xca, 0xc0, 0xbd, 0xe7, 0xb2, 0xe2, 0xca, 0xd4,
    ]);
    const gbDoc = decodeText(gb);
    expect(gbDoc.encoding).toBe("gb18030");
    expect(gbDoc.text).toBe("你好世界测试");
    expect(() => encodeText(gbDoc)).toThrow(ReadOnlyEncodingError);
  });

  it("never silently drops unrepresentable characters on encodeText", () => {
    const doc = decodeText(new Uint8Array([0x63, 0x61, 0x66, 0xe9])); // "café" cp1252
    const edited = { ...doc, text: "café\n🚀 emoji" };
    const check = checkEncodeText(edited);
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.reason).toBe("unrepresentable-chars");
      expect(check.unrepresentableCount).toBe(1);
      expect(check.samples?.[0]).toMatchObject({ char: "🚀", line: 2, column: 1 });
    }
    expect(() => encodeText(edited)).toThrow(UnrepresentableCharacterError);

    // Explicit UTF-8 save succeeds cleanly
    const utf8Bytes = encodeText(edited, { encoding: "utf-8" });
    expect(decodeText(utf8Bytes).text).toBe("café\n🚀 emoji");
  });

  it("detects mixed line endings, preserves dominant ending, and honors finalNewline", () => {
    const raw = new TextEncoder().encode("line1\r\nline2\r\nline3\nline4\rline5");
    const doc = decodeText(raw);
    expect(doc.mixedLineEndings).toBe(true);
    expect(doc.lineEnding).toBe("\r\n");
    expect(doc.lineEndingCounts).toEqual({ "\n": 1, "\r\n": 2, "\r": 1 });
    expect(doc.finalNewline).toBe(false);
    expect(doc.text).toBe("line1\nline2\nline3\nline4\nline5");

    const encoded = encodeText(doc);
    const outStr = new TextDecoder("utf-8").decode(encoded);
    expect(outStr).toBe("line1\r\nline2\r\nline3\r\nline4\r\nline5");
    expect(outStr.endsWith("\r\n")).toBe(false);
  });

  it("normalizes aliases and formats readable labels", () => {
    expect(normalizeEncodingLabel("CP1252")).toBe("windows-1252");
    expect(normalizeEncodingLabel("latin-1")).toBe("iso-8859-1");
    expect(formatEncodingLabel("utf-8", true, "bom")).toBe("UTF-8 (BOM)");
    expect(formatEncodingLabel("windows-1252", false, "low")).toBe("Windows-1252 (detected)");
  });
});

describe("TextTransform utilities", () => {
  it("converts line endings, trims trailing whitespace, and manages final newline", () => {
    expect(convertLineEndings("a\r\nb\rc\n", "\n")).toBe("a\nb\nc\n");
    expect(convertLineEndings("a\nb\n", "\r\n")).toBe("a\r\nb\r\n");
    expect(convertLineEndings("a\r\nb\r\n", "\r")).toBe("a\rb\r");

    expect(trimTrailingWhitespace("foo   \nbar\t \r\nbaz  ")).toBe("foo\nbar\r\nbaz");

    expect(ensureFinalNewline("hello", true)).toBe("hello\n");
    expect(ensureFinalNewline("hello\n", true)).toBe("hello\n");
    expect(ensureFinalNewline("hello\r\n", false)).toBe("hello");
    expect(ensureFinalNewline("", true)).toBe("");
  });

  it("respects tab stops in tabsToSpaces and spacesToTabs and skips strings/comments with grammar", () => {
    // Tab stop alignment: "a\tb" with tabWidth=4 -> "a   b" (col 1 -> col 4 = 3 spaces)
    expect(tabsToSpaces("a\tb\n\tc", 4)).toBe("a   b\n    c");
    expect(spacesToTabs("a   b\n    c\n        d", 4)).toBe("a\tb\n\tc\n\t\td");
    // Single space does not become a tab
    expect(spacesToTabs("a b c", 4)).toBe("a b c");

    const tsGrammar = getGrammar("c-family")!;
    const code = '\tconst s = "a\tb"; // comment\twith\ttab\n\treturn s;\n';
    const expanded = tabsToSpaces(code, 4, tsGrammar);
    expect(expanded).toBe('    const s = "a\tb"; // comment\twith\ttab\n    return s;\n');

    const collapsed = spacesToTabs(expanded, 4, tsGrammar);
    expect(collapsed).toBe(code);
  });

  it("builds accurate diff previews for whole-file transforms", () => {
    const before = "line1  \nline2\nline3\t\n";
    const after = trimTrailingWhitespace(before);
    const preview = previewTextTransform(before, after);
    expect(preview.changed).toBe(true);
    expect(preview.changedLines).toBe(2);
    expect(preview.previewLines.map((p) => p.line)).toEqual([1, 3]);
  });
});

describe("Line-ending comparison rules & saveTextToFile integration", () => {
  let mem: MemoryProvider;

  beforeEach(() => {
    mem = new MemoryProvider({ id: "memenc", scheme: "memenc" });
    fsRegistry.register(mem);
  });

  it("treats CRLF vs LF as equal when lineEndings='ignore' and modified when lineEndings='compare'", () => {
    const crlf = "alpha\r\nbeta\r\n";
    const lf = "alpha\nbeta\n";

    const ignored = diffText(crlf, lf, mergeRules(DEFAULT_RULES, { lineEndings: "ignore" }));
    expect(ignored.stats.modified_lines).toBe(0);
    expect(ignored.stats.equal_lines).toBe(2);

    const compared = diffText(crlf, lf, mergeRules(DEFAULT_RULES, { lineEndings: "compare" }));
    expect(compared.stats.modified_lines).toBe(2);

    const aBytes = new TextEncoder().encode(crlf);
    const bBytes = new TextEncoder().encode(lf);
    expect(contentEqual({ bytes: aBytes }, { bytes: bBytes }, mergeRules(DEFAULT_RULES, { lineEndings: "ignore" }))).toBe(true);
    expect(contentEqual({ bytes: aBytes }, { bytes: bBytes }, mergeRules(DEFAULT_RULES, { lineEndings: "compare" }))).toBe(false);
  });

  it("preserves encoding/BOM/CRLF on saveTextToFile, guards locked sessions, and refuses unrepresentable chars", async () => {
    const originalBytes = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0d, 0x0a, 0x6f, 0x6b, 0x0d, 0x0a]);
    const path = "memenc://doc.txt";
    await mem.write(path, originalBytes);

    const doc = await readFileDocument(path);
    expect(doc.encoding).toBe("windows-1252");
    expect(doc.lineEnding).toBe("\r\n");
    expect(doc.text).toBe("café\nok\n");

    // Locked session rejects write before touching file
    await expect(
      saveTextToFile(path, "doc.txt", "changed\n", { locked: true, encoding: doc.encoding })
    ).rejects.toThrow(/read-only|locked/i);

    // Unrepresentable character fails loudly and leaves file untouched
    await expect(
      saveTextToFile(path, "doc.txt", "café 😀\n", {
        encoding: doc.encoding,
        lineEnding: doc.lineEnding,
        finalNewline: doc.finalNewline,
      })
    ).rejects.toThrow(UnrepresentableCharacterError);
    expect(Array.from(await readPathBytes(path))).toEqual(Array.from(originalBytes));

    // Valid Windows-1252 edit preserves encoding and CRLF
    await saveTextToFile(path, "doc.txt", "café\nupdated\n", {
      encoding: doc.encoding,
      bom: doc.bom,
      lineEnding: doc.lineEnding,
      finalNewline: doc.finalNewline,
    });
    const saved = await readPathBytes(path);
    const reloaded = decodeText(saved);
    expect(reloaded.encoding).toBe("windows-1252");
    expect(reloaded.lineEnding).toBe("\r\n");
    expect(reloaded.text).toBe("café\nupdated\n");
  });

  it("decodes and encodes a 2 MB UTF-16LE document rapidly (performance sanity)", () => {
    const line = "The quick brown fox jumps over the lazy dog — café 12345\r\n";
    const bigText = line.repeat(18_000); // ~1M chars -> ~2 MB in UTF-16LE
    const t0 = performance.now();
    const bytes = encodeText(
      {
        text: bigText,
        encoding: "utf-16le",
        bom: true,
        confidence: "bom",
        lineEnding: "\r\n",
        mixedLineEndings: false,
        lineEndingCounts: { "\n": 0, "\r\n": 18_000, "\r": 0 },
        finalNewline: true,
      },
      { bomPolicy: "add" }
    );
    const decoded = decodeText(bytes);
    const elapsedMs = performance.now() - t0;
    console.log(
      `[bench:utf16le-2mb-roundtrip] ${(bytes.byteLength / (1024 * 1024)).toFixed(2)} MiB encoded+decoded in ${elapsedMs.toFixed(1)} ms`
    );
    expect(bytes.byteLength).toBeGreaterThan(2_000_000);
    expect(decoded.encoding).toBe("utf-16le");
    expect(decoded.lineEnding).toBe("\r\n");
    expect(decoded.lineEndingCounts["\r\n"]).toBe(18_000);
    expect(elapsedMs).toBeLessThan(perfBudget(2_000));
  });

  it("normalizes and transforms 100k lines within performance budget", () => {
    const line = "\tconst value = 42; // trailing   \r\n";
    const bigCrlf = line.repeat(100_000);
    const t0 = performance.now();
    const bytes = new TextEncoder().encode(bigCrlf);
    const doc = decodeText(bytes);
    const decodeMs = performance.now() - t0;

    const t1 = performance.now();
    const expanded = tabsToSpaces(doc.text, 2);
    const transformMs = performance.now() - t1;

    console.log(
      `[bench:100k-lines] decode+normalize=${decodeMs.toFixed(1)} ms, tabsToSpaces=${transformMs.toFixed(1)} ms`
    );
    expect(doc.lineEnding).toBe("\r\n");
    expect(doc.lineEndingCounts["\r\n"]).toBe(100_000);
    expect(expanded.startsWith("  const value = 42;")).toBe(true);
    expect(decodeMs).toBeLessThan(perfBudget(1_000));
    expect(transformMs).toBeLessThan(perfBudget(1_000));
  });
});
