import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { diffText } from "../textDiff";
import { compareFolders, defaultFolderOptions } from "../folderOps";
import { storeDirectory } from "../fileStore";
import {
  DEFAULT_RULES,
  contentEqual,
  getGrammar,
  mergeRules,
  type ComparisonRules,
} from "../compare";
import { resolveFormat } from "../formats";

const enc = (s: string) => new TextEncoder().encode(s);

function makeFile(name: string, content: string): File {
  return new File([content], name, { type: "text/plain" });
}

interface MatrixCase {
  name: string;
  fileName: string;
  left: string;
  right: string;
  rules: ComparisonRules;
  expectedEqual: boolean;
}

const MATRIX: MatrixCase[] = [
  {
    name: "exact: identical files",
    fileName: "a.ts",
    left: "const x = 1;\n",
    right: "const x = 1;\n",
    rules: DEFAULT_RULES,
    expectedEqual: true,
  },
  {
    name: "exact: indentation change differs",
    fileName: "a.ts",
    left: "  const x = 1;\n",
    right: "const x = 1;\n",
    rules: DEFAULT_RULES,
    expectedEqual: false,
  },
  {
    name: "whitespace ignore-all: indentation + internal runs equal",
    fileName: "a.ts",
    left: "  const   x\t=\t1;  \n",
    right: "const x = 1;\n",
    rules: mergeRules(DEFAULT_RULES, { whitespace: "ignore-all" }),
    expectedEqual: true,
  },
  {
    name: "whitespace ignore-leading: leading matches, trailing differs",
    fileName: "a.txt",
    left: "   hello",
    right: "hello",
    rules: mergeRules(DEFAULT_RULES, { whitespace: "ignore-leading" }),
    expectedEqual: true,
  },
  {
    name: "whitespace ignore-leading: trailing whitespace still differs",
    fileName: "a.txt",
    left: "hello   ",
    right: "hello",
    rules: mergeRules(DEFAULT_RULES, { whitespace: "ignore-leading" }),
    expectedEqual: false,
  },
  {
    name: "whitespace ignore-trailing: trailing matches",
    fileName: "a.txt",
    left: "  hello  \t",
    right: "  hello",
    rules: mergeRules(DEFAULT_RULES, { whitespace: "ignore-trailing" }),
    expectedEqual: true,
  },
  {
    name: "whitespace ignore-embedded: internal spaces ignored, leading kept",
    fileName: "a.txt",
    left: "  a   b  ",
    right: "  ab  ",
    rules: mergeRules(DEFAULT_RULES, { whitespace: "ignore-embedded" }),
    expectedEqual: true,
  },
  {
    name: "whitespace ignore-changes: run length ignored, position kept",
    fileName: "a.txt",
    left: "  a\t\tb ",
    right: " a b  ",
    rules: mergeRules(DEFAULT_RULES, { whitespace: "ignore-changes" }),
    expectedEqual: true,
  },
  {
    name: "whitespace ignore-changes: missing leading run differs",
    fileName: "a.txt",
    left: " a b",
    right: "a b",
    rules: mergeRules(DEFAULT_RULES, { whitespace: "ignore-changes" }),
    expectedEqual: false,
  },
  {
    name: "case insensitive: equal",
    fileName: "a.txt",
    left: "Hello World\n",
    right: "hello world\n",
    rules: mergeRules(DEFAULT_RULES, { case: "insensitive" }),
    expectedEqual: true,
  },
  {
    name: "case sensitive: differs",
    fileName: "a.txt",
    left: "Hello World\n",
    right: "hello world\n",
    rules: mergeRules(DEFAULT_RULES, { case: "sensitive" }),
    expectedEqual: false,
  },
  {
    name: "blankLines ignore: extra blank lines equal",
    fileName: "a.txt",
    left: "a\n\n  \nb\n",
    right: "a\nb\n",
    rules: mergeRules(DEFAULT_RULES, { blankLines: "ignore" }),
    expectedEqual: true,
  },
  {
    name: "blankLines compare: extra blank lines differ",
    fileName: "a.txt",
    left: "a\n\nb\n",
    right: "a\nb\n",
    rules: mergeRules(DEFAULT_RULES, { blankLines: "compare" }),
    expectedEqual: false,
  },
  {
    name: "lineEndings ignore: CRLF equals LF",
    fileName: "a.txt",
    left: "a\r\nb\r\n",
    right: "a\nb\n",
    rules: mergeRules(DEFAULT_RULES, { lineEndings: "ignore" }),
    expectedEqual: true,
  },
  {
    name: "lineEndings compare: CRLF differs from LF",
    fileName: "a.txt",
    left: "a\r\nb\r\n",
    right: "a\nb\n",
    rules: mergeRules(DEFAULT_RULES, { lineEndings: "compare" }),
    expectedEqual: false,
  },
  {
    name: "comments ignore (TS): line & block comments ignored",
    fileName: "module.ts",
    left: "/* header v1 */\nconst x = 1; // left note\n",
    right: "/* header v2 */\nconst x = 1;\n",
    rules: mergeRules(DEFAULT_RULES, { comments: "ignore" }),
    expectedEqual: true,
  },
  {
    name: "comments compare (TS): comment change differs",
    fileName: "module.ts",
    left: "const x = 1; // left note\n",
    right: "const x = 1; // right note\n",
    rules: mergeRules(DEFAULT_RULES, { comments: "compare" }),
    expectedEqual: false,
  },
  {
    name: "comments ignore + blankLines ignore (Python): comment-only line dropped",
    fileName: "script.py",
    left: "# old header\ndef run():\n    return 1  # ok\n",
    right: "def run():\n    return 1\n",
    rules: mergeRules(DEFAULT_RULES, { comments: "ignore", blankLines: "ignore" }),
    expectedEqual: true,
  },
  {
    name: "comments ignore (SQL): -- comments ignored, code change caught",
    fileName: "query.sql",
    left: "SELECT id FROM users -- v1\n",
    right: "SELECT name FROM users -- v1\n",
    rules: mergeRules(DEFAULT_RULES, { comments: "ignore" }),
    expectedEqual: false,
  },
  {
    name: "replacements + lineFilters combined",
    fileName: "report.txt",
    left: "# Generated 2026-01-01\nid=100 status=OK\n",
    right: "# Generated 2026-02-02\nid=999 status=OK\n",
    rules: mergeRules(DEFAULT_RULES, {
      lineFilters: [{ pattern: "^# Generated", action: "ignore" }],
      replacements: [{ pattern: "id=\\d+", replacement: "id=<N>" }],
    }),
    expectedEqual: true,
  },
  {
    name: "importance comments ignore (TS): code // note equals code",
    fileName: "service.ts",
    left: "const value = 42; // note A\n",
    right: "const value = 42;\n",
    rules: mergeRules(DEFAULT_RULES, {
      importance: {
        comments: "ignore",
        strings: "important",
        keywords: "important",
        numbers: "important",
        identifiers: "important",
        operators: "important",
        whitespace: "important",
        unimportantLines: "compare",
      },
    }),
    expectedEqual: true,
  },
  {
    name: "importance comments unimportant (TS): still differs in comparisonKey",
    fileName: "service.ts",
    left: "const value = 42; // note A\n",
    right: "const value = 42; // note B\n",
    rules: mergeRules(DEFAULT_RULES, {
      importance: {
        comments: "unimportant",
        strings: "important",
        keywords: "important",
        numbers: "important",
        identifiers: "important",
        operators: "important",
        whitespace: "important",
        unimportantLines: "compare",
      },
    }),
    expectedEqual: false,
  },
  {
    name: "importance unimportantLines ignore (Python): comment-only line ignored",
    fileName: "app.py",
    left: "# header v1\ndef main():\n    return 1\n",
    right: "def main():\n    return 1\n",
    rules: mergeRules(DEFAULT_RULES, {
      importance: {
        comments: "unimportant",
        strings: "important",
        keywords: "important",
        numbers: "important",
        identifiers: "important",
        operators: "important",
        whitespace: "important",
        unimportantLines: "ignore",
      },
    }),
    expectedEqual: true,
  },
  {
    name: "importance whitespace ignore (TS): spacing differences ignored",
    fileName: "math.ts",
    left: "const x = 1 + 2;\n",
    right: "const x=1+2;\n",
    rules: mergeRules(DEFAULT_RULES, {
      importance: {
        comments: "unimportant",
        strings: "important",
        keywords: "important",
        numbers: "important",
        identifiers: "important",
        operators: "important",
        whitespace: "ignore",
        unimportantLines: "compare",
      },
    }),
    expectedEqual: true,
  },
];

describe("single equality contract: Text Compare vs Folder Compare vs contentEqual", () => {
  for (const tc of MATRIX) {
    it(`agrees on: ${tc.name}`, async () => {
      const format = resolveFormat({ path: tc.fileName, sample: enc(tc.left) });
      const grammar = format.grammarId ? getGrammar(format.grammarId) : undefined;

      // 1. Direct contentEqual
      const directEqual = contentEqual(
        { bytes: enc(tc.left) },
        { bytes: enc(tc.right) },
        tc.rules,
        grammar
      );

      // 2. Text Compare (diffText)
      const diff = diffText(tc.left, tc.right, tc.rules, grammar);
      const textEqual =
        diff.stats.modified_lines === 0 &&
        diff.stats.inserted_lines === 0 &&
        diff.stats.deleted_lines === 0;

      // 3. Folder Compare (compareFolders with content: "rules")
      const lKey = storeDirectory("L", new Map([[tc.fileName, makeFile(tc.fileName, tc.left)]]));
      const rKey = storeDirectory("R", new Map([[tc.fileName, makeFile(tc.fileName, tc.right)]]));
      const folder = await compareFolders(lKey, rKey, {
        ...defaultFolderOptions,
        content: "rules",
        rules: tc.rules,
      });
      const entry = folder.entries.find((e) => e.relative_path === tc.fileName);
      const folderEqual = entry?.status === "equal";

      expect(directEqual).toBe(tc.expectedEqual);
      expect(textEqual).toBe(tc.expectedEqual);
      expect(folderEqual).toBe(tc.expectedEqual);
    });
  }
});

describe("runtime purity: compare/ and formats/ have no DOM, React, Electron, or window refs", () => {
  function collectSourceFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
      if (entry === "__tests__") continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        out.push(...collectSourceFiles(full));
      } else if (entry.endsWith(".ts")) {
        out.push(full);
      }
    }
    return out;
  }

  it("contains zero forbidden browser/React/Electron references", () => {
    const compareDir = join(__dirname, "../compare");
    const formatsDir = join(__dirname, "../formats");
    const files = [...collectSourceFiles(compareDir), ...collectSourceFiles(formatsDir)];
    expect(files.length).toBeGreaterThanOrEqual(4);

    const forbiddenIdentifiers = [/\bwindow\b/, /\bdocument\b/, /\blocalStorage\b/];
    const forbiddenImports = [/from\s+["']react["']/, /from\s+["']electron["']/];

    for (const file of files) {
      const codeOnly = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      const withoutStrings = codeOnly
        .replace(/"(?:[^"\\]|\\.)*"/g, '""')
        .replace(/'(?:[^'\\]|\\.)*'/g, "''");
      for (const pattern of forbiddenIdentifiers) {
        expect(withoutStrings, `${file} matched forbidden pattern ${pattern}`).not.toMatch(pattern);
      }
      for (const pattern of forbiddenImports) {
        expect(codeOnly, `${file} matched forbidden pattern ${pattern}`).not.toMatch(pattern);
      }
    }
  });
});
