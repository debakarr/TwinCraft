import fsp from "node:fs/promises";
import path from "node:path";
import type { ComparisonRules } from "@/lib/compare/rules";
import { validateRulesObject, type RulesValidationOutcome } from "@/lib/compare/validateRules";
import { CliError, ExitCode, isFailOnCondition, type FailOnCondition } from "./exit";
import type { ColorMode } from "./output";

export { validateRulesObject, type RulesValidationOutcome };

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
