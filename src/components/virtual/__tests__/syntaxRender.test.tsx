import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import {
  C_FAMILY_GRAMMAR,
  DEFAULT_IMPORTANCE_RULES,
  DEFAULT_RULES,
  HASH_GRAMMAR,
  MAX_HIGHLIGHT_LINE_CHARS,
  mergeRules,
} from "@/lib/compare";
import { diffText } from "@/lib/textDiff";
import {
  buildDiffGroups,
  buildRenderedSegments,
  buildRows,
  DiffRow,
} from "@/components/virtual";

function parseHex(hex: string): [number, number, number] {
  const clean = hex.replace("#", "").trim();
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return [r, g, b];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHex(hex).map((c) =>
    c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("grammar-driven importance in diffText & buildDiffGroups", () => {
  it("marks comment-only modifications as unimportant and hides them when ignoreUnimportant is true", () => {
    const left = "const x = 1; // left note\nconst y = 2;\n";
    const right = "const x = 1; // right note\nconst y = 2;\n";
    const rules = mergeRules(DEFAULT_RULES, {
      importance: { ...DEFAULT_IMPORTANCE_RULES, comments: "unimportant" },
    });
    const res = diffText(left, right, rules, C_FAMILY_GRAMMAR);

    expect(res.stats.modified_lines).toBe(1);
    expect(res.stats.unimportant_lines).toBe(1);
    expect(res.lines[0].unimportant).toBe(true);
    expect(res.lines[0].left_tokens?.some((t) => t.kind === "keyword")).toBe(true);
    expect(res.lines[0].left_tokens?.some((t) => t.kind === "comment")).toBe(true);

    expect(buildDiffGroups(res.lines)).toEqual([{ start: 0, end: 0 }]);
    expect(buildDiffGroups(res.lines, { ignoreUnimportant: true })).toEqual([]);
  });

  it("keeps lines with both code and comment changes as important while tagging unimportant spans", () => {
    const left = "const x = 1; // left note\n";
    const right = "const x = 2; // right note\n";
    const rules = mergeRules(DEFAULT_RULES, {
      importance: { ...DEFAULT_IMPORTANCE_RULES, comments: "unimportant" },
    });
    const res = diffText(left, right, rules, C_FAMILY_GRAMMAR);

    expect(res.stats.modified_lines).toBe(1);
    expect(res.lines[0].unimportant).toBeUndefined();
    expect(res.lines[0].left_unimportant?.map((s) => s.kind)).toEqual(["comment"]);
    expect(res.lines[0].right_unimportant?.map((s) => s.kind)).toEqual(["comment"]);
    expect(buildDiffGroups(res.lines, { ignoreUnimportant: true })).toEqual([{ start: 0, end: 0 }]);
  });

  it("respects string/number/keyword unimportant rules in diffText", () => {
    const left = 'msg = "hello"\ncount = 10\n';
    const right = 'msg = "world"\ncount = 20\n';
    const rules = mergeRules(DEFAULT_RULES, {
      importance: {
        ...DEFAULT_IMPORTANCE_RULES,
        strings: "unimportant",
        numbers: "unimportant",
      },
    });
    const res = diffText(left, right, rules, HASH_GRAMMAR);
    expect(res.lines.every((l) => l.unimportant === true)).toBe(true);
    expect(buildDiffGroups(res.lines, { ignoreUnimportant: true })).toEqual([]);
  });

  it("skips attaching syntax tokens for very long lines (> 10k chars) while keeping importance", () => {
    const pad = "a".repeat(MAX_HIGHLIGHT_LINE_CHARS + 100);
    const left = `const ${pad} = 1; // note A\n`;
    const right = `const ${pad} = 1; // note B\n`;
    const rules = mergeRules(DEFAULT_RULES, {
      importance: { ...DEFAULT_IMPORTANCE_RULES, comments: "unimportant" },
    });
    const res = diffText(left, right, rules, C_FAMILY_GRAMMAR);
    expect(res.lines[0].left_tokens).toBeUndefined();
    expect(res.lines[0].right_tokens).toBeUndefined();
    expect(res.lines[0].unimportant).toBe(true);
  });
});

describe("buildRenderedSegments & DiffRow syntax rendering", () => {
  it("merges overlapping syntax tokens, inline diffs, and unimportant spans contiguously", () => {
    const content = "const x = 1; // note A";
    const segments = buildRenderedSegments(content, {
      side: "left",
      tokens: [
        { start: 0, end: 5, kind: "keyword" },
        { start: 5, end: 13, kind: "other" },
        { start: 13, end: 22, kind: "comment" },
      ],
      inlineDiffs: [
        {
          left_start: 10,
          left_end: 11,
          right_start: 10,
          right_end: 11,
          left_text: "1",
          right_text: "2",
        },
        {
          left_start: 21,
          left_end: 22,
          right_start: 21,
          right_end: 22,
          left_text: "A",
          right_text: "B",
        },
      ],
      unimportantSpans: [{ start: 13, end: 22, kind: "comment" }],
      syntaxHighlighting: true,
    });

    // Contiguous coverage of [0, content.length)
    expect(segments[0].start).toBe(0);
    expect(segments.at(-1)?.end).toBe(content.length);
    for (let i = 1; i < segments.length; i++) {
      expect(segments[i].start).toBe(segments[i - 1].end);
    }

    const numDiff = segments.find((s) => content.slice(s.start, s.end) === "1")!;
    expect(numDiff.isInlineDiff).toBe(true);
    expect(numDiff.isUnimportant).toBe(false);

    const commentDiff = segments.find((s) => content.slice(s.start, s.end) === "A")!;
    expect(commentDiff.isInlineDiff).toBe(true);
    expect(commentDiff.isUnimportant).toBe(true);
    expect(commentDiff.tokenKind).toBe("comment");
  });

  it("renders token classes in DiffRow and honors syntaxHighlighting & ignoreUnimportant toggles", () => {
    const res = diffText(
      'const x = "a"; // left\n',
      'const x = "a"; // right\n',
      DEFAULT_RULES,
      C_FAMILY_GRAMMAR
    );
    const rows = buildRows(res.lines, 21);

    const highlightedHtml = renderToStaticMarkup(
      <DiffRow
        row={rows[0]}
        index={0}
        fontSize={14}
        lineHeight={21}
        wordWrap={false}
        inCurrentGroup={false}
        isActive={false}
        syntaxHighlighting={true}
        highlightChangedLines={true}
        ignoreUnimportant={false}
        onCopyRow={() => {}}
        onSelectRow={() => {}}
      />
    );
    expect(highlightedHtml).toContain("tok-keyword");
    expect(highlightedHtml).toContain("tok-string");
    expect(highlightedHtml).toContain("tok-comment");
    expect(highlightedHtml).toContain("diff-unimportant-left");
    expect(highlightedHtml).toContain("diff-inline-unimportant");

    const noHighlightHtml = renderToStaticMarkup(
      <DiffRow
        row={rows[0]}
        index={0}
        fontSize={14}
        lineHeight={21}
        wordWrap={false}
        inCurrentGroup={false}
        isActive={false}
        syntaxHighlighting={false}
        ignoreUnimportant={false}
        onCopyRow={() => {}}
        onSelectRow={() => {}}
      />
    );
    expect(noHighlightHtml).not.toContain("tok-keyword");
    expect(noHighlightHtml).toContain("diff-unimportant-left");

    const ignoredMinorHtml = renderToStaticMarkup(
      <DiffRow
        row={rows[0]}
        index={0}
        fontSize={14}
        lineHeight={21}
        wordWrap={false}
        inCurrentGroup={false}
        isActive={false}
        syntaxHighlighting={true}
        ignoreUnimportant={true}
        onCopyRow={() => {}}
        onSelectRow={() => {}}
      />
    );
    expect(ignoredMinorHtml).not.toContain("diff-unimportant-left");
    expect(ignoredMinorHtml).toContain('data-unimportant="ignored"');
  });
});

describe("theme token contrast (WCAG AA >= 4.5:1)", () => {
  it("meets WCAG AA contrast for every token color on light and dark backgrounds and diff tints", () => {
    const css = readFileSync(join(__dirname, "../../../index.css"), "utf8");
    const vars = new Map<string, string>();
    for (const m of css.matchAll(/(--color-[a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) {
      vars.set(m[1], m[2]);
    }

    const tokenNames = [
      "comment",
      "string",
      "keyword",
      "number",
      "identifier",
      "operator",
      "other",
    ];
    const lightBgs = [
      "--color-dv-bg",
      "--color-dv-diff-bg",
      "--color-dv-add-bg",
      "--color-dv-del-bg",
      "--color-dv-unimportant-bg",
    ];
    const darkBgs = [
      "--color-dv-bg-dark",
      "--color-dv-diff-bg-dark",
      "--color-dv-add-bg-dark",
      "--color-dv-del-bg-dark",
      "--color-dv-unimportant-bg-dark",
    ];

    for (const tok of tokenNames) {
      const lightFg = vars.get(`--color-tok-${tok}`);
      const darkFg = vars.get(`--color-tok-${tok}-dark`);
      expect(lightFg, `missing --color-tok-${tok}`).toBeDefined();
      expect(darkFg, `missing --color-tok-${tok}-dark`).toBeDefined();

      for (const bgKey of lightBgs) {
        const bg = vars.get(bgKey)!;
        const ratio = contrastRatio(lightFg!, bg);
        expect(ratio, `light ${tok} (${lightFg}) on ${bgKey} (${bg})`).toBeGreaterThanOrEqual(4.5);
      }
      for (const bgKey of darkBgs) {
        const bg = vars.get(bgKey)!;
        const ratio = contrastRatio(darkFg!, bg);
        expect(ratio, `dark ${tok} (${darkFg}) on ${bgKey} (${bg})`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
