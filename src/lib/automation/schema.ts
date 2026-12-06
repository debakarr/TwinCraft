/**
 * Declarative, versioned Automation Recipe schema, parser, and static validator (#27).
 *
 * Security & correctness invariants:
 * - Zero React, DOM, Electron, Zustand, or Node-only imports (works in CLI, browser, worker).
 * - Bounded recipe byte length (256 KiB) and step count (50).
 * - Strictly declarative actions only: no `exec`, `shell`, `script`, `eval`, or arbitrary code.
 * - Rejects duplicate step IDs, cycles/forward step references, invalid expressions, and
 *   unallowlisted environment variables at validation time.
 * - Destructive steps require explicit recipe confirmation flags AND runtime confirmation.
 */
import type { ComparisonRules } from "@/lib/compare/rules";
import { validateRulesObject } from "@/lib/compare/validateRules";
import {
  BUILTIN_DISPLAY_FILTER_MAP,
  BUILTIN_FILTER_PRESETS,
  parseFilterExpressionText,
  parseSizeWithUnit,
  type StatusGroup,
  ALL_STATUS_GROUPS,
} from "@/lib/folder/filters";
import type { OverwritePolicy } from "@/lib/folder/operations";
import type { EntryStatus } from "@/types";
import {
  ExpressionError,
  parseExpression,
  validateExpressionAst,
  validateTemplateString,
  type ExprLiteralValue,
  type ExpressionValidationContext,
} from "./expressions";
import { parseYamlSubset, YamlParseError } from "./yamlLite";

export const RECIPE_SCHEMA_VERSION = 1 as const;
export const MAX_RECIPE_BYTES = 256 * 1024;
export const MAX_RECIPE_STEPS = 50;
export const MAX_RECIPE_FILTERS = 64;
export const MAX_ENV_ALLOWLIST = 32;

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SAFE_ENV_NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;

export type RecipeAction =
  | "compare"
  | "filter"
  | "copy"
  | "move"
  | "delete"
  | "sync"
  | "merge"
  | "snapshot"
  | "patch"
  | "report";

export const VALID_RECIPE_ACTIONS: ReadonlySet<RecipeAction> = new Set([
  "compare",
  "filter",
  "copy",
  "move",
  "delete",
  "sync",
  "merge",
  "snapshot",
  "patch",
  "report",
]);

const FORBIDDEN_CODE_ACTIONS = new Set([
  "exec",
  "shell",
  "sh",
  "bash",
  "cmd",
  "command",
  "run",
  "script",
  "eval",
  "js",
  "plugin",
  "spawn",
]);

export type RecipeOnError = "stop" | "continue";
export type RecipeFailOn = "same" | "different" | "error" | "conflict";
export type RecipeSyncPreset =
  | "update-left"
  | "update-right"
  | "update-both"
  | "mirror-left"
  | "mirror-right";
export type RecipeCompareContent = "size" | "crc32" | "binary" | "rules" | "structure" | "auto" | "none";
export type RecipeCompareView = "auto" | "folder" | "text" | "hex" | "table" | "picture";
export type RecipeReportFormat = "html" | "md" | "txt" | "csv" | "json";
export type RecipeReportInclude = "all" | "differences";
export type RecipeMergeConflicts = "fail" | "markers" | "skip";

export interface RecipeDefaults {
  left?: string;
  right?: string;
  base?: string;
  rules?: Partial<ComparisonRules>;
  ignore?: string[];
  exclude?: string[];
  recursive?: boolean;
  allowOutsideRoot?: boolean;
}

export interface RecipeStepBase {
  id: string;
  action: RecipeAction;
  when?: string;
  dryRun?: boolean;
  continueOnError?: boolean;
}

export interface CompareStep extends RecipeStepBase {
  action: "compare";
  left?: string;
  right?: string;
  baseline?: string;
  view?: RecipeCompareView;
  content?: RecipeCompareContent;
  quick?: "size" | "crc32" | "binary" | "rules" | "structure" | "auto";
  rules?: Partial<ComparisonRules>;
  filters?: {
    include?: string[];
    exclude?: string[];
  };
  ignore?: string[];
  exclude?: string[];
  ignoreWhitespace?: boolean;
  ignoreCase?: boolean;
  ignoreBlankLines?: boolean;
  ignoreComments?: boolean;
  recursive?: boolean;
}

export interface FilterStep extends RecipeStepBase {
  action: "filter";
  from: string;
  status?: Array<StatusGroup | EntryStatus>;
  include?: string[];
  exclude?: string[];
  extensions?: string[];
  minSize?: number | string;
  maxSize?: number | string;
  newerThanDays?: number;
  expression?: string;
  preset?: string;
}

export interface CopyMoveStep extends RecipeStepBase {
  action: "copy" | "move";
  from?: string;
  left?: string;
  right?: string;
  direction?: "left-to-right" | "right-to-left";
  to?: string;
  paths?: string[];
  overwrite?: OverwritePolicy;
  /** Required in recipe when `overwrite` can replace existing destinations (`replace` | `if-newer` | `if-different`). */
  confirmOverwrite?: boolean;
  /** Required in recipe for `move` steps (unless `dryRun: true`). */
  confirmMove?: boolean;
  /** Generic explicit confirmation flag accepted as alternative to action-specific confirm flags. */
  confirm?: boolean;
}

export interface DeleteStep extends RecipeStepBase {
  action: "delete";
  from?: string;
  left?: string;
  right?: string;
  side: "left" | "right";
  paths?: string[];
  toTrash?: boolean;
  /** Required in recipe for any live delete step. */
  confirmDelete?: boolean;
  /** Required in recipe in addition to `confirmDelete` when `toTrash: false`. */
  confirmPermanent?: boolean;
  confirm?: boolean;
}

export interface SyncStep extends RecipeStepBase {
  action: "sync";
  from?: string;
  left?: string;
  right?: string;
  preset: RecipeSyncPreset;
  /** Sync is plan-only by default (`false`). Must be `true` + confirmed to mutate disk. */
  execute?: boolean;
  deleteToTrash?: boolean;
  verify?: boolean;
  overrides?: Record<string, "copy-lr" | "copy-rl" | "delete-left" | "delete-right" | "skip">;
  /** Required in recipe when `execute: true` and `!dryRun`. */
  confirmSync?: boolean;
  /** Required in recipe when `execute: true` with `mirror-*` and `deleteToTrash: false`. */
  confirmPermanent?: boolean;
  confirm?: boolean;
}

export interface MergeStep extends RecipeStepBase {
  action: "merge";
  left?: string;
  base?: string;
  right?: string;
  output?: string;
  favor?: "left" | "right";
  conflicts?: RecipeMergeConflicts;
  noBackup?: boolean;
  rules?: Partial<ComparisonRules>;
  confirm?: boolean;
}

export interface SnapshotStep extends RecipeStepBase {
  action: "snapshot";
  operation: "create" | "verify";
  root?: string;
  output?: string;
  snapshot?: string;
  crc32?: boolean;
  followSymlinks?: boolean;
  emptyDirs?: boolean;
  includeHidden?: boolean;
}

export interface PatchStep extends RecipeStepBase {
  action: "patch";
  patchFile: string;
  root?: string;
  strip?: number;
  offset?: number;
  fuzz?: boolean;
  reverse?: boolean;
  keepGoing?: boolean;
  applyRenames?: boolean;
  confirmPatch?: boolean;
  confirm?: boolean;
}

export interface ReportStep extends RecipeStepBase {
  action: "report";
  from?: string;
  left?: string;
  right?: string;
  format?: RecipeReportFormat;
  include?: RecipeReportInclude;
  context?: number;
  output?: string;
}

export type RecipeStep =
  | CompareStep
  | FilterStep
  | CopyMoveStep
  | DeleteStep
  | SyncStep
  | MergeStep
  | SnapshotStep
  | PatchStep
  | ReportStep;

export interface Recipe {
  version: 1;
  name: string;
  description?: string;
  defaults?: RecipeDefaults;
  vars?: Record<string, ExprLiteralValue>;
  envAllowlist?: string[];
  allowOutsideRoot?: boolean;
  onError: RecipeOnError;
  dryRun?: boolean;
  failOn?: RecipeFailOn;
  steps: RecipeStep[];
}

export interface RecipeValidationError {
  code: string;
  path: string;
  stepId?: string;
  message: string;
}

export interface RecipeValidationResult {
  valid: boolean;
  recipe?: Recipe;
  errors: RecipeValidationError[];
  warnings: string[];
  hasMutatingSteps: boolean;
  hasDestructiveSteps: boolean;
}

const VALID_OVERWRITE = new Set<OverwritePolicy>([
  "ask",
  "replace",
  "skip",
  "if-newer",
  "if-different",
]);
const VALID_SYNC_PRESETS = new Set<RecipeSyncPreset>([
  "update-left",
  "update-right",
  "update-both",
  "mirror-left",
  "mirror-right",
]);
const VALID_COMPARE_CONTENT = new Set<RecipeCompareContent>([
  "size",
  "crc32",
  "binary",
  "rules",
  "structure",
  "auto",
  "none",
]);
const VALID_COMPARE_VIEW = new Set<RecipeCompareView>([
  "auto",
  "folder",
  "text",
  "hex",
  "table",
  "picture",
]);
const VALID_REPORT_FORMAT = new Set<RecipeReportFormat>(["html", "md", "txt", "csv", "json"]);
const VALID_STATUS_GROUPS = new Set<string>(ALL_STATUS_GROUPS);
const VALID_ENTRY_STATUSES = new Set<string>([
  "equal",
  "different",
  "left_only",
  "right_only",
  "left_newer",
  "right_newer",
  "error",
  "unknown",
  "link",
  "folder_equal",
  "folder_different",
  "folder_left_only",
  "folder_right_only",
  "folder_error",
  "folder_link",
]);
const VALID_PRESET_IDS = new Set<string>([
  ...Object.keys(BUILTIN_DISPLAY_FILTER_MAP),
  ...BUILTIN_FILTER_PRESETS.map((p) => p.id),
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function asStringArray(
  val: unknown,
  fieldPath: string,
  errors: RecipeValidationError[],
  stepId?: string
): string[] | undefined {
  if (val === undefined) return undefined;
  if (!Array.isArray(val)) {
    errors.push({ code: "ERR_SCHEMA", path: fieldPath, stepId, message: `"${fieldPath}" must be an array of strings.` });
    return undefined;
  }
  if (val.length > MAX_RECIPE_FILTERS) {
    errors.push({
      code: "ERR_BOUNDS",
      path: fieldPath,
      stepId,
      message: `"${fieldPath}" exceeds maximum length of ${MAX_RECIPE_FILTERS}.`,
    });
    return undefined;
  }
  const out: string[] = [];
  for (let i = 0; i < val.length; i++) {
    if (typeof val[i] !== "string" || val[i].trim() === "") {
      errors.push({
        code: "ERR_SCHEMA",
        path: `${fieldPath}[${i}]`,
        stepId,
        message: `"${fieldPath}[${i}]" must be a non-empty string.`,
      });
    } else {
      out.push(val[i]);
    }
  }
  return out;
}

function checkTemplate(
  val: unknown,
  fieldPath: string,
  exprCtx: ExpressionValidationContext,
  errors: RecipeValidationError[],
  stepId?: string
): string | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== "string" || val.trim() === "") {
    errors.push({
      code: "ERR_SCHEMA",
      path: fieldPath,
      stepId,
      message: `"${fieldPath}" must be a non-empty string.`,
    });
    return undefined;
  }
  if (val.includes("\0")) {
    errors.push({
      code: "ERR_SECURITY",
      path: fieldPath,
      stepId,
      message: `"${fieldPath}" must not contain NUL bytes.`,
    });
    return undefined;
  }
  try {
    validateTemplateString(val, exprCtx);
  } catch (err) {
    errors.push({
      code: err instanceof ExpressionError ? err.code : "ERR_EXPR_VALIDATION",
      path: fieldPath,
      stepId,
      message: err instanceof Error ? err.message : String(err),
    });
  }
  return val;
}

/**
 * Parse raw JSON or YAML recipe text into an unvalidated plain object.
 */
export function parseRecipeText(
  rawText: string,
  opts?: { format?: "json" | "yaml" | "auto"; filePath?: string }
): { ok: true; data: unknown; detectedFormat: "json" | "yaml" } | { ok: false; error: RecipeValidationError } {
  if (typeof rawText !== "string") {
    return {
      ok: false,
      error: { code: "ERR_PARSE", path: "$", message: "Recipe input must be a string." },
    };
  }
  const byteLength = new TextEncoder().encode(rawText).byteLength;
  if (byteLength > MAX_RECIPE_BYTES) {
    return {
      ok: false,
      error: {
        code: "ERR_BOUNDS",
        path: "$",
        message: `Recipe exceeds maximum size of ${MAX_RECIPE_BYTES} bytes (got ${byteLength}).`,
      },
    };
  }
  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: { code: "ERR_PARSE", path: "$", message: "Recipe document is empty." },
    };
  }

  let format = opts?.format ?? "auto";
  if (format === "auto") {
    const ext = opts?.filePath?.toLowerCase() ?? "";
    if (ext.endsWith(".yml") || ext.endsWith(".yaml")) {
      format = "yaml";
    } else if (ext.endsWith(".json") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
      format = "json";
    } else {
      format = "yaml";
    }
  }

  if (format === "json") {
    try {
      return { ok: true, data: JSON.parse(trimmed), detectedFormat: "json" };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: "ERR_PARSE",
          path: "$",
          message: `Invalid recipe JSON: ${err instanceof Error ? err.message : String(err)}`,
        },
      };
    }
  }

  try {
    return { ok: true, data: parseYamlSubset(rawText), detectedFormat: "yaml" };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: err instanceof YamlParseError ? "ERR_PARSE" : "ERR_PARSE",
        path: "$",
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

export function isStepMutating(step: RecipeStep, recipeDryRun = false): boolean {
  if (recipeDryRun || step.dryRun) return false;
  switch (step.action) {
    case "compare":
    case "filter":
      return false;
    case "sync":
      return Boolean(step.execute);
    case "snapshot":
      return step.operation === "create";
    case "report":
      return Boolean(step.output);
    case "merge":
      return Boolean(step.output);
    case "copy":
    case "move":
    case "delete":
    case "patch":
      return true;
  }
}

export function isStepDestructive(step: RecipeStep, recipeDryRun = false): boolean {
  if (recipeDryRun || step.dryRun) return false;
  switch (step.action) {
    case "delete":
    case "move":
    case "patch":
      return true;
    case "copy":
      return (
        step.overwrite === "replace" ||
        step.overwrite === "if-newer" ||
        step.overwrite === "if-different"
      );
    case "sync":
      return Boolean(step.execute);
    case "merge":
      return Boolean(step.output && (step.conflicts === "markers" || step.noBackup));
    default:
      return false;
  }
}

/**
 * Validate a parsed recipe object (schema, bounds, unique IDs, DAG order, expressions, confirmations).
 */
export function validateRecipe(raw: unknown): RecipeValidationResult {
  const errors: RecipeValidationError[] = [];
  const warnings: string[] = [];

  if (!isPlainObject(raw)) {
    return {
      valid: false,
      errors: [{ code: "ERR_SCHEMA", path: "$", message: "Recipe root must be a plain object." }],
      warnings,
      hasMutatingSteps: false,
      hasDestructiveSteps: false,
    };
  }

  if (raw.version !== RECIPE_SCHEMA_VERSION) {
    errors.push({
      code: "ERR_SCHEMA",
      path: "version",
      message: `Unsupported recipe version ${JSON.stringify(raw.version)}. Expected version: ${RECIPE_SCHEMA_VERSION}.`,
    });
  }

  if (typeof raw.name !== "string" || raw.name.trim().length === 0) {
    errors.push({
      code: "ERR_SCHEMA",
      path: "name",
      message: 'Recipe "name" must be a non-empty string.',
    });
  } else if (raw.name.length > 128) {
    errors.push({
      code: "ERR_BOUNDS",
      path: "name",
      message: 'Recipe "name" must not exceed 128 characters.',
    });
  }

  if (raw.description !== undefined && typeof raw.description !== "string") {
    errors.push({
      code: "ERR_SCHEMA",
      path: "description",
      message: 'Recipe "description" must be a string.',
    });
  }

  const onErrorRaw = raw.onError ?? "stop";
  if (onErrorRaw !== "stop" && onErrorRaw !== "continue") {
    errors.push({
      code: "ERR_SCHEMA",
      path: "onError",
      message: `Invalid "onError" value ${JSON.stringify(onErrorRaw)}. Expected "stop" or "continue".`,
    });
  }

  if (raw.dryRun !== undefined && typeof raw.dryRun !== "boolean") {
    errors.push({ code: "ERR_SCHEMA", path: "dryRun", message: '"dryRun" must be a boolean.' });
  }

  if (raw.allowOutsideRoot !== undefined && typeof raw.allowOutsideRoot !== "boolean") {
    errors.push({
      code: "ERR_SCHEMA",
      path: "allowOutsideRoot",
      message: '"allowOutsideRoot" must be a boolean.',
    });
  }

  if (
    raw.failOn !== undefined &&
    raw.failOn !== "same" &&
    raw.failOn !== "different" &&
    raw.failOn !== "error" &&
    raw.failOn !== "conflict"
  ) {
    errors.push({
      code: "ERR_SCHEMA",
      path: "failOn",
      message: `Invalid "failOn" value ${JSON.stringify(raw.failOn)}. Expected same|different|error|conflict.`,
    });
  }

  // Env allowlist
  const envAllowlist = new Set<string>();
  if (raw.envAllowlist !== undefined) {
    if (!Array.isArray(raw.envAllowlist)) {
      errors.push({ code: "ERR_SCHEMA", path: "envAllowlist", message: '"envAllowlist" must be an array.' });
    } else if (raw.envAllowlist.length > MAX_ENV_ALLOWLIST) {
      errors.push({
        code: "ERR_BOUNDS",
        path: "envAllowlist",
        message: `"envAllowlist" exceeds maximum length of ${MAX_ENV_ALLOWLIST}.`,
      });
    } else {
      for (let i = 0; i < raw.envAllowlist.length; i++) {
        const name = raw.envAllowlist[i];
        if (typeof name !== "string" || !SAFE_ENV_NAME_RE.test(name)) {
          errors.push({
            code: "ERR_SCHEMA",
            path: `envAllowlist[${i}]`,
            message: `Invalid env variable name ${JSON.stringify(name)} in envAllowlist.`,
          });
        } else {
          envAllowlist.add(name);
        }
      }
    }
  }

  // Vars
  const declaredVars = new Set<string>();
  const cleanVars: Record<string, ExprLiteralValue> = {};
  if (raw.vars !== undefined) {
    if (!isPlainObject(raw.vars)) {
      errors.push({ code: "ERR_SCHEMA", path: "vars", message: '"vars" must be a plain object.' });
    } else {
      for (const [k, v] of Object.entries(raw.vars)) {
        if (!SAFE_ID_RE.test(k)) {
          errors.push({
            code: "ERR_SCHEMA",
            path: `vars.${k}`,
            message: `Invalid variable name "${k}".`,
          });
          continue;
        }
        if (v !== null && typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
          errors.push({
            code: "ERR_SCHEMA",
            path: `vars.${k}`,
            message: `Variable "vars.${k}" must be a string, number, boolean, or null.`,
          });
          continue;
        }
        declaredVars.add(k);
        cleanVars[k] = v;
      }
    }
  }

  // Defaults
  const defaults: RecipeDefaults = {};
  if (raw.defaults !== undefined) {
    if (!isPlainObject(raw.defaults)) {
      errors.push({ code: "ERR_SCHEMA", path: "defaults", message: '"defaults" must be an object.' });
    } else {
      const defCtx: ExpressionValidationContext = {
        availableSteps: new Map(),
        envAllowlist,
        declaredVars,
      };
      if (raw.defaults.left !== undefined) {
        defaults.left = checkTemplate(raw.defaults.left, "defaults.left", defCtx, errors);
      }
      if (raw.defaults.right !== undefined) {
        defaults.right = checkTemplate(raw.defaults.right, "defaults.right", defCtx, errors);
      }
      if (raw.defaults.base !== undefined) {
        defaults.base = checkTemplate(raw.defaults.base, "defaults.base", defCtx, errors);
      }
      if (raw.defaults.ignore !== undefined) {
        defaults.ignore = asStringArray(raw.defaults.ignore, "defaults.ignore", errors);
      }
      if (raw.defaults.exclude !== undefined) {
        defaults.exclude = asStringArray(raw.defaults.exclude, "defaults.exclude", errors);
      }
      if (raw.defaults.recursive !== undefined) {
        if (typeof raw.defaults.recursive !== "boolean") {
          errors.push({ code: "ERR_SCHEMA", path: "defaults.recursive", message: '"defaults.recursive" must be boolean.' });
        } else {
          defaults.recursive = raw.defaults.recursive;
        }
      }
      if (raw.defaults.allowOutsideRoot !== undefined) {
        if (typeof raw.defaults.allowOutsideRoot !== "boolean") {
          errors.push({
            code: "ERR_SCHEMA",
            path: "defaults.allowOutsideRoot",
            message: '"defaults.allowOutsideRoot" must be boolean.',
          });
        } else {
          defaults.allowOutsideRoot = raw.defaults.allowOutsideRoot;
        }
      }
      if (raw.defaults.rules !== undefined) {
        const rulesCheck = validateRulesObject(raw.defaults.rules);
        if (!rulesCheck.valid) {
          for (const msg of rulesCheck.errors) {
            errors.push({ code: "ERR_SCHEMA", path: "defaults.rules", message: msg });
          }
        } else {
          defaults.rules = raw.defaults.rules as Partial<ComparisonRules>;
        }
      }
    }
  }

  // Steps
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
    errors.push({
      code: "ERR_SCHEMA",
      path: "steps",
      message: 'Recipe "steps" must be a non-empty array.',
    });
    return {
      valid: false,
      errors,
      warnings,
      hasMutatingSteps: false,
      hasDestructiveSteps: false,
    };
  }

  if (raw.steps.length > MAX_RECIPE_STEPS) {
    errors.push({
      code: "ERR_BOUNDS",
      path: "steps",
      message: `Recipe exceeds maximum step count of ${MAX_RECIPE_STEPS} (got ${raw.steps.length}).`,
    });
  }

  const seenIds = new Set<string>();
  const availableSteps = new Map<string, string>();
  const stepResultsShape = new Map<string, RecipeAction>();
  const validatedSteps: RecipeStep[] = [];
  const recipeDryRun = Boolean(raw.dryRun);

  for (let i = 0; i < raw.steps.length; i++) {
    const stepPath = `steps[${i}]`;
    const item = raw.steps[i];
    if (!isPlainObject(item)) {
      errors.push({ code: "ERR_SCHEMA", path: stepPath, message: `${stepPath} must be an object.` });
      continue;
    }

    const stepId = typeof item.id === "string" ? item.id.trim() : "";
    if (!stepId || !SAFE_ID_RE.test(stepId)) {
      errors.push({
        code: "ERR_SCHEMA",
        path: `${stepPath}.id`,
        message: `${stepPath}.id must match ${SAFE_ID_RE.source}.`,
      });
    } else if (seenIds.has(stepId)) {
      errors.push({
        code: "ERR_DUPLICATE_ID",
        path: `${stepPath}.id`,
        stepId,
        message: `Duplicate step id "${stepId}". Step IDs must be unique.`,
      });
    } else {
      seenIds.add(stepId);
    }

    const actionRaw = item.action;
    if (typeof actionRaw !== "string") {
      errors.push({
        code: "ERR_SCHEMA",
        path: `${stepPath}.action`,
        stepId: stepId || undefined,
        message: `${stepPath}.action must be a string.`,
      });
      continue;
    }

    if (FORBIDDEN_CODE_ACTIONS.has(actionRaw.toLowerCase())) {
      errors.push({
        code: "ERR_SECURITY",
        path: `${stepPath}.action`,
        stepId: stepId || undefined,
        message: `Action "${actionRaw}" is forbidden: recipes cannot execute shell commands, scripts, or arbitrary code.`,
      });
      continue;
    }

    if (!VALID_RECIPE_ACTIONS.has(actionRaw as RecipeAction)) {
      errors.push({
        code: "ERR_UNKNOWN_ACTION",
        path: `${stepPath}.action`,
        stepId: stepId || undefined,
        message: `Unknown step action "${actionRaw}". Allowed: ${Array.from(VALID_RECIPE_ACTIONS).join(", ")}.`,
      });
      continue;
    }

    const action = actionRaw as RecipeAction;
    const exprCtx: ExpressionValidationContext = {
      availableSteps,
      envAllowlist,
      declaredVars,
    };

    if (item.when !== undefined) {
      if (typeof item.when !== "string" || !item.when.trim()) {
        errors.push({
          code: "ERR_SCHEMA",
          path: `${stepPath}.when`,
          stepId: stepId || undefined,
          message: `"${stepPath}.when" must be a non-empty expression string.`,
        });
      } else {
        try {
          const ast = parseExpression(item.when);
          validateExpressionAst(ast, exprCtx);
        } catch (err) {
          errors.push({
            code: err instanceof ExpressionError ? err.code : "ERR_EXPR_VALIDATION",
            path: `${stepPath}.when`,
            stepId: stepId || undefined,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    if (item.dryRun !== undefined && typeof item.dryRun !== "boolean") {
      errors.push({
        code: "ERR_SCHEMA",
        path: `${stepPath}.dryRun`,
        stepId: stepId || undefined,
        message: `"${stepPath}.dryRun" must be a boolean.`,
      });
    }
    if (item.continueOnError !== undefined && typeof item.continueOnError !== "boolean") {
      errors.push({
        code: "ERR_SCHEMA",
        path: `${stepPath}.continueOnError`,
        stepId: stepId || undefined,
        message: `"${stepPath}.continueOnError" must be a boolean.`,
      });
    }

    const checkFrom = (required: boolean, allowedSources: readonly RecipeAction[]) => {
      if (item.from === undefined) {
        if (required) {
          errors.push({
            code: "ERR_SCHEMA",
            path: `${stepPath}.from`,
            stepId: stepId || undefined,
            message: `Step "${stepId || i}" (${action}) requires "from" referencing an earlier step.`,
          });
        }
        return;
      }
      if (typeof item.from !== "string" || !item.from.trim()) {
        errors.push({
          code: "ERR_SCHEMA",
          path: `${stepPath}.from`,
          stepId: stepId || undefined,
          message: `"${stepPath}.from" must be a non-empty step id.`,
        });
        return;
      }
      const refId = item.from.trim();
      if (refId === stepId) {
        errors.push({
          code: "ERR_CYCLE",
          path: `${stepPath}.from`,
          stepId: stepId || undefined,
          message: `Step "${stepId}" cannot reference itself.`,
        });
        return;
      }
      const refAction = stepResultsShape.get(refId);
      if (!refAction) {
        errors.push({
          code: "ERR_BAD_REF",
          path: `${stepPath}.from`,
          stepId: stepId || undefined,
          message: `Step "${stepId || i}" references unknown or forward step "${refId}".`,
        });
        return;
      }
      if (!allowedSources.includes(refAction)) {
        errors.push({
          code: "ERR_BAD_REF",
          path: `${stepPath}.from`,
          stepId: stepId || undefined,
          message: `Step "${stepId || i}" (${action}) cannot consume output of "${refId}" (${refAction}).`,
        });
      }
    };

    const stepDryRun = recipeDryRun || Boolean(item.dryRun);

    switch (action) {
      case "compare": {
        const left = checkTemplate(item.left, `${stepPath}.left`, exprCtx, errors, stepId) ?? defaults.left;
        const right = checkTemplate(item.right, `${stepPath}.right`, exprCtx, errors, stepId) ?? defaults.right;
        const baseline = checkTemplate(item.baseline, `${stepPath}.baseline`, exprCtx, errors, stepId);
        if (!left) {
          errors.push({
            code: "ERR_SCHEMA",
            path: `${stepPath}.left`,
            stepId,
            message: `Compare step "${stepId || i}" requires "left" (or "defaults.left").`,
          });
        }
        if (!right && !baseline) {
          errors.push({
            code: "ERR_SCHEMA",
            path: `${stepPath}.right`,
            stepId,
            message: `Compare step "${stepId || i}" requires "right" (or "baseline" or "defaults.right").`,
          });
        }
        if (item.view !== undefined && !VALID_COMPARE_VIEW.has(item.view as RecipeCompareView)) {
          errors.push({
            code: "ERR_SCHEMA",
            path: `${stepPath}.view`,
            stepId,
            message: `Invalid compare view ${JSON.stringify(item.view)}.`,
          });
        }
        if (item.content !== undefined && !VALID_COMPARE_CONTENT.has(item.content as RecipeCompareContent)) {
          errors.push({
            code: "ERR_SCHEMA",
            path: `${stepPath}.content`,
            stepId,
            message: `Invalid compare content mode ${JSON.stringify(item.content)}.`,
          });
        }
        if (item.rules !== undefined) {
          const rulesCheck = validateRulesObject(item.rules);
          if (!rulesCheck.valid) {
            for (const msg of rulesCheck.errors) {
              errors.push({ code: "ERR_SCHEMA", path: `${stepPath}.rules`, stepId, message: msg });
            }
          }
        }
        if (item.filters !== undefined) {
          if (!isPlainObject(item.filters)) {
            errors.push({ code: "ERR_SCHEMA", path: `${stepPath}.filters`, stepId, message: '"filters" must be an object.' });
          } else {
            asStringArray(item.filters.include, `${stepPath}.filters.include`, errors, stepId);
            asStringArray(item.filters.exclude, `${stepPath}.filters.exclude`, errors, stepId);
          }
        }
        asStringArray(item.ignore, `${stepPath}.ignore`, errors, stepId);
        asStringArray(item.exclude, `${stepPath}.exclude`, errors, stepId);
        break;
      }

      case "filter": {
        checkFrom(true, ["compare", "filter"]);
        if (item.status !== undefined) {
          if (!Array.isArray(item.status)) {
            errors.push({ code: "ERR_SCHEMA", path: `${stepPath}.status`, stepId, message: '"status" must be an array.' });
          } else {
            for (let k = 0; k < item.status.length; k++) {
              const s = item.status[k];
              if (typeof s !== "string" || (!VALID_STATUS_GROUPS.has(s) && !VALID_ENTRY_STATUSES.has(s))) {
                errors.push({
                  code: "ERR_SCHEMA",
                  path: `${stepPath}.status[${k}]`,
                  stepId,
                  message: `Invalid filter status ${JSON.stringify(s)}.`,
                });
              }
            }
          }
        }
        asStringArray(item.include, `${stepPath}.include`, errors, stepId);
        asStringArray(item.exclude, `${stepPath}.exclude`, errors, stepId);
        asStringArray(item.extensions, `${stepPath}.extensions`, errors, stepId);
        if (item.minSize !== undefined) {
          const parsed = parseSizeWithUnit(item.minSize as string | number);
          if (parsed === null || parsed < 0) {
            errors.push({ code: "ERR_SCHEMA", path: `${stepPath}.minSize`, stepId, message: `Invalid minSize ${JSON.stringify(item.minSize)}.` });
          }
        }
        if (item.maxSize !== undefined) {
          const parsed = parseSizeWithUnit(item.maxSize as string | number);
          if (parsed === null || parsed < 0) {
            errors.push({ code: "ERR_SCHEMA", path: `${stepPath}.maxSize`, stepId, message: `Invalid maxSize ${JSON.stringify(item.maxSize)}.` });
          }
        }
        if (item.newerThanDays !== undefined && (typeof item.newerThanDays !== "number" || !Number.isFinite(item.newerThanDays) || item.newerThanDays <= 0)) {
          errors.push({ code: "ERR_SCHEMA", path: `${stepPath}.newerThanDays`, stepId, message: '"newerThanDays" must be a positive number.' });
        }
        if (item.expression !== undefined) {
          if (typeof item.expression !== "string" || !item.expression.trim()) {
            errors.push({ code: "ERR_SCHEMA", path: `${stepPath}.expression`, stepId, message: '"expression" must be a non-empty string.' });
          } else {
            const parsed = parseFilterExpressionText(item.expression);
            if ("error" in parsed) {
              errors.push({ code: "ERR_EXPR_VALIDATION", path: `${stepPath}.expression`, stepId, message: parsed.error });
            }
          }
        }
        if (item.preset !== undefined) {
          if (typeof item.preset !== "string" || !VALID_PRESET_IDS.has(item.preset)) {
            errors.push({
              code: "ERR_SCHEMA",
              path: `${stepPath}.preset`,
              stepId,
              message: `Unknown filter preset ${JSON.stringify(item.preset)}.`,
            });
          }
        }
        break;
      }

      case "copy":
      case "move": {
        checkFrom(false, ["compare", "filter"]);
        const hasFrom = typeof item.from === "string";
        const paths = asStringArray(item.paths, `${stepPath}.paths`, errors, stepId);
        if (!hasFrom && (!paths || paths.length === 0)) {
          errors.push({
            code: "ERR_SCHEMA",
            path: stepPath,
            stepId,
            message: `${action} step "${stepId || i}" requires "from" or non-empty "paths".`,
          });
        }
        if (item.direction !== undefined && item.direction !== "left-to-right" && item.direction !== "right-to-left") {
          errors.push({
            code: "ERR_SCHEMA",
            path: `${stepPath}.direction`,
            stepId,
            message: `Invalid direction ${JSON.stringify(item.direction)}. Expected "left-to-right" or "right-to-left".`,
          });
        }
        const to = checkTemplate(item.to, `${stepPath}.to`, exprCtx, errors, stepId);
        if (!item.direction && !to) {
          errors.push({
            code: "ERR_SCHEMA",
            path: `${stepPath}.direction`,
            stepId,
            message: `${action} step "${stepId || i}" requires an explicit "direction" or "to".`,
          });
        }
        if (item.left !== undefined) checkTemplate(item.left, `${stepPath}.left`, exprCtx, errors, stepId);
        if (item.right !== undefined) checkTemplate(item.right, `${stepPath}.right`, exprCtx, errors, stepId);
        if (item.overwrite !== undefined && !VALID_OVERWRITE.has(item.overwrite as OverwritePolicy)) {
          errors.push({
            code: "ERR_SCHEMA",
            path: `${stepPath}.overwrite`,
            stepId,
            message: `Invalid overwrite policy ${JSON.stringify(item.overwrite)}.`,
          });
        }
        const overwrite = (item.overwrite as OverwritePolicy | undefined) ?? "ask";
        const canOverwrite = overwrite === "replace" || overwrite === "if-newer" || overwrite === "if-different";
        if (!stepDryRun) {
          if (action === "move" && !item.confirmMove && !item.confirm) {
            errors.push({
              code: "ERR_CONFIRMATION_REQUIRED",
              path: `${stepPath}.confirmMove`,
              stepId,
              message: `Destructive "move" step "${stepId || i}" requires "confirmMove: true" (or "confirm: true") in recipe unless dryRun is true.`,
            });
          }
          if (action === "copy" && canOverwrite && !item.confirmOverwrite && !item.confirm) {
            errors.push({
              code: "ERR_CONFIRMATION_REQUIRED",
              path: `${stepPath}.confirmOverwrite`,
              stepId,
              message: `Destructive "copy" step "${stepId || i}" with overwrite="${overwrite}" requires "confirmOverwrite: true" (or "confirm: true") in recipe unless dryRun is true.`,
            });
          }
        }
        break;
      }

      case "delete": {
        checkFrom(false, ["compare", "filter"]);
        const hasFrom = typeof item.from === "string";
        const paths = asStringArray(item.paths, `${stepPath}.paths`, errors, stepId);
        if (!hasFrom && (!paths || paths.length === 0)) {
          errors.push({
            code: "ERR_SCHEMA",
            path: stepPath,
            stepId,
            message: `Delete step "${stepId || i}" requires "from" or non-empty "paths".`,
          });
        }
        if (item.side !== "left" && item.side !== "right") {
          errors.push({
            code: "ERR_SCHEMA",
            path: `${stepPath}.side`,
            stepId,
            message: `Delete step "${stepId || i}" requires "side": "left" | "right".`,
          });
        }
        if (item.left !== undefined) checkTemplate(item.left, `${stepPath}.left`, exprCtx, errors, stepId);
        if (item.right !== undefined) checkTemplate(item.right, `${stepPath}.right`, exprCtx, errors, stepId);
        if (item.toTrash !== undefined && typeof item.toTrash !== "boolean") {
          errors.push({ code: "ERR_SCHEMA", path: `${stepPath}.toTrash`, stepId, message: '"toTrash" must be a boolean.' });
        }
        const toTrash = item.toTrash !== false;
        if (!stepDryRun) {
          if (!item.confirmDelete && !item.confirm) {
            errors.push({
              code: "ERR_CONFIRMATION_REQUIRED",
              path: `${stepPath}.confirmDelete`,
              stepId,
              message: `Destructive "delete" step "${stepId || i}" requires "confirmDelete: true" in recipe unless dryRun is true.`,
            });
          }
          if (!toTrash && !item.confirmPermanent) {
            errors.push({
              code: "ERR_CONFIRMATION_REQUIRED",
              path: `${stepPath}.confirmPermanent`,
              stepId,
              message: `Permanent delete step "${stepId || i}" (toTrash: false) requires "confirmPermanent: true" in recipe.`,
            });
          }
        }
        break;
      }

      case "sync": {
        checkFrom(false, ["compare", "filter"]);
        if (!VALID_SYNC_PRESETS.has(item.preset as RecipeSyncPreset)) {
          errors.push({
            code: "ERR_SCHEMA",
            path: `${stepPath}.preset`,
            stepId,
            message: `Sync step "${stepId || i}" requires valid "preset" (${Array.from(VALID_SYNC_PRESETS).join(", ")}).`,
          });
        }
        const left = checkTemplate(item.left, `${stepPath}.left`, exprCtx, errors, stepId) ?? defaults.left;
        const right = checkTemplate(item.right, `${stepPath}.right`, exprCtx, errors, stepId) ?? defaults.right;
        if (!item.from && (!left || !right)) {
          errors.push({
            code: "ERR_SCHEMA",
            path: stepPath,
            stepId,
            message: `Sync step "${stepId || i}" requires "left" and "right" (or "defaults" / "from").`,
          });
        }
        if (item.execute !== undefined && typeof item.execute !== "boolean") {
          errors.push({ code: "ERR_SCHEMA", path: `${stepPath}.execute`, stepId, message: '"execute" must be a boolean.' });
        }
        const execute = Boolean(item.execute);
        if (execute && !stepDryRun) {
          if (!item.confirmSync && !item.confirm) {
            errors.push({
              code: "ERR_CONFIRMATION_REQUIRED",
              path: `${stepPath}.confirmSync`,
              stepId,
              message: `Executing "sync" step "${stepId || i}" requires "confirmSync: true" in recipe (or omit execute to plan-only).`,
            });
          }
          const isMirror = item.preset === "mirror-left" || item.preset === "mirror-right";
          if (isMirror && item.deleteToTrash === false && !item.confirmPermanent) {
            errors.push({
              code: "ERR_CONFIRMATION_REQUIRED",
              path: `${stepPath}.confirmPermanent`,
              stepId,
              message: `Mirror sync with "deleteToTrash: false" requires "confirmPermanent: true" in recipe.`,
            });
          }
        }
        if (item.overrides !== undefined && !isPlainObject(item.overrides)) {
          errors.push({ code: "ERR_SCHEMA", path: `${stepPath}.overrides`, stepId, message: '"overrides" must be a plain object.' });
        }
        break;
      }

      case "merge": {
        const left = checkTemplate(item.left, `${stepPath}.left`, exprCtx, errors, stepId) ?? defaults.left;
        const base = checkTemplate(item.base, `${stepPath}.base`, exprCtx, errors, stepId) ?? defaults.base;
        const right = checkTemplate(item.right, `${stepPath}.right`, exprCtx, errors, stepId) ?? defaults.right;
        if (!left || !base || !right) {
          errors.push({
            code: "ERR_SCHEMA",
            path: stepPath,
            stepId,
            message: `Merge step "${stepId || i}" requires "left", "base", and "right".`,
          });
        }
        const output = checkTemplate(item.output, `${stepPath}.output`, exprCtx, errors, stepId);
        if (!output && !stepDryRun) {
          errors.push({
            code: "ERR_SCHEMA",
            path: `${stepPath}.output`,
            stepId,
            message: `Merge step "${stepId || i}" requires "output" unless dryRun is true.`,
          });
        }
        if (item.favor !== undefined && item.favor !== "left" && item.favor !== "right") {
          errors.push({ code: "ERR_SCHEMA", path: `${stepPath}.favor`, stepId, message: '"favor" must be "left" or "right".' });
        }
        if (item.conflicts !== undefined && item.conflicts !== "fail" && item.conflicts !== "markers" && item.conflicts !== "skip") {
          errors.push({ code: "ERR_SCHEMA", path: `${stepPath}.conflicts`, stepId, message: '"conflicts" must be fail|markers|skip.' });
        }
        break;
      }

      case "snapshot": {
        if (item.operation !== "create" && item.operation !== "verify") {
          errors.push({
            code: "ERR_SCHEMA",
            path: `${stepPath}.operation`,
            stepId,
            message: `Snapshot step "${stepId || i}" requires "operation": "create" | "verify".`,
          });
        }
        const root = checkTemplate(item.root, `${stepPath}.root`, exprCtx, errors, stepId) ?? defaults.left;
        if (!root) {
          errors.push({
            code: "ERR_SCHEMA",
            path: `${stepPath}.root`,
            stepId,
            message: `Snapshot step "${stepId || i}" requires "root" (or "defaults.left").`,
          });
        }
        if (item.operation === "create") {
          const out = checkTemplate(item.output, `${stepPath}.output`, exprCtx, errors, stepId);
          if (!out) {
            errors.push({
              code: "ERR_SCHEMA",
              path: `${stepPath}.output`,
              stepId,
              message: `Snapshot create step "${stepId || i}" requires "output".`,
            });
          }
        } else if (item.operation === "verify") {
          const snap = checkTemplate(item.snapshot, `${stepPath}.snapshot`, exprCtx, errors, stepId);
          if (!snap) {
            errors.push({
              code: "ERR_SCHEMA",
              path: `${stepPath}.snapshot`,
              stepId,
              message: `Snapshot verify step "${stepId || i}" requires "snapshot".`,
            });
          }
        }
        break;
      }

      case "patch": {
        checkTemplate(item.patchFile, `${stepPath}.patchFile`, exprCtx, errors, stepId);
        if (!item.patchFile) {
          errors.push({
            code: "ERR_SCHEMA",
            path: `${stepPath}.patchFile`,
            stepId,
            message: `Patch step "${stepId || i}" requires "patchFile".`,
          });
        }
        const root = checkTemplate(item.root, `${stepPath}.root`, exprCtx, errors, stepId) ?? defaults.left;
        if (!root) {
          errors.push({
            code: "ERR_SCHEMA",
            path: `${stepPath}.root`,
            stepId,
            message: `Patch step "${stepId || i}" requires "root" (or "defaults.left").`,
          });
        }
        if (item.strip !== undefined && (!Number.isInteger(item.strip) || (item.strip as number) < 0)) {
          errors.push({ code: "ERR_SCHEMA", path: `${stepPath}.strip`, stepId, message: '"strip" must be a non-negative integer.' });
        }
        if (item.offset !== undefined && (!Number.isInteger(item.offset) || (item.offset as number) < 0)) {
          errors.push({ code: "ERR_SCHEMA", path: `${stepPath}.offset`, stepId, message: '"offset" must be a non-negative integer.' });
        }
        if (!stepDryRun && !item.confirmPatch && !item.confirm) {
          errors.push({
            code: "ERR_CONFIRMATION_REQUIRED",
            path: `${stepPath}.confirmPatch`,
            stepId,
            message: `Destructive "patch" step "${stepId || i}" requires "confirmPatch: true" (or "confirm: true") unless dryRun is true.`,
          });
        }
        break;
      }

      case "report": {
        checkFrom(false, ["compare", "filter"]);
        const left = item.left !== undefined ? checkTemplate(item.left, `${stepPath}.left`, exprCtx, errors, stepId) : defaults.left;
        const right = item.right !== undefined ? checkTemplate(item.right, `${stepPath}.right`, exprCtx, errors, stepId) : defaults.right;
        if (!item.from && (!left || !right)) {
          errors.push({
            code: "ERR_SCHEMA",
            path: stepPath,
            stepId,
            message: `Report step "${stepId || i}" requires "from" or both "left" and "right".`,
          });
        }
        if (item.format !== undefined && !VALID_REPORT_FORMAT.has(item.format as RecipeReportFormat)) {
          errors.push({
            code: "ERR_SCHEMA",
            path: `${stepPath}.format`,
            stepId,
            message: `Invalid report format ${JSON.stringify(item.format)}. Expected html|md|txt|csv|json.`,
          });
        }
        if (item.include !== undefined && item.include !== "all" && item.include !== "differences") {
          errors.push({ code: "ERR_SCHEMA", path: `${stepPath}.include`, stepId, message: '"include" must be "all" or "differences".' });
        }
        if (item.context !== undefined && (!Number.isInteger(item.context) || (item.context as number) < 0)) {
          errors.push({ code: "ERR_SCHEMA", path: `${stepPath}.context`, stepId, message: '"context" must be a non-negative integer.' });
        }
        if (item.output !== undefined) {
          checkTemplate(item.output, `${stepPath}.output`, exprCtx, errors, stepId);
        }
        break;
      }
    }

    if (stepId) {
      availableSteps.set(stepId, action);
      stepResultsShape.set(stepId, action);
    }
    validatedSteps.push({ ...(item as Record<string, unknown>), id: stepId || `step_${i}`, action } as RecipeStep);
  }

  const allowOutsideRoot = Boolean(raw.allowOutsideRoot ?? defaults.allowOutsideRoot);
  if (allowOutsideRoot) {
    warnings.push("Recipe enables allowOutsideRoot=true; relative '..' path escapes outside recipe directory are permitted.");
  }

  const hasMutatingSteps = validatedSteps.some((s) => isStepMutating(s, recipeDryRun));
  const hasDestructiveSteps = validatedSteps.some((s) => isStepDestructive(s, recipeDryRun));

  if (errors.length > 0) {
    return {
      valid: false,
      errors,
      warnings,
      hasMutatingSteps,
      hasDestructiveSteps,
    };
  }

  const recipe: Recipe = {
    version: RECIPE_SCHEMA_VERSION,
    name: (raw.name as string).trim(),
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    ...(Object.keys(defaults).length > 0 ? { defaults } : {}),
    ...(Object.keys(cleanVars).length > 0 ? { vars: cleanVars } : {}),
    ...(envAllowlist.size > 0 ? { envAllowlist: Array.from(envAllowlist) } : {}),
    ...(allowOutsideRoot ? { allowOutsideRoot: true } : {}),
    onError: onErrorRaw as RecipeOnError,
    ...(raw.dryRun !== undefined ? { dryRun: Boolean(raw.dryRun) } : {}),
    ...(raw.failOn !== undefined ? { failOn: raw.failOn as RecipeFailOn } : {}),
    steps: validatedSteps,
  };

  return {
    valid: true,
    recipe,
    errors: [],
    warnings,
    hasMutatingSteps,
    hasDestructiveSteps,
  };
}

export function parseAndValidateRecipe(
  rawText: string,
  opts?: { format?: "json" | "yaml" | "auto"; filePath?: string }
): RecipeValidationResult {
  const parsed = parseRecipeText(rawText, opts);
  if (!parsed.ok) {
    return {
      valid: false,
      errors: [parsed.error],
      warnings: [],
      hasMutatingSteps: false,
      hasDestructiveSteps: false,
    };
  }
  return validateRecipe(parsed.data);
}
