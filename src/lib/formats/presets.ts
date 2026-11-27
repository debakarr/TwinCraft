import { DEFAULT_IMPORTANCE_RULES, mergeRules, type ComparisonRules } from "@/lib/compare/rules";
import type { FileFormat, FormatCategory, ViewKind } from "./types";

export type RulesPresetId =
  | "exact"
  | "ignore-whitespace"
  | "ignore-case"
  | "code-aware"
  | "log-aware"
  | "custom";

export interface RulesPreset {
  id: RulesPresetId;
  label: string;
  description: string;
  patch: Partial<ComparisonRules>;
}

export const COMPARISON_RULE_PRESETS: readonly RulesPreset[] = [
  {
    id: "exact",
    label: "Exact",
    description: "Compare whitespace, case, blank lines, and comments strictly.",
    patch: {
      whitespace: "exact",
      case: "sensitive",
      lineEndings: "ignore",
      blankLines: "compare",
      comments: "compare",
      importance: { ...DEFAULT_IMPORTANCE_RULES, comments: "important" },
      replacements: [],
      lineFilters: [],
    },
  },
  {
    id: "ignore-whitespace",
    label: "Ignore Whitespace",
    description: "Ignore whitespace changes and blank lines.",
    patch: {
      whitespace: "ignore-all",
      case: "sensitive",
      lineEndings: "ignore",
      blankLines: "ignore",
      comments: "compare",
    },
  },
  {
    id: "ignore-case",
    label: "Ignore Case",
    description: "Case-insensitive comparison with exact whitespace.",
    patch: {
      whitespace: "exact",
      case: "insensitive",
      lineEndings: "ignore",
      blankLines: "compare",
      comments: "compare",
    },
  },
  {
    id: "code-aware",
    label: "Code-Aware",
    description: "Ignore trailing whitespace and treat comments as unimportant.",
    patch: {
      whitespace: "ignore-trailing",
      case: "sensitive",
      lineEndings: "ignore",
      blankLines: "compare",
      comments: "compare",
      importance: { ...DEFAULT_IMPORTANCE_RULES, comments: "unimportant" },
    },
  },
  {
    id: "log-aware",
    label: "Log-Aware",
    description: "Normalize ISO timestamps and ignore line endings for log comparison.",
    patch: {
      whitespace: "ignore-trailing",
      case: "sensitive",
      lineEndings: "ignore",
      blankLines: "ignore",
      comments: "compare",
      replacements: [
        {
          pattern: "\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z?",
          replacement: "<TIMESTAMP>",
        },
      ],
    },
  },
];

export function applyRulesPreset(
  current: Partial<ComparisonRules>,
  presetId: Exclude<RulesPresetId, "custom">
): Partial<ComparisonRules> {
  const preset = COMPARISON_RULE_PRESETS.find((p) => p.id === presetId);
  if (!preset) return { ...current };
  return mergeRules(
    {
      whitespace: "exact",
      case: "sensitive",
      lineEndings: "ignore",
      blankLines: "compare",
      comments: "compare",
      importantTokens: current.importantTokens ?? [
        "comment",
        "string",
        "keyword",
        "number",
        "identifier",
        "operator",
        "whitespace",
        "other",
      ],
      replacements: [],
      lineFilters: [],
      inlineDiffMaxChars: current.inlineDiffMaxChars ?? 10_000,
    },
    preset.patch
  );
}

export function detectRulesPreset(rules: Partial<ComparisonRules>): RulesPresetId {
  for (const preset of COMPARISON_RULE_PRESETS) {
    const p = preset.patch;
    const sameWs = (rules.whitespace ?? "exact") === (p.whitespace ?? "exact");
    const sameCase = (rules.case ?? "sensitive") === (p.case ?? "sensitive");
    const sameBlanks = (rules.blankLines ?? "compare") === (p.blankLines ?? "compare");
    const sameRepl =
      JSON.stringify(rules.replacements ?? []) === JSON.stringify(p.replacements ?? []);
    const sameFilters =
      JSON.stringify(rules.lineFilters ?? []) === JSON.stringify(p.lineFilters ?? []);
    const sameComments =
      (rules.importance?.comments ?? (rules.comments === "ignore" ? "ignore" : "important")) ===
      (p.importance?.comments ?? "important");
    if (sameWs && sameCase && sameBlanks && sameRepl && sameFilters && sameComments) {
      return preset.id;
    }
  }
  return "custom";
}

/**
 * Wizard helper: infer a ready-to-edit custom `FileFormat` from a sample file name and optional content.
 */
export function inferFormatFromSample(
  filePath: string,
  sampleText?: string,
  existingIds: ReadonlySet<string> = new Set()
): FileFormat {
  const base = filePath.replace(/\\/g, "/").split("/").pop()?.trim() || "custom";
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
  const slug = (ext || base)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "custom";

  let candidateId = `custom.${slug}`;
  let seq = 2;
  while (existingIds.has(candidateId)) {
    candidateId = `custom.${slug}-${seq++}`;
  }

  const masks = ext ? [`*.${ext}`] : [base];
  const text = sampleText ?? "";
  let grammarId = "none";
  let category: FormatCategory = "custom";
  let view: ViewKind = "text";

  if (/^\s*[{[]/.test(text) && /"\w+"\s*:/.test(text)) {
    grammarId = "json";
    category = "data";
  } else if (/^\s*</.test(text)) {
    grammarId = "markup";
    category = "data";
  } else if (/^\s*#/.test(text) || /\n\s*#/.test(text)) {
    grammarId = "hash";
    category = "code";
  } else if (/^\s*\/\//.test(text) || /\n\s*\/\//.test(text) || /\/\*/.test(text)) {
    grammarId = "c-family";
    category = "code";
  } else if (/\bSELECT\b|\bCREATE TABLE\b/i.test(text)) {
    grammarId = "sql";
    category = "code";
  } else if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    category = "text";
  }

  if (ext === "csv" || ext === "tsv") {
    view = "table";
    category = "data";
  }

  const labelBase = ext ? `.${ext.toUpperCase()} Format` : `${base} Format`;
  const isLog = ext === "log" || /^\d{4}-\d{2}-\d{2}/.test(text);

  return {
    id: candidateId,
    label: labelBase,
    description: `Custom format inferred from ${base}`,
    category,
    masks,
    detection: [
      {
        id: "rule_ext_1",
        kind: ext ? "extension" : "filename",
        include: true,
        score: 100,
        pattern: masks[0],
      },
    ],
    view,
    grammarId,
    tabWidth: grammarId === "c-family" || grammarId === "hash" ? 4 : 2,
    rules: isLog
      ? applyRulesPreset({}, "log-aware")
      : grammarId !== "none"
        ? applyRulesPreset({}, "code-aware")
        : {},
    priority: 20,
    builtin: false,
    enabled: true,
    version: 1,
  };
}
