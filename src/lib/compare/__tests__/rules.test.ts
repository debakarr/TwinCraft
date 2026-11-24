import { describe, it, expect } from "vitest";
import {
  C_FAMILY_GRAMMAR,
  DEFAULT_RULES,
  HASH_GRAMMAR,
  INITIAL_GRAMMAR_STATE,
  InvalidRulePatternError,
  MARKUP_GRAMMAR,
  RULES_VERSION,
  SQL_GRAMMAR,
  buildLineModel,
  contentEqual,
  extractComparisonStream,
  fromTextOptions,
  hashRules,
  linesEqual,
  mergeRules,
  normalizeLine,
  resultCacheKey,
  toTextOptions,
  type ComparisonRules,
  type WhitespaceMode,
} from "../index";
import { APP_STORE_VERSION, migrateAppState } from "@/stores/appStore";

const enc = (s: string) => new TextEncoder().encode(s);

describe("rules serialization & cache keys", () => {
  it("DEFAULT_RULES and customized rules round-trip through JSON unchanged", () => {
    const custom = mergeRules(DEFAULT_RULES, {
      whitespace: "ignore-changes",
      case: "insensitive",
      lineEndings: "compare",
      blankLines: "ignore",
      comments: "ignore",
      importantTokens: ["keyword", "identifier", "string"],
      replacements: [{ pattern: "\\d+", flags: "i", replacement: "<N>", scope: ["number"] }],
      lineFilters: [{ pattern: "^// Generated", action: "ignore" }],
      inlineDiffMaxChars: 4096,
    });

    expect(JSON.parse(JSON.stringify(DEFAULT_RULES))).toEqual(DEFAULT_RULES);
    expect(JSON.parse(JSON.stringify(custom))).toEqual(custom);
  });

  it("hashRules is stable across key order and sensitive to any rule mutation", () => {
    const a: ComparisonRules = { ...DEFAULT_RULES };
    const b: ComparisonRules = {
      inlineDiffMaxChars: DEFAULT_RULES.inlineDiffMaxChars,
      lineFilters: [...DEFAULT_RULES.lineFilters],
      replacements: [...DEFAULT_RULES.replacements],
      importantTokens: [...DEFAULT_RULES.importantTokens],
      comments: DEFAULT_RULES.comments,
      blankLines: DEFAULT_RULES.blankLines,
      lineEndings: DEFAULT_RULES.lineEndings,
      case: DEFAULT_RULES.case,
      whitespace: DEFAULT_RULES.whitespace,
    };

    expect(hashRules(a)).toBe(hashRules(b));
    expect(hashRules(a)).not.toBe(hashRules(mergeRules(a, { case: "insensitive" })));
    expect(hashRules(a)).not.toBe(hashRules(mergeRules(a, { whitespace: "ignore-all" })));
  });

  it("resultCacheKey embeds RULES_VERSION, formatId, and stable rules hash", () => {
    const key = resultCacheKey({ formatId: "text.typescript", rules: DEFAULT_RULES });
    expect(key).toContain(`v${RULES_VERSION}:`);
    expect(key).toContain(":text.typescript:");
    expect(key).toContain(hashRules(DEFAULT_RULES));

    const otherFormat = resultCacheKey({ formatId: "text.plain", rules: DEFAULT_RULES });
    const otherRules = resultCacheKey({
      formatId: "text.typescript",
      rules: mergeRules(DEFAULT_RULES, { comments: "ignore" }),
    });
    expect(key).not.toBe(otherFormat);
    expect(key).not.toBe(otherRules);
  });
});

describe("normalizeLine — whitespace modes", () => {
  const norm = (line: string, whitespace: WhitespaceMode) =>
    normalizeLine(line, {
      rules: mergeRules(DEFAULT_RULES, { whitespace }),
      tabWidth: 4,
    });

  it("exact preserves all whitespace verbatim", () => {
    expect(norm("  a\t\tb  ", "exact")).toBe("  a\t\tb  ");
  });

  it("ignore-all collapses runs to single space and trims ends", () => {
    expect(norm("  a\t\t b   c  ", "ignore-all")).toBe("a b c");
    expect(norm("   \t  ", "ignore-all")).toBe("");
  });

  it("ignore-leading trims only leading whitespace", () => {
    expect(norm(" \t foo  bar  ", "ignore-leading")).toBe("foo  bar  ");
  });

  it("ignore-trailing trims only trailing whitespace", () => {
    expect(norm("  foo  bar \t ", "ignore-trailing")).toBe("  foo  bar");
  });

  it("ignore-embedded removes whitespace between non-whitespace runs while keeping edges", () => {
    expect(norm("  foo   bar\tbaz  ", "ignore-embedded")).toBe("  foobarbaz  ");
    expect(norm("foo bar", "ignore-embedded")).toBe("foobar");
    expect(norm("   ", "ignore-embedded")).toBe("   ");
  });

  it("ignore-changes collapses whitespace runs but preserves their positions", () => {
    expect(norm("  foo\t\tbar  ", "ignore-changes")).toBe(" foo bar ");
    expect(norm(" foo bar ", "ignore-changes")).toBe(" foo bar ");
    expect(norm("foo bar", "ignore-changes")).toBe("foo bar");
    expect(norm("  foo", "ignore-changes")).not.toBe(norm("foo", "ignore-changes"));
  });
});

describe("normalizeLine — case, lineEndings, comments, tokens, replacements", () => {
  it("respects case sensitive vs insensitive", () => {
    const insensitive = mergeRules(DEFAULT_RULES, { case: "insensitive" });
    expect(linesEqual("Hello World", "hello world", DEFAULT_RULES)).toBe(false);
    expect(linesEqual("Hello World", "hello world", insensitive)).toBe(true);
  });

  it("respects lineEndings compare vs ignore", () => {
    const compareEol = mergeRules(DEFAULT_RULES, { lineEndings: "compare" });
    expect(linesEqual("abc\r\n", "abc\n", DEFAULT_RULES)).toBe(true);
    expect(linesEqual("abc\r\n", "abc\n", compareEol)).toBe(false);
    expect(linesEqual("abc\r\n", "abc\r\n", compareEol)).toBe(true);
  });

  it("removes comments when comments === 'ignore' across grammars without touching strings", () => {
    const ignoreComments = mergeRules(DEFAULT_RULES, { comments: "ignore" });

    expect(
      linesEqual("const x = 1; // comment A", "const x = 1; // comment B", ignoreComments, C_FAMILY_GRAMMAR)
    ).toBe(true);
    expect(
      linesEqual("const x = 1; // trailing", "const x = 1;", ignoreComments, C_FAMILY_GRAMMAR)
    ).toBe(true);
    // Comment-like text inside strings stays important
    expect(
      linesEqual('const s = "// a";', 'const s = "// b";', ignoreComments, C_FAMILY_GRAMMAR)
    ).toBe(false);

    expect(linesEqual("x = 1 # foo", "x = 1 # bar", ignoreComments, HASH_GRAMMAR)).toBe(true);
    expect(linesEqual("SELECT 1 -- a", "SELECT 1 -- b", ignoreComments, SQL_GRAMMAR)).toBe(true);
    expect(
      linesEqual("<div>a</div> <!-- c1 -->", "<div>a</div> <!-- c2 -->", ignoreComments, MARKUP_GRAMMAR)
    ).toBe(true);
  });

  it("tracks multi-line block comments via GrammarState and marks unimportantSpans", () => {
    const rules = mergeRules(DEFAULT_RULES, { comments: "ignore" });
    const opts = { rules, grammar: C_FAMILY_GRAMMAR, tabWidth: 2 };

    const r1 = buildLineModel("const a = 1; /* open", opts, INITIAL_GRAMMAR_STATE);
    const r2 = buildLineModel("middle line", opts, r1.state);
    const r3 = buildLineModel("close */ const b = 2;", opts, r2.state);

    expect(r1.model.comparisonKey).toBe("const a = 1;");
    expect(r1.model.unimportantSpans).toHaveLength(1);
    expect(r2.model.comparisonKey).toBe("");
    expect(r2.model.unimportantSpans).toHaveLength(1);
    expect(r3.model.comparisonKey).toBe(" const b = 2;");
    expect(r3.model.unimportantSpans).toHaveLength(1);
  });

  it("treats token kinds absent from importantTokens as unimportant", () => {
    const rules = mergeRules(DEFAULT_RULES, {
      importantTokens: ["keyword", "identifier", "operator", "whitespace", "other"],
    });
    const opts = { rules, grammar: C_FAMILY_GRAMMAR, tabWidth: 2 };
    const a = buildLineModel("const x = 123;", opts);
    const b = buildLineModel("const x = 999;", opts);

    expect(a.model.unimportantSpans.map((s) => s.kind)).toEqual(["number"]);
    expect(a.model.comparisonKey).toBe(b.model.comparisonKey);
  });

  it("applies unscoped and token-scoped replacements with unicode flag", () => {
    const unscoped = mergeRules(DEFAULT_RULES, {
      replacements: [{ pattern: "\\d{4}-\\d{2}-\\d{2}", replacement: "<DATE>" }],
    });
    expect(
      linesEqual("run 2026-01-01 to 2026-01-02", "run 2025-12-31 to 2025-12-30", unscoped)
    ).toBe(true);

    const scoped = mergeRules(DEFAULT_RULES, {
      replacements: [{ pattern: "v\\d+", flags: "i", replacement: "vX", scope: ["string"] }],
    });
    // Inside string: normalized
    expect(
      linesEqual('const v1 = "v1";', 'const v1 = "V2";', scoped, C_FAMILY_GRAMMAR)
    ).toBe(true);
    // Outside string (identifier): untouched
    expect(
      linesEqual('const v1 = "v1";', 'const v2 = "v1";', scoped, C_FAMILY_GRAMMAR)
    ).toBe(false);
  });

  it("throws InvalidRulePatternError on malformed regex patterns", () => {
    const bad = mergeRules(DEFAULT_RULES, {
      replacements: [{ pattern: "[unclosed", replacement: "" }],
    });
    expect(() => normalizeLine("abc", { rules: bad, tabWidth: 4 })).toThrow(
      InvalidRulePatternError
    );
  });
});

describe("extractComparisonStream — blankLines and lineFilters", () => {
  it("drops blank lines while preserving original line index mapping", () => {
    const rules = mergeRules(DEFAULT_RULES, { blankLines: "ignore" });
    const stream = extractComparisonStream("a\n\n  \nb\n", rules);
    expect(stream.rawLines).toEqual(["a", "", "  ", "b"]);
    expect(stream.keepIndices).toEqual([0, 3]);
    expect(stream.keys).toEqual(["a", "b"]);
  });

  it("applies ignore and keep lineFilters", () => {
    const ignoreGen = mergeRules(DEFAULT_RULES, {
      lineFilters: [{ pattern: "^// Generated:", action: "ignore" }],
    });
    expect(
      contentEqual(
        { bytes: enc("// Generated: 2026-01-01\nconst a = 1;\n") },
        { bytes: enc("// Generated: 2026-05-05\nconst a = 1;\n") },
        ignoreGen
      )
    ).toBe(true);

    const keepErrors = mergeRules(DEFAULT_RULES, {
      lineFilters: [
        { pattern: "^ERROR:", action: "keep" },
        { pattern: "IGNORABLE", action: "ignore" },
      ],
    });
    expect(
      contentEqual(
        { bytes: enc("INFO: x\nERROR: boom\nERROR: IGNORABLE 1\n") },
        { bytes: enc("INFO: y\nERROR: boom\nERROR: IGNORABLE 2\n") },
        keepErrors
      )
    ).toBe(true);
  });
});

describe("TextCompareOptions adapter & store migration", () => {
  it("converts between TextCompareOptions and ComparisonRules", () => {
    const legacy = { ignore_whitespace: true, ignore_case: true, ignore_blank_lines: true };
    const rules = fromTextOptions(legacy);
    expect(rules.whitespace).toBe("ignore-all");
    expect(rules.case).toBe("insensitive");
    expect(rules.blankLines).toBe("ignore");
    expect(toTextOptions(rules)).toEqual(legacy);
  });

  it("migrates v1 persisted store state to v2 without dropping unknown fields", () => {
    expect(APP_STORE_VERSION).toBeGreaterThanOrEqual(2);
    const v1Payload = {
      theme: "dark",
      fontSize: 16,
      folderOptions: { compare_contents: true, include_hidden: true, customFlag: "keep-me" },
      textOptions: { ignore_whitespace: true, ignore_case: false, ignore_blank_lines: true },
      unknownFutureField: { nested: 42 },
    };

    const migrated = migrateAppState(v1Payload, 1);
    expect(migrated.theme).toBe("dark");
    expect(migrated.fontSize).toBe(16);
    expect(migrated.unknownFutureField).toEqual({ nested: 42 });
    expect((migrated.folderOptions as Record<string, unknown>).content).toBe("binary");
    expect((migrated.folderOptions as Record<string, unknown>).customFlag).toBe("keep-me");
    expect((migrated.comparisonRules as ComparisonRules).whitespace).toBe("ignore-all");
    expect((migrated.comparisonRules as ComparisonRules).blankLines).toBe("ignore");
  });
});

describe("property test: random whitespace and case transforms", () => {
  // Deterministic PRNG (Mulberry32) so failures are 100% reproducible.
  function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it("matches exact rule expectations across 120 random whitespace/case mutations", () => {
    const rand = mulberry32(0xdecafbad);
    const baseLines = ["Alpha Beta Gamma", "delta Epsilon", "One Two Three Four"];
    const baseText = baseLines.join("\n") + "\n";

    const randomWs = (min: number, max: number) => {
      const len = min + Math.floor(rand() * (max - min + 1));
      let s = "";
      for (let i = 0; i < len; i++) s += rand() < 0.5 ? " " : "\t";
      return s;
    };

    for (let trial = 0; trial < 120; trial++) {
      const addLeading = rand() < 0.5;
      const addTrailing = rand() < 0.5;
      const mutateInternalWs = rand() < 0.5;
      const flipCase = rand() < 0.5;

      const mutated =
        baseLines
          .map((line) => {
            let s = line;
            if (mutateInternalWs) {
              s = s.replace(/ /g, () => randomWs(2, 4));
            }
            if (addLeading) s = randomWs(1, 3) + s;
            if (addTrailing) s = s + randomWs(1, 3);
            if (flipCase) {
              s = s
                .split("")
                .map((ch) => (rand() < 0.5 ? ch.toUpperCase() : ch.toLowerCase()))
                .join("");
            }
            return s;
          })
          .join("\n") + "\n";

      const actuallyDifferent = mutated !== baseText;
      const collapsedLines = (s: string) =>
        s
          .trimEnd()
          .split("\n")
          .map((l) => l.trim().replace(/\s+/g, " "));
      const casePreserved =
        collapsedLines(mutated).join("\n") === collapsedLines(baseText).join("\n");

      // ignore-all + insensitive ALWAYS equals baseText for these transforms
      expect(
        contentEqual(
          { bytes: enc(baseText) },
          { bytes: enc(mutated) },
          mergeRules(DEFAULT_RULES, { whitespace: "ignore-all", case: "insensitive" })
        )
      ).toBe(true);

      // exact + sensitive equals iff no actual character changed
      expect(
        contentEqual({ bytes: enc(baseText) }, { bytes: enc(mutated) }, DEFAULT_RULES)
      ).toBe(!actuallyDifferent);

      // ignore-all + sensitive equals iff case did not change
      expect(
        contentEqual(
          { bytes: enc(baseText) },
          { bytes: enc(mutated) },
          mergeRules(DEFAULT_RULES, { whitespace: "ignore-all", case: "sensitive" })
        )
      ).toBe(casePreserved);

      // ignore-changes + insensitive equals iff neither leading nor trailing ws was added
      expect(
        contentEqual(
          { bytes: enc(baseText) },
          { bytes: enc(mutated) },
          mergeRules(DEFAULT_RULES, { whitespace: "ignore-changes", case: "insensitive" })
        )
      ).toBe(!addLeading && !addTrailing);
    }
  });
});
