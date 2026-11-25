/**
 * Measurable performance benchmark for issue #8 (syntax tokenization and
 * grammar-driven importance classification).
 *
 * Run with: node scripts/bench-grammar.mjs
 */
import { performance } from "node:perf_hooks";
import { createServer } from "vite";

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

try {
  const compare = await server.ssrLoadModule("/src/lib/compare/index.ts");
  const {
    C_FAMILY_GRAMMAR,
    HASH_GRAMMAR,
    JSON_GRAMMAR,
    MARKDOWN_GRAMMAR,
    MARKUP_GRAMMAR,
    SQL_GRAMMAR,
    DEFAULT_IMPORTANCE_RULES,
    DEFAULT_RULES,
    extractComparisonStream,
    mergeRules,
  } = compare;

  function buildTypeScriptFixture(lineCount) {
    const lines = new Array(lineCount);
    for (let i = 0; i < lineCount; i++) {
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
    return lines.join("\n");
  }

  // Warm up V8 JIT on a small slice.
  extractComparisonStream(buildTypeScriptFixture(1_000), DEFAULT_RULES, C_FAMILY_GRAMMAR);

  const rulesCommentsUnimportant = mergeRules(DEFAULT_RULES, {
    importance: { ...DEFAULT_IMPORTANCE_RULES, comments: "unimportant" },
  });
  const rulesCommentsIgnore = mergeRules(DEFAULT_RULES, {
    importance: { ...DEFAULT_IMPORTANCE_RULES, comments: "ignore" },
  });

  for (const lineCount of [10_000, 100_000]) {
    const doc = buildTypeScriptFixture(lineCount);

    const t0 = performance.now();
    const s1 = extractComparisonStream(doc, rulesCommentsUnimportant, C_FAMILY_GRAMMAR);
    const classifyUnimportantMs = performance.now() - t0;

    const t1 = performance.now();
    const s2 = extractComparisonStream(doc, rulesCommentsIgnore, C_FAMILY_GRAMMAR);
    const classifyIgnoreMs = performance.now() - t1;

    console.log(
      JSON.stringify({
        grammar: "c-family (TypeScript)",
        lines: lineCount,
        bytes: doc.length,
        classifyUnimportantMs: Number(classifyUnimportantMs.toFixed(2)),
        classifyIgnoreMs: Number(classifyIgnoreMs.toFixed(2)),
        models: s1.models.length,
        keptWithIgnore: s2.keepIndices.length,
        budgetMs: lineCount === 100_000 ? 300 : undefined,
        withinBudget:
          lineCount === 100_000
            ? classifyUnimportantMs < 300 && classifyIgnoreMs < 300
            : true,
      })
    );
  }

  const samples = [
    { grammar: HASH_GRAMMAR, line: 'def run(x): return "ok"  # comment' },
    { grammar: SQL_GRAMMAR, line: "SELECT `id`, 'val' FROM users WHERE active = 1 -- note" },
    { grammar: MARKUP_GRAMMAR, line: '<div class="row" data-id="1">Hello <!-- note --></div>' },
    { grammar: JSON_GRAMMAR, line: '{"key": "value", "count": 42, "ok": true} // jsonc' },
    { grammar: MARKDOWN_GRAMMAR, line: "Text with **bold** and `inline()` <!-- note -->" },
  ];

  for (const { grammar, line } of samples) {
    const doc = Array.from({ length: 10_000 }, (_, i) => `${line} ${i}`).join("\n");
    const t0 = performance.now();
    const s = extractComparisonStream(doc, rulesCommentsUnimportant, grammar);
    const elapsedMs = performance.now() - t0;
    console.log(
      JSON.stringify({
        grammar: grammar.id,
        lines: 10_000,
        classifyMs: Number(elapsedMs.toFixed(2)),
        models: s.models.length,
      })
    );
  }
} finally {
  await server.close();
}
