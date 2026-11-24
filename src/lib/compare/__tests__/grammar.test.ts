import { describe, it, expect } from "vitest";
import {
  BUILTIN_GRAMMARS,
  C_FAMILY_GRAMMAR,
  HASH_GRAMMAR,
  INITIAL_GRAMMAR_STATE,
  JSON_GRAMMAR,
  MARKDOWN_GRAMMAR,
  MARKUP_GRAMMAR,
  SQL_GRAMMAR,
  getGrammar,
  listGrammars,
  registerGrammar,
  type Grammar,
  type GrammarState,
  type TokenSpan,
} from "../grammar";

function tokenText(line: string, span: TokenSpan): string {
  return line.slice(span.start, span.end);
}

function assertContiguousPartition(line: string, tokens: TokenSpan[]): void {
  if (line.length === 0) {
    expect(tokens).toEqual([]);
    return;
  }
  expect(tokens[0].start).toBe(0);
  for (let i = 0; i < tokens.length; i++) {
    expect(tokens[i].end).toBeGreaterThan(tokens[i].start);
    if (i > 0) {
      expect(tokens[i].start).toBe(tokens[i - 1].end);
    }
  }
  expect(tokens[tokens.length - 1].end).toBe(line.length);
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
  });
});
