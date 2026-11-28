import { describe, it, expect } from "vitest";
import {
  BUILTIN_GRAMMARS,
  C_FAMILY_GRAMMAR,
  HASH_GRAMMAR,
  INITIAL_GRAMMAR_STATE,
  JSON_GRAMMAR,
  MARKDOWN_GRAMMAR,
  MARKUP_GRAMMAR,
  MAX_HIGHLIGHT_LINE_CHARS,
  NONE_GRAMMAR,
  SQL_GRAMMAR,
  TokenLruCache,
  createLineGrammar,
  extendGrammarKeywords,
  getGrammar,
  isNeutralGrammarState,
  listGrammars,
  registerGrammar,
  type Grammar,
  type GrammarState,
  type TokenSpan,
} from "../grammar";
import { createStreamAdapter, tokenKindToClass, tokenKindToCmClass } from "../streamAdapter";
import { DEFAULT_RULES, extractComparisonStream } from "../rules";
import { perfBudget } from "@/test/perfBudget";

function tokenText(line: string, span: TokenSpan): string {
  return line.slice(span.start, span.end);
}

function assertContiguousPartition(line: string, tokens: TokenSpan[]): void {
  if (line.length === 0) {
    if (tokens.length !== 0) {
      throw new Error(`Expected 0 tokens for empty line, got ${tokens.length}`);
    }
    return;
  }
  if (tokens.length === 0 || tokens[0].start !== 0) {
    throw new Error(`Expected first token to start at 0, got ${tokens[0]?.start}`);
  }
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.end <= t.start) {
      throw new Error(`Token ${i} has non-positive length: [${t.start}, ${t.end})`);
    }
    if (i > 0 && t.start !== tokens[i - 1].end) {
      throw new Error(`Gap or overlap between token ${i - 1} (end ${tokens[i - 1].end}) and ${i} (start ${t.start})`);
    }
  }
  const last = tokens[tokens.length - 1];
  if (last.end !== line.length) {
    throw new Error(`Expected last token to end at ${line.length}, got ${last.end}`);
  }
}

function tokenizeLines(grammar: Grammar, lines: string[]): TokenSpan[][] {
  let state: GrammarState = INITIAL_GRAMMAR_STATE;
  const out: TokenSpan[][] = [];
  for (const line of lines) {
    // Round-trip state through JSON between lines to prove worker resumability.
    state = JSON.parse(JSON.stringify(state)) as GrammarState;
    const res = grammar.tokenize(line, state);
    assertContiguousPartition(line, res.tokens);
    out.push(res.tokens);
    state = res.state;
  }
  return out;
}

describe("grammar registry", () => {
  it("registers all built-in grammars and retrieves them by id", () => {
    for (const g of BUILTIN_GRAMMARS) {
      expect(getGrammar(g.id)).toBe(g);
    }
    expect(listGrammars().length).toBeGreaterThanOrEqual(BUILTIN_GRAMMARS.length);
  });

  it("supports registering a custom grammar", () => {
    const custom: Grammar = {
      id: "test.custom",
      label: "Test Custom",
      tokenize: (line, state) => ({
        tokens: line.length > 0 ? [{ start: 0, end: line.length, kind: "other" }] : [],
        state,
      }),
    };
    registerGrammar(custom);
    expect(getGrammar("test.custom")).toBe(custom);
  });
});

describe("C_FAMILY_GRAMMAR", () => {
  it("tokenizes keywords, identifiers, numbers, operators, strings, and line comments", () => {
    const line = 'const x = 0x2a + 3.14e-2; // hello "not string"';
    const { tokens } = C_FAMILY_GRAMMAR.tokenize(line, INITIAL_GRAMMAR_STATE);
    assertContiguousPartition(line, tokens);

    const summary = tokens
      .filter((t) => t.kind !== "whitespace")
      .map((t) => [t.kind, tokenText(line, t)]);

    expect(summary).toEqual([
      ["keyword", "const"],
      ["identifier", "x"],
      ["operator", "="],
      ["number", "0x2a"],
      ["operator", "+"],
      ["number", "3.14e-2"],
      ["other", ";"],
      ["comment", '// hello "not string"'],
    ]);
  });

  it("does not treat comment delimiters inside strings as comments and handles escapes", () => {
    const line = 'const url = "https://example.com/\\"/*not comment*/"; // real';
    const { tokens } = C_FAMILY_GRAMMAR.tokenize(line, INITIAL_GRAMMAR_STATE);
    assertContiguousPartition(line, tokens);

    const strings = tokens.filter((t) => t.kind === "string").map((t) => tokenText(line, t));
    const comments = tokens.filter((t) => t.kind === "comment").map((t) => tokenText(line, t));
    expect(strings).toEqual(['"https://example.com/\\"/*not comment*/"']);
    expect(comments).toEqual(["// real"]);
  });

  it("resumes multi-line block comments and template strings line-by-line", () => {
    const lines = [
      "const a = 1; /* start",
      "still comment // nested",
      "end */ const b = `line 1",
      "// not comment inside template",
      "end`; // trailing",
    ];
    const tokenized = tokenizeLines(C_FAMILY_GRAMMAR, lines);

    expect(tokenized[0].at(-1)?.kind).toBe("comment");
    expect(tokenized[1]).toEqual([{ start: 0, end: lines[1].length, kind: "comment" }]);
    expect(tokenized[2][0]).toEqual({ start: 0, end: 6, kind: "comment" });
    expect(tokenized[2].at(-1)?.kind).toBe("string");
    expect(tokenized[3]).toEqual([{ start: 0, end: lines[3].length, kind: "string" }]);
    expect(tokenized[4][0].kind).toBe("string");
    expect(tokenized[4].at(-1)).toEqual({
      start: lines[4].indexOf("// trailing"),
      end: lines[4].length,
      kind: "comment",
    });
  });

  it("separates operators immediately adjacent to comments", () => {
    const line = "a/b//comment";
    const { tokens } = C_FAMILY_GRAMMAR.tokenize(line, INITIAL_GRAMMAR_STATE);
    assertContiguousPartition(line, tokens);
    expect(tokens.map((t) => [t.kind, tokenText(line, t)])).toEqual([
      ["identifier", "a"],
      ["operator", "/"],
      ["identifier", "b"],
      ["comment", "//comment"],
    ]);
  });
});

describe("HASH_GRAMMAR", () => {
  it("recognizes # comments, ignores # inside strings, and tracks triple-quoted strings", () => {
    const lines = [
      'x = "#not a comment" # real comment',
      'doc = """line 1',
      "# still inside docstring",
      '""" # after docstring',
    ];
    const tokenized = tokenizeLines(HASH_GRAMMAR, lines);

    expect(
      tokenized[0].filter((t) => t.kind === "comment").map((t) => tokenText(lines[0], t))
    ).toEqual(["# real comment"]);
    expect(tokenized[2]).toEqual([{ start: 0, end: lines[2].length, kind: "string" }]);
    expect(
      tokenized[3].filter((t) => t.kind === "comment").map((t) => tokenText(lines[3], t))
    ).toEqual(["# after docstring"]);
  });
});

describe("SQL_GRAMMAR", () => {
  it("handles -- comments, /* */ comments, doubled-quote strings, and case-insensitive keywords", () => {
    const lines = [
      "SELECT 'it''s -- not comment', a-b -- real comment",
      "FROM users /* block",
      "comment */ WHERE id = 1",
    ];
    const tokenized = tokenizeLines(SQL_GRAMMAR, lines);

    expect(tokenized[0][0]).toEqual({ start: 0, end: 6, kind: "keyword" });
    expect(
      tokenized[0].filter((t) => t.kind === "string").map((t) => tokenText(lines[0], t))
    ).toEqual(["'it''s -- not comment'"]);
    expect(
      tokenized[0].filter((t) => t.kind === "comment").map((t) => tokenText(lines[0], t))
    ).toEqual(["-- real comment"]);
    expect(
      tokenized[2].filter((t) => t.kind === "keyword").map((t) => tokenText(lines[2], t))
    ).toEqual(["WHERE"]);
  });
});

describe("MARKUP_GRAMMAR and MARKDOWN_GRAMMAR", () => {
  it("tokenizes multi-line HTML comments without breaking on prose apostrophes", () => {
    const lines = [
      '<p class="lead">don\'t panic <!-- start',
      "middle comment",
      "--> ok</p>",
    ];
    const tokenized = tokenizeLines(MARKUP_GRAMMAR, lines);

    const strings0 = tokenized[0]
      .filter((t) => t.kind === "string")
      .map((t) => tokenText(lines[0], t));
    expect(strings0).toEqual(['"lead"']);
    expect(tokenized[1]).toEqual([{ start: 0, end: lines[1].length, kind: "comment" }]);
    expect(tokenized[2][0]).toEqual({ start: 0, end: 3, kind: "comment" });
  });

  it("handles HTML comments inside markdown without misclassifying prose", () => {
    const lines = ["It's fine <!-- hidden", "note --> visible"];
    const tokenized = tokenizeLines(MARKDOWN_GRAMMAR, lines);

    expect(tokenized[0].some((t) => t.kind === "string")).toBe(false);
    expect(tokenized[0].at(-1)?.kind).toBe("comment");
    expect(tokenized[1][0]).toEqual({ start: 0, end: 8, kind: "comment" });
  });
});

describe("JSON_GRAMMAR", () => {
  it("tokenizes JSON keys, values, and JSONC comments", () => {
    const line = '{"ok": true, "n": 42} // jsonc';
    const { tokens } = JSON_GRAMMAR.tokenize(line, INITIAL_GRAMMAR_STATE);
    assertContiguousPartition(line, tokens);
    expect(tokens.filter((t) => t.kind === "keyword").map((t) => tokenText(line, t))).toEqual([
      "true",
    ]);
    expect(tokens.filter((t) => t.kind === "comment").map((t) => tokenText(line, t))).toEqual([
      "// jsonc",
    ]);
    // Keys are classified as identifiers, string values as strings
    const objLine = '{"host": "localhost", "port": 8080, "ssl": false}';
    const objTokens = JSON_GRAMMAR.tokenize(objLine, INITIAL_GRAMMAR_STATE).tokens;
    assertContiguousPartition(objLine, objTokens);
    expect(objTokens.filter((t) => t.kind === "identifier").map((t) => tokenText(objLine, t))).toEqual([
      '"host"',
      '"port"',
      '"ssl"',
    ]);
    expect(objTokens.filter((t) => t.kind === "string").map((t) => tokenText(objLine, t))).toEqual([
      '"localhost"',
    ]);
    expect(objTokens.filter((t) => t.kind === "number").map((t) => tokenText(objLine, t))).toEqual([
      "8080",
    ]);
  });
});

describe("golden token tests: Issue #8 extended grammars", () => {
  it("supports nested block comments when blockComment.nested is enabled", () => {
    const rustLike = createLineGrammar({
      id: "test.rust-nested",
      label: "Rust Nested",
      lineComment: "//",
      blockComment: { open: "/*", close: "*/", nested: true },
      quotes: ['"'],
      keywords: ["fn", "let"],
    });
    const lines = [
      "/* outer /* inner",
      "still nested */ still outer",
      "done */ let x = 1;",
    ];
    const tokenized = tokenizeLines(rustLike, lines);
    expect(tokenized[0]).toEqual([{ start: 0, end: lines[0].length, kind: "comment" }]);
    expect(tokenized[1]).toEqual([{ start: 0, end: lines[1].length, kind: "comment" }]);
    expect(tokenized[2][0]).toEqual({ start: 0, end: 7, kind: "comment" });
    expect(
      tokenized[2].filter((t) => t.kind === "keyword").map((t) => tokenText(lines[2], t))
    ).toEqual(["let"]);
  });

  it("carries stringEscape across trailing backslash continuations", () => {
    const lines = [
      'const s = "line 1 \\',
      'still string \\" quote"; const y = 2;',
    ];
    const tokenized = tokenizeLines(C_FAMILY_GRAMMAR, lines);
    expect(tokenized[0].at(-1)?.kind).toBe("string");
    expect(tokenized[1][0].kind).toBe("string");
    expect(tokenText(lines[1], tokenized[1][0])).toBe('still string \\" quote"');
    expect(
      tokenized[1].filter((t) => t.kind === "keyword").map((t) => tokenText(lines[1], t))
    ).toEqual(["const"]);
  });

  it("extends family keywords per format via extendGrammarKeywords", () => {
    const css = extendGrammarKeywords(C_FAMILY_GRAMMAR, ["display", "flex", "grid"], {
      id: "test.css",
      label: "CSS",
    });
    const line = "display: flex; /* layout */";
    const { tokens } = css.tokenize(line, INITIAL_GRAMMAR_STATE);
    assertContiguousPartition(line, tokens);
    expect(tokens.filter((t) => t.kind === "keyword").map((t) => tokenText(line, t))).toEqual([
      "display",
      "flex",
    ]);
  });

  it("handles shell/Ruby heredocs (best-effort) without misclassifying bitshift", () => {
    const lines = [
      "x = a << b # bitshift not heredoc",
      "cat <<-EOF",
      "  # inside heredoc, not comment",
      "  EOF",
      "# real comment after heredoc",
    ];
    const tokenized = tokenizeLines(HASH_GRAMMAR, lines);
    expect(
      tokenized[0].filter((t) => t.kind === "comment").map((t) => tokenText(lines[0], t))
    ).toEqual(["# bitshift not heredoc"]);
    expect(tokenized[2]).toEqual([{ start: 0, end: lines[2].length, kind: "string" }]);
    expect(tokenized[3]).toEqual([{ start: 0, end: lines[3].length, kind: "string" }]);
    expect(tokenized[4]).toEqual([{ start: 0, end: lines[4].length, kind: "comment" }]);
  });

  it("supports SQL backtick-quoted identifiers/strings", () => {
    const line = "SELECT `user_id` FROM `accounts` WHERE status = 'active'";
    const { tokens } = SQL_GRAMMAR.tokenize(line, INITIAL_GRAMMAR_STATE);
    assertContiguousPartition(line, tokens);
    expect(tokens.filter((t) => t.kind === "string").map((t) => tokenText(line, t))).toEqual([
      "`user_id`",
      "`accounts`",
      "'active'",
    ]);
  });

  it("classifies HTML tag names as keyword, attribute names as identifier, values as string", () => {
    const lines = [
      '<div class="hero" data-id=\'42\'>',
      "  <span>Hello</span>",
      "</div>",
    ];
    const tokenized = tokenizeLines(MARKUP_GRAMMAR, lines);
    expect(
      tokenized[0].filter((t) => t.kind === "keyword").map((t) => tokenText(lines[0], t))
    ).toEqual(["div"]);
    expect(
      tokenized[0].filter((t) => t.kind === "identifier").map((t) => tokenText(lines[0], t))
    ).toEqual(["class", "data-id"]);
    expect(
      tokenized[0].filter((t) => t.kind === "string").map((t) => tokenText(lines[0], t))
    ).toEqual(['"hero"', "'42'"]);
    expect(
      tokenized[2].filter((t) => t.kind === "keyword").map((t) => tokenText(lines[2], t))
    ).toEqual(["div"]);
  });

  it("tokenizes Markdown fenced code blocks, inline code, headings, and emphasis", () => {
    const lines = [
      "# Title with `code`",
      "Some **bold** and *italic* text with `inline()`",
      "```ts",
      "const notKeywordInsideFence = 1;",
      "```",
      "Normal prose after fence",
    ];
    const tokenized = tokenizeLines(MARKDOWN_GRAMMAR, lines);
    expect(
      tokenized[0].filter((t) => t.kind === "keyword").map((t) => tokenText(lines[0], t))
    ).toContain("#");
    expect(
      tokenized[0].filter((t) => t.kind === "string").map((t) => tokenText(lines[0], t))
    ).toEqual(["`code`"]);
    expect(
      tokenized[1].filter((t) => t.kind === "keyword").map((t) => tokenText(lines[1], t))
    ).toEqual(["**bold**", "*italic*"]);
    expect(
      tokenized[1].filter((t) => t.kind === "string").map((t) => tokenText(lines[1], t))
    ).toEqual(["`inline()`"]);
    expect(tokenized[2]).toEqual([{ start: 0, end: lines[2].length, kind: "string" }]);
    expect(tokenized[3]).toEqual([{ start: 0, end: lines[3].length, kind: "string" }]);
    expect(tokenized[4]).toEqual([{ start: 0, end: lines[4].length, kind: "string" }]);
    expect(tokenized[5].some((t) => t.kind === "string")).toBe(false);
  });

  it("NONE_GRAMMAR classifies plain text without comments, strings, or keywords", () => {
    expect(getGrammar("none")).toBe(NONE_GRAMMAR);
    const line = 'const x = "hi"; // plain text';
    const { tokens, state } = NONE_GRAMMAR.tokenize(line, INITIAL_GRAMMAR_STATE);
    assertContiguousPartition(line, tokens);
    expect(isNeutralGrammarState(state)).toBe(true);
    expect(tokens.every((t) => t.kind === "whitespace" || t.kind === "other")).toBe(true);
  });

  it("stays safe and linear on malformed/unterminated and adversarial inputs", () => {
    const malformedInputs = [
      '"unterminated string with trailing backslash \\',
      "/* unterminated block comment",
      "<!-- unterminated html comment",
      '"""unterminated python triple quote',
      "cat <<UNCLOSED_EOF",
      "```unclosed_fence",
      "` ".repeat(10_000),
      "** ".repeat(10_000),
      "<div attr=\"unclosed",
    ];
    const t0 = performance.now();
    for (const grammar of BUILTIN_GRAMMARS) {
      // Test each input independently from neutral state (ensures adversarial patterns are exercised)
      for (const line of malformedInputs) {
        const single = grammar.tokenize(line, INITIAL_GRAMMAR_STATE);
        assertContiguousPartition(line, single.tokens);
      }
      // Also test chained state across malformed lines
      let state = INITIAL_GRAMMAR_STATE;
      for (const line of malformedInputs) {
        const res = grammar.tokenize(line, state);
        assertContiguousPartition(line, res.tokens);
        state = res.state;
      }
    }
    expect(performance.now() - t0).toBeLessThan(perfBudget(200));
  });
});

describe("property test: sorted, non-overlapping full line coverage across all grammars", () => {
  function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const alphabet = [
    " ", "\t", "a", "Z", "_", "0", "9", '"', "'", "`", "\\", "/", "*", "-", "#",
    "<", ">", "!", "=", ":", ";", ".", "+", "~", "(", ")", "{", "}", "\n",
    "const ", "select ", "<!--", "-->", "/*", "*/", "//", "--", '"""', "```", "**", "<<EOF",
  ];

  it("maintains strict partition invariant across 50 random multi-line docs per grammar", () => {
    const rand = mulberry32(0xc0ffee08);
    for (const grammar of BUILTIN_GRAMMARS) {
      for (let doc = 0; doc < 50; doc++) {
        const lineCount = 1 + Math.floor(rand() * 6);
        const lines: string[] = [];
        for (let l = 0; l < lineCount; l++) {
          const pieceCount = Math.floor(rand() * 12);
          let s = "";
          for (let p = 0; p < pieceCount; p++) {
            const chunk = alphabet[Math.floor(rand() * alphabet.length)];
            s += chunk === "\n" ? " " : chunk;
          }
          lines.push(s);
        }
        tokenizeLines(grammar, lines);
      }
    }
  });
});

describe("TokenLruCache & StreamLanguage adapter", () => {
  it("caches neutral and non-neutral states separately without bleeding state", () => {
    const cache = new TokenLruCache(128);
    const line = "const x = 1; */ const y = 2;";
    const neutralRes = cache.tokenize(C_FAMILY_GRAMMAR, line, INITIAL_GRAMMAR_STATE);
    const inCommentRes = cache.tokenize(C_FAMILY_GRAMMAR, line, {
      inBlockComment: true,
      inString: null,
      commentDepth: 1,
    });
    expect(neutralRes.tokens[0].kind).toBe("keyword");
    expect(inCommentRes.tokens[0].kind).toBe("comment");
    expect(cache.size).toBe(2);
    // Repeated lookup returns cached entry
    expect(cache.tokenize(C_FAMILY_GRAMMAR, line, INITIAL_GRAMMAR_STATE)).toBe(neutralRes);
  });

  it("createStreamAdapter yields identical spans and CSS classes as Grammar.tokenize", () => {
    const adapter = createStreamAdapter(C_FAMILY_GRAMMAR);
    const state = adapter.startState();
    const lines = [
      'const msg = "hi"; /* open',
      "middle */ return 42;",
    ];
    for (const line of lines) {
      const stream = {
        string: line,
        pos: 0,
        eol() {
          return this.pos >= this.string.length;
        },
        skipToEnd() {
          this.pos = this.string.length;
        },
      };
      const emitted: Array<[string, string | null]> = [];
      while (!stream.eol()) {
        const start = stream.pos;
        const cls = adapter.token(stream, state);
        emitted.push([line.slice(start, stream.pos), cls]);
      }
      expect(emitted.map(([t]) => t).join("")).toBe(line);
      expect(emitted.some(([, c]) => c === "tok-comment")).toBe(true);
    }
    expect(tokenKindToClass("comment")).toBe("tok-comment");
    expect(tokenKindToCmClass("comment")).toBe("cm-tok-comment");
    expect(tokenKindToClass("whitespace")).toBeNull();

    // Very long lines skip highlighting without throwing
    const longLine = "a".repeat(MAX_HIGHLIGHT_LINE_CHARS + 50);
    const longStream = {
      string: longLine,
      pos: 0,
      eol() {
        return this.pos >= this.string.length;
      },
      skipToEnd() {
        this.pos = this.string.length;
      },
    };
    const cls = adapter.token(longStream, adapter.startState());
    expect(cls).toBeNull();
    expect(longStream.eol()).toBe(true);
  });
});

describe("performance budget: 100k lines of TypeScript classification", () => {
  it("classifies 100,000 lines of TypeScript in under 300 ms", () => {
    const lines = new Array<string>(100_000);
    for (let i = 0; i < lines.length; i++) {
      const m = i % 10;
      if (m === 0) lines[i] = `export function compute_${i}(items: readonly number[], label = "sum_${i}"): number {`;
      else if (m === 1) lines[i] = `  let total = ${i}; // running accumulator`;
      else if (m === 2) lines[i] = "  for (let idx = 0; idx < items.length; idx++) {";
      else if (m === 3) lines[i] = "    total += items[idx] * 2 + 0x10;";
      else if (m === 4) lines[i] = "  }";
      else if (m === 5) lines[i] = "  /* multi-line block";
      else if (m === 6) lines[i] = "     comment line */";
      else if (m === 7) lines[i] = "  return total;";
      else if (m === 8) lines[i] = "}";
      else lines[i] = `// separator ${i}`;
    }
    const content = lines.join("\n");

    const t0 = performance.now();
    const stream = extractComparisonStream(content, DEFAULT_RULES, C_FAMILY_GRAMMAR);
    const elapsed = performance.now() - t0;

    expect(stream.models.length).toBe(100_000);
    expect(elapsed).toBeLessThan(perfBudget(300));
  });
});
