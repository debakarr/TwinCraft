import fsp from "node:fs/promises";
import path from "node:path";
import {
  ALL_TOKEN_KINDS,
  type TokenKind,
} from "@/lib/compare/grammar";
import {
  DEFAULT_RULES,
  InvalidRulePatternError,
  mergeRules,
  normalizeLine,
  type ComparisonRules,
} from "@/lib/compare/rules";
import { CliError, ExitCode, isFailOnCondition, type FailOnCondition } from "./exit";
import type { ColorMode } from "./output";

const VALID_WHITESPACE = new Set([
  "exact",
  "ignore-all",
  "ignore-leading",
  "ignore-trailing",
  "ignore-embedded",
  "ignore-changes",
]);
const VALID_CASE = new Set(["sensitive", "insensitive"]);
const VALID_LINE_ENDINGS = new Set(["compare", "ignore"]);
const VALID_BLANK_LINES = new Set(["compare", "ignore"]);
const VALID_COMMENTS = new Set(["compare", "ignore"]);
const VALID_IMPORTANCE_LEVEL = new Set(["important", "unimportant"]);
const VALID_IGNORABLE_LEVEL = new Set(["important", "unimportant", "ignore"]);
const VALID_TOKEN_KINDS = new Set<string>(ALL_TOKEN_KINDS);

export interface RulesValidationOutcome {
  valid: boolean;
  rules: ComparisonRules;
  errors: string[];
  warnings: string[];
}

export function validateRulesObject(raw: unknown): RulesValidationOutcome {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      valid: false,
      rules: DEFAULT_RULES,
      errors: ["Rules JSON must be a plain object."],
      warnings,
    };
  }

  const obj = raw as Record<string, unknown>;
  const patch: Partial<ComparisonRules> = {};

  if (obj.whitespace !== undefined) {
    if (typeof obj.whitespace !== "string" || !VALID_WHITESPACE.has(obj.whitespace)) {
      errors.push(`Invalid "whitespace" mode: ${JSON.stringify(obj.whitespace)}.`);
    } else {
      patch.whitespace = obj.whitespace as ComparisonRules["whitespace"];
    }
  }

  if (obj.case !== undefined) {
    if (typeof obj.case !== "string" || !VALID_CASE.has(obj.case)) {
      errors.push(`Invalid "case" mode: ${JSON.stringify(obj.case)}.`);
    } else {
      patch.case = obj.case as ComparisonRules["case"];
    }
  }

  if (obj.lineEndings !== undefined) {
    if (typeof obj.lineEndings !== "string" || !VALID_LINE_ENDINGS.has(obj.lineEndings)) {
      errors.push(`Invalid "lineEndings" mode: ${JSON.stringify(obj.lineEndings)}.`);
    } else {
      patch.lineEndings = obj.lineEndings as ComparisonRules["lineEndings"];
    }
  }

  if (obj.blankLines !== undefined) {
    if (typeof obj.blankLines !== "string" || !VALID_BLANK_LINES.has(obj.blankLines)) {
      errors.push(`Invalid "blankLines" mode: ${JSON.stringify(obj.blankLines)}.`);
    } else {
      patch.blankLines = obj.blankLines as ComparisonRules["blankLines"];
    }
  }

  if (obj.comments !== undefined) {
    if (typeof obj.comments !== "string" || !VALID_COMMENTS.has(obj.comments)) {
      errors.push(`Invalid "comments" mode: ${JSON.stringify(obj.comments)}.`);
    } else {
      patch.comments = obj.comments as ComparisonRules["comments"];
    }
  }

  if (obj.importantTokens !== undefined) {
    if (!Array.isArray(obj.importantTokens)) {
      errors.push('"importantTokens" must be an array of token kinds.');
    } else {
      const tokens: TokenKind[] = [];
      for (const item of obj.importantTokens) {
        if (typeof item !== "string" || !VALID_TOKEN_KINDS.has(item)) {
          errors.push(`Unknown token kind in "importantTokens": ${JSON.stringify(item)}.`);
        } else {
          tokens.push(item as TokenKind);
        }
      }
      patch.importantTokens = tokens;
    }
  }

  if (obj.importance !== undefined) {
    if (!obj.importance || typeof obj.importance !== "object" || Array.isArray(obj.importance)) {
      errors.push('"importance" must be an object.');
    } else {
      const imp = obj.importance as Record<string, unknown>;
      const resolvedImp: NonNullable<ComparisonRules["importance"]> = {
        comments: "unimportant",
        strings: "important",
        keywords: "important",
        numbers: "important",
        identifiers: "important",
        operators: "important",
        whitespace: "important",
        unimportantLines: "compare",
      };
      for (const key of ["comments", "whitespace"] as const) {
        if (imp[key] !== undefined) {
          if (typeof imp[key] !== "string" || !VALID_IGNORABLE_LEVEL.has(imp[key] as string)) {
            errors.push(`Invalid importance.${key}: ${JSON.stringify(imp[key])}.`);
          } else {
            resolvedImp[key] = imp[key] as "important" | "unimportant" | "ignore";
          }
        }
      }
      for (const key of ["strings", "keywords", "numbers", "identifiers", "operators"] as const) {
        if (imp[key] !== undefined) {
          if (typeof imp[key] !== "string" || !VALID_IMPORTANCE_LEVEL.has(imp[key] as string)) {
            errors.push(`Invalid importance.${key}: ${JSON.stringify(imp[key])}.`);
          } else {
            resolvedImp[key] = imp[key] as "important" | "unimportant";
          }
        }
      }
      if (imp.unimportantLines !== undefined) {
        if (imp.unimportantLines !== "compare" && imp.unimportantLines !== "ignore") {
          errors.push(`Invalid importance.unimportantLines: ${JSON.stringify(imp.unimportantLines)}.`);
        } else {
          resolvedImp.unimportantLines = imp.unimportantLines;
        }
      }
      patch.importance = resolvedImp;
    }
  }

  if (obj.replacements !== undefined) {
    if (!Array.isArray(obj.replacements)) {
      errors.push('"replacements" must be an array.');
    } else {
      const reps: ComparisonRules["replacements"] = [];
      for (let i = 0; i < obj.replacements.length; i++) {
        const entry = obj.replacements[i] as Record<string, unknown> | null;
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          errors.push(`replacements[${i}] must be an object.`);
          continue;
        }
        if (typeof entry.pattern !== "string" || entry.pattern.length === 0) {
          errors.push(`replacements[${i}].pattern must be a non-empty string.`);
          continue;
        }
        if (typeof entry.replacement !== "string") {
          errors.push(`replacements[${i}].replacement must be a string.`);
          continue;
        }
        if (entry.flags !== undefined && typeof entry.flags !== "string") {
          errors.push(`replacements[${i}].flags must be a string.`);
          continue;
        }
        if (entry.scope !== undefined) {
          if (
            !Array.isArray(entry.scope) ||
            entry.scope.some((s) => typeof s !== "string" || !VALID_TOKEN_KINDS.has(s))
          ) {
            errors.push(`replacements[${i}].scope must contain valid token kinds.`);
            continue;
          }
        }
        reps.push({
          pattern: entry.pattern,
          ...(entry.flags !== undefined ? { flags: entry.flags } : {}),
          replacement: entry.replacement,
          ...(entry.scope !== undefined ? { scope: entry.scope as TokenKind[] } : {}),
        });
      }
      patch.replacements = reps;
    }
  }

  if (obj.lineFilters !== undefined) {
    if (!Array.isArray(obj.lineFilters)) {
      errors.push('"lineFilters" must be an array.');
    } else {
      const filters: ComparisonRules["lineFilters"] = [];
      for (let i = 0; i < obj.lineFilters.length; i++) {
        const entry = obj.lineFilters[i] as Record<string, unknown> | null;
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          errors.push(`lineFilters[${i}] must be an object.`);
          continue;
        }
        if (typeof entry.pattern !== "string" || entry.pattern.length === 0) {
          errors.push(`lineFilters[${i}].pattern must be a non-empty string.`);
          continue;
        }
        if (entry.action !== "ignore" && entry.action !== "keep") {
          errors.push(`lineFilters[${i}].action must be "ignore" or "keep".`);
          continue;
        }
        if (entry.flags !== undefined && typeof entry.flags !== "string") {
          errors.push(`lineFilters[${i}].flags must be a string.`);
          continue;
        }
        filters.push({
          pattern: entry.pattern,
          ...(entry.flags !== undefined ? { flags: entry.flags } : {}),
          action: entry.action,
        });
      }
      patch.lineFilters = filters;
    }
  }

  if (obj.inlineDiffMaxChars !== undefined) {
    if (
      typeof obj.inlineDiffMaxChars !== "number" ||
      !Number.isInteger(obj.inlineDiffMaxChars) ||
      obj.inlineDiffMaxChars < 0
    ) {
      errors.push('"inlineDiffMaxChars" must be a non-negative integer.');
    } else {
      patch.inlineDiffMaxChars = obj.inlineDiffMaxChars;
    }
  }

  const rules = mergeRules(DEFAULT_RULES, patch);

  // Verify every regex pattern compiles cleanly through the #1 rule compiler.
  if (errors.length === 0) {
    try {
      normalizeLine("test", { rules, tabWidth: 4 });
    } catch (err) {
      if (err instanceof InvalidRulePatternError) {
        errors.push(err.message);
      } else {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    // Also validate scoped replacements explicitly in case normalizeLine skipped them without grammar.
    for (const rep of rules.replacements) {
      try {
        new RegExp(rep.pattern, `gu${rep.flags ?? ""}`.replace(/(.)(?=.*\1)/g, ""));
      } catch (err) {
        errors.push(`Invalid replacement pattern /${rep.pattern}/${rep.flags ?? ""}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return {
    valid: errors.length === 0,
    rules,
    errors,
    warnings,
  };
}

export async function readAndValidateRulesFile(filePath: string): Promise<RulesValidationOutcome> {
  const resolved = path.resolve(filePath);
  let rawText: string;
  try {
    rawText = await fsp.readFile(resolved, "utf8");
  } catch (err) {
    const code = (err as { code?: string })?.code ?? "EIO";
    throw new CliError(
      ExitCode.IO_ERROR,
      code,
      `Cannot read rules file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      { path: filePath, cause: err }
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new CliError(
      ExitCode.PARSE_ERROR,
      "ERR_INVALID_JSON",
      `Invalid JSON in rules file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      { path: filePath, cause: err }
    );
  }

  return validateRulesObject(parsed);
}

export interface CliPolicyConfig {
  view?: string;
  format?: string;
  rules?: ComparisonRules;
  rulesFile?: string;
  ignore?: string[];
  exclude?: string[];
  json?: boolean;
  quiet?: boolean;
  verbose?: boolean;
  color?: ColorMode;
  failOn?: FailOnCondition;
  timeout?: number;
  maxEntries?: number;
  quick?: string;
  content?: string;
  ignoreWhitespace?: boolean;
  ignoreCase?: boolean;
  ignoreBlankLines?: boolean;
  ignoreComments?: boolean;
  recursive?: boolean;
}

export async function loadCliConfigFile(filePath: string): Promise<CliPolicyConfig> {
  const resolved = path.resolve(filePath);
  let rawText: string;
  try {
    rawText = await fsp.readFile(resolved, "utf8");
  } catch (err) {
    const code = (err as { code?: string })?.code ?? "EIO";
    throw new CliError(
      ExitCode.IO_ERROR,
      code,
      `Cannot read config file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      { path: filePath, cause: err }
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch (err) {
    throw new CliError(
      ExitCode.PARSE_ERROR,
      "ERR_INVALID_CONFIG",
      `Invalid JSON in config file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      { path: filePath, cause: err }
    );
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CliError(ExitCode.PARSE_ERROR, "ERR_INVALID_CONFIG", "Config file must be a JSON object.", {
      path: filePath,
    });
  }

  const obj = raw as Record<string, unknown>;
  const cfg: CliPolicyConfig = {};

  if (typeof obj.view === "string") cfg.view = obj.view;
  if (typeof obj.format === "string") cfg.format = obj.format;
  if (typeof obj.rulesFile === "string") {
    const baseDir = path.dirname(resolved);
    cfg.rulesFile = path.resolve(baseDir, obj.rulesFile);
  }
  if (obj.rules !== undefined) {
    const validated = validateRulesObject(obj.rules);
    if (!validated.valid) {
      throw new CliError(
        ExitCode.PARSE_ERROR,
        "ERR_INVALID_RULE",
        `Invalid rules in config "${filePath}": ${validated.errors.join("; ")}`,
        { path: filePath }
      );
    }
    cfg.rules = validated.rules;
  }
  if (Array.isArray(obj.ignore)) {
    cfg.ignore = obj.ignore.filter((v): v is string => typeof v === "string");
  }
  if (Array.isArray(obj.exclude)) {
    cfg.exclude = obj.exclude.filter((v): v is string => typeof v === "string");
  }
  if (typeof obj.json === "boolean") cfg.json = obj.json;
  if (typeof obj.quiet === "boolean") cfg.quiet = obj.quiet;
  if (typeof obj.verbose === "boolean") cfg.verbose = obj.verbose;
  if (obj.color === "auto" || obj.color === "always" || obj.color === "never") cfg.color = obj.color;
  if (obj.failOn !== undefined) {
    if (!isFailOnCondition(obj.failOn)) {
      throw new CliError(
        ExitCode.PARSE_ERROR,
        "ERR_INVALID_CONFIG",
        `Invalid failOn in config "${filePath}": ${String(obj.failOn)}`,
        { path: filePath }
      );
    }
    cfg.failOn = obj.failOn;
  }
  if (typeof obj.timeout === "number" && Number.isFinite(obj.timeout) && obj.timeout > 0) {
    cfg.timeout = obj.timeout;
  }
  if (typeof obj.maxEntries === "number" && Number.isInteger(obj.maxEntries) && obj.maxEntries >= 0) {
    cfg.maxEntries = obj.maxEntries;
  }
  if (typeof obj.quick === "string") cfg.quick = obj.quick;
  if (typeof obj.content === "string") cfg.content = obj.content;
  if (typeof obj.ignoreWhitespace === "boolean") cfg.ignoreWhitespace = obj.ignoreWhitespace;
  if (typeof obj.ignoreCase === "boolean") cfg.ignoreCase = obj.ignoreCase;
  if (typeof obj.ignoreBlankLines === "boolean") cfg.ignoreBlankLines = obj.ignoreBlankLines;
  if (typeof obj.ignoreComments === "boolean") cfg.ignoreComments = obj.ignoreComments;
  if (typeof obj.recursive === "boolean") cfg.recursive = obj.recursive;

  return cfg;
}
