/**
 * Pure, worker-safe folder display filter, custom expression, metadata filter,
 * preset, and suppressed-item evaluation engine (issue #21).
 *
 * Guarantees:
 * - Pure functions over `FolderEntry` trees; zero filesystem, DOM, React, or Zustand access.
 * - Never mutates source `FolderEntry` nodes or `children` arrays.
 * - Custom expressions are parsed and structurally validated; never uses `eval` or `Function`.
 * - Regex filters are length-capped and statically checked for catastrophic backtracking,
 *   with cooperative `deadlineMs` / `checkCancelled` support for worker timeout isolation.
 * - Single-pass bottom-up evaluation stays well under 100 ms for 100k entries.
 */
import type { EntryStatus, FolderDisplayFilter, FolderEntry } from "@/types";
import { isPotentiallyBacktrackingRegex } from "@/lib/search/compile";
import { extractExtension } from "./columns";
import {
  compileNameFilter,
  createDefaultNameFilter,
  evaluateCompiledNameFilter,
  isNameFilterActive,
  sanitizeNameFilter,
  type CompiledNameFilter,
  type NameFilter,
} from "./nameFilter";

export const MAX_EXPRESSION_DEPTH = 10;
export const MAX_EXPRESSION_NODES = 100;
export const MAX_FILTER_REGEX_LENGTH = 256;
export const FILTER_BUDGET_MS = 2_000;
export const LARGE_FILTER_TREE_THRESHOLD = 10_000;

export type StatusGroup =
  | "equal"
  | "different"
  | "left-only"
  | "right-only"
  | "left-newer"
  | "right-newer"
  | "error"
  | "unknown"
  | "link";

export const ALL_STATUS_GROUPS: readonly StatusGroup[] = [
  "equal",
  "different",
  "left-newer",
  "right-newer",
  "left-only",
  "right-only",
  "error",
  "unknown",
  "link",
];

export const STATUS_GROUP_LABELS: Readonly<Record<StatusGroup, string>> = {
  equal: "Equal",
  different: "Different",
  "left-newer": "Left newer",
  "right-newer": "Right newer",
  "left-only": "Left only",
  "right-only": "Right only",
  error: "Errors",
  unknown: "Unknown",
  link: "Links",
};

export function entryStatusToGroup(status: EntryStatus): StatusGroup {
  switch (status) {
    case "equal":
    case "folder_equal":
      return "equal";
    case "different":
    case "folder_different":
      return "different";
    case "left_only":
    case "folder_left_only":
      return "left-only";
    case "right_only":
    case "folder_right_only":
      return "right-only";
    case "left_newer":
      return "left-newer";
    case "right_newer":
      return "right-newer";
    case "error":
    case "folder_error":
      return "error";
    case "link":
    case "folder_link":
      return "link";
    default:
      return "unknown";
  }
}

export type FilterExpressionField =
  | "name"
  | "path"
  | "ext"
  | "size"
  | "mtime"
  | "status"
  | "mode"
  | "crc32";

export type FilterExpressionOp =
  | "eq"
  | "neq"
  | "contains"
  | "matches"
  | "gt"
  | "gte"
  | "lt"
  | "lte";

export interface FilterExpression {
  all?: FilterExpression[];
  any?: FilterExpression[];
  not?: FilterExpression;
  field?: FilterExpressionField;
  op?: FilterExpressionOp;
  value?: string | number;
}

export interface DateRangeFilter {
  mode: "none" | "absolute" | "relative";
  /** Epoch ms (inclusive) for absolute mode. */
  fromMs?: number | null;
  toMs?: number | null;
  /** Relative window in days (e.g. 7 = "last 7 days"). */
  relativeDays?: number | null;
}

export interface SizeRangeFilter {
  minBytes?: number | null;
  maxBytes?: number | null;
}

export interface AttributeFilter {
  readOnly?: boolean | null;
  hidden?: boolean | null;
  system?: boolean | null;
  archive?: boolean | null;
}

export interface OtherFilters {
  dateRange?: DateRangeFilter;
  sizeRange?: SizeRangeFilter;
  /** File extensions without leading dot (case-insensitive, e.g. ["ts", "tsx"]). */
  extensions?: string[];
  attributes?: AttributeFilter;
  ownerUid?: number | null;
  groupGid?: number | null;
}

export interface DisplayFilterContext {
  selectedPaths?: ReadonlySet<string>;
  excludedPaths?: ReadonlySet<string>;
  compiledExpression?: CompiledExpression | null;
}

export interface DisplayFilter {
  id: string;
  label: string;
  /** Whether a row matches. Folders are evaluated after children. */
  match(entry: FolderEntry, ctx?: DisplayFilterContext): boolean;
  /** Keep ancestor folders so matches remain visible in the tree. */
  keepAncestors: boolean;
  builtin: boolean;
}

export interface FilterState {
  activeId: string;
  /** Additional status groups toggled ON on top of the active filter. */
  includeGroups: StatusGroup[];
  /** Status groups toggled OFF on top of the active filter. */
  excludeGroups: StatusGroup[];
  showSuppressed: boolean;
  showEmptyFolders: boolean;
  showIgnored: boolean;
  /** Optional quick text search query (Mod+F focuses, Esc clears). */
  quickQuery?: string;
  /** Structured custom expression (evaluated when `activeId === "custom"` or non-null). */
  customExpression?: FilterExpression | null;
  /** Raw text representation of custom expression for UI editing. */
  customExpressionText?: string;
  /** Structured file/folder glob masks. */
  nameFilter?: NameFilter;
  /** Metadata filters (date, size, extensions, attributes, owner/group). */
  otherFilters?: OtherFilters;
  /** Active preset ID and display name (never applied silently). */
  activePresetId?: string | null;
  activePresetName?: string | null;
}

export interface FilterPreset {
  id: string;
  name: string;
  description?: string;
  builtin?: boolean;
  filterState: Partial<FilterState>;
}

export function createDefaultFilterState(): FilterState {
  return {
    activeId: "all",
    includeGroups: [],
    excludeGroups: [],
    showSuppressed: false,
    showEmptyFolders: true,
    showIgnored: true,
    quickQuery: "",
    customExpression: null,
    customExpressionText: "",
    nameFilter: createDefaultNameFilter(),
    otherFilters: {},
    activePresetId: null,
    activePresetName: null,
  };
}

export const DEFAULT_FILTER_STATE: FilterState = Object.freeze(createDefaultFilterState());

export function fromLegacyDisplayFilter(legacy: FolderDisplayFilter): string {
  switch (legacy) {
    case "diffs":
      return "differences";
    case "left":
      return "left-only";
    case "right":
      return "right-only";
    default:
      return "all";
  }
}

export function toLegacyDisplayFilter(activeId: string): FolderDisplayFilter {
  switch (activeId) {
    case "differences":
    case "differences-no-orphans":
      return "diffs";
    case "left-only":
      return "left";
    case "right-only":
      return "right";
    default:
      return "all";
  }
}

function isSymlinkEntry(entry: FolderEntry): boolean {
  return (
    entry.status === "link" ||
    entry.status === "folder_link" ||
    entry.left?.kind === "symlink" ||
    entry.right?.kind === "symlink"
  );
}

/**
 * Built-in display filters (issue #21 §1).
 * For directories, `match(entry)` evaluates direct match; the tree evaluator evaluates
 * children first and retains ancestors when `keepAncestors` is true.
 */
export const BUILTIN_DISPLAY_FILTERS: readonly DisplayFilter[] = [
  {
    id: "all",
    label: "All",
    match: () => true,
    keepAncestors: true,
    builtin: true,
  },
  {
    id: "differences",
    label: "Differences",
    match: (e) => {
      if (e.is_directory) {
        return (
          e.status === "folder_left_only" ||
          e.status === "folder_right_only" ||
          e.status === "folder_error"
        );
      }
      return e.status !== "equal";
    },
    keepAncestors: true,
    builtin: true,
  },
  {
    id: "differences-no-orphans",
    label: "Differences (no orphans)",
    match: (e) => {
      if (e.is_directory) return e.status === "folder_error";
      return (
        e.status !== "equal" &&
        e.status !== "left_only" &&
        e.status !== "right_only"
      );
    },
    keepAncestors: true,
    builtin: true,
  },
  {
    id: "same",
    label: "Same",
    match: (e) => (e.is_directory ? false : e.status === "equal"),
    keepAncestors: true,
    builtin: true,
  },
  {
    id: "orphans",
    label: "Orphans",
    match: (e) =>
      e.status === "left_only" ||
      e.status === "right_only" ||
      e.status === "folder_left_only" ||
      e.status === "folder_right_only",
    keepAncestors: true,
    builtin: true,
  },
  {
    id: "left-only",
    label: "Left only",
    match: (e) => e.status === "left_only" || e.status === "folder_left_only",
    keepAncestors: true,
    builtin: true,
  },
  {
    id: "right-only",
    label: "Right only",
    match: (e) => e.status === "right_only" || e.status === "folder_right_only",
    keepAncestors: true,
    builtin: true,
  },
  {
    id: "newer",
    label: "Newer",
    match: (e) => !e.is_directory && (e.status === "left_newer" || e.status === "right_newer"),
    keepAncestors: true,
    builtin: true,
  },
  {
    id: "left-newer",
    label: "Left newer",
    match: (e) => !e.is_directory && e.status === "left_newer",
    keepAncestors: true,
    builtin: true,
  },
  {
    id: "right-newer",
    label: "Right newer",
    match: (e) => !e.is_directory && e.status === "right_newer",
    keepAncestors: true,
    builtin: true,
  },
  {
    id: "errors",
    label: "Errors & unknown",
    match: (e) =>
      e.status === "error" || e.status === "unknown" || e.status === "folder_error",
    keepAncestors: true,
    builtin: true,
  },
  {
    id: "links",
    label: "Links",
    match: (e) => isSymlinkEntry(e),
    keepAncestors: true,
    builtin: true,
  },
  {
    id: "ignored",
    label: "Ignored",
    match: (e, ctx) =>
      Boolean(e.is_ignored) || Boolean(ctx?.excludedPaths?.has(e.relative_path)),
    keepAncestors: true,
    builtin: true,
  },
  {
    id: "selected",
    label: "Selected",
    match: (e, ctx) => Boolean(ctx?.selectedPaths?.has(e.relative_path)),
    keepAncestors: true,
    builtin: true,
  },
  {
    id: "custom",
    label: "Custom expression",
    match: (e, ctx) => {
      if (!ctx?.compiledExpression) return true;
      if (e.is_directory) return false;
      return ctx.compiledExpression.eval(e);
    },
    keepAncestors: true,
    builtin: true,
  },
];

export const BUILTIN_DISPLAY_FILTER_MAP: Readonly<Record<string, DisplayFilter>> =
  Object.fromEntries(BUILTIN_DISPLAY_FILTERS.map((f) => [f.id, f]));

export function getDisplayFilter(id: string): DisplayFilter {
  return BUILTIN_DISPLAY_FILTER_MAP[id] ?? BUILTIN_DISPLAY_FILTER_MAP.all;
}

export const BUILTIN_FILTER_PRESETS: readonly FilterPreset[] = [
  {
    id: "preset:diffs-only",
    name: "Differences (no build artifacts)",
    description: "Show differences while excluding node_modules, dist, build, and .git.",
    builtin: true,
    filterState: {
      activeId: "differences",
      showEmptyFolders: false,
      nameFilter: {
        includeFiles: [],
        excludeFiles: ["*.map", "*.log"],
        includeFolders: [],
        excludeFolders: ["node_modules/", "dist/", "build/", ".git/"],
        relative: true,
        caseSensitive: false,
        excludeWins: true,
      },
    },
  },
  {
    id: "preset:source-code",
    name: "Source code only",
    description: "TypeScript, JavaScript, Python, Go, Rust, CSS, HTML, and JSON files.",
    builtin: true,
    filterState: {
      activeId: "all",
      showEmptyFolders: false,
      nameFilter: {
        includeFiles: ["*.ts", "*.tsx", "*.js", "*.jsx", "*.py", "*.go", "*.rs", "*.css", "*.html", "*.json"],
        excludeFiles: ["*.d.ts", "*.min.js"],
        includeFolders: [],
        excludeFolders: ["node_modules/", "dist/", "build/"],
        relative: true,
        caseSensitive: false,
        excludeWins: true,
      },
    },
  },
  {
    id: "preset:recent-7d",
    name: "Modified last 7 days",
    description: "Files modified within the last 7 days.",
    builtin: true,
    filterState: {
      activeId: "all",
      showEmptyFolders: false,
      otherFilters: {
        dateRange: { mode: "relative", relativeDays: 7 },
      },
    },
  },
  {
    id: "preset:large-files",
    name: "Large files (> 1 MB)",
    description: "Files larger than 1 MiB on either side.",
    builtin: true,
    filterState: {
      activeId: "all",
      showEmptyFolders: false,
      otherFilters: {
        sizeRange: { minBytes: 1024 * 1024, maxBytes: null },
      },
    },
  },
];

// ---------------------------------------------------------------------------
// Size parsing helpers (supports B, KB, MB, GB, KiB, MiB, GiB)
// ---------------------------------------------------------------------------

const SIZE_UNIT_MULTIPLIERS: Record<string, number> = {
  b: 1,
  kb: 1024,
  kib: 1024,
  k: 1024,
  mb: 1024 * 1024,
  mib: 1024 * 1024,
  m: 1024 * 1024,
  gb: 1024 * 1024 * 1024,
  gib: 1024 * 1024 * 1024,
  g: 1024 * 1024 * 1024,
};

/** Parse a human size string (e.g. `"10 KB"`, `"2.5MB"`, `"1024"`) into integer bytes, or `null` if invalid. */
export function parseSizeWithUnit(raw: string | number): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : null;
  }
  const s = raw.trim();
  if (!s) return null;
  const m = /^(\d+(?:\.\d+)?)\s*([a-zA-Z]{0,3})$/.exec(s);
  if (!m) return null;
  const num = Number.parseFloat(m[1]);
  if (!Number.isFinite(num) || num < 0) return null;
  const unit = m[2].toLowerCase();
  if (!unit) return Math.floor(num);
  const mult = SIZE_UNIT_MULTIPLIERS[unit];
  if (!mult) return null;
  return Math.floor(num * mult);
}

// ---------------------------------------------------------------------------
// Custom FilterExpression validation, compilation, and safe text DSL parser
// ---------------------------------------------------------------------------

const VALID_FIELDS = new Set<FilterExpressionField>([
  "name",
  "path",
  "ext",
  "size",
  "mtime",
  "status",
  "mode",
  "crc32",
]);

const VALID_OPS = new Set<FilterExpressionOp>([
  "eq",
  "neq",
  "contains",
  "matches",
  "gt",
  "gte",
  "lt",
  "lte",
]);

const NUMERIC_FIELDS = new Set<FilterExpressionField>(["size", "mtime", "mode", "crc32"]);

export interface ExpressionValidationResult {
  valid: boolean;
  errors: string[];
  hasRegex: boolean;
  potentiallyBacktracking: boolean;
  nodeCount: number;
  maxDepth: number;
}

export interface CompiledExpression {
  eval(entry: FolderEntry): boolean;
  hasRegex: boolean;
  potentiallyBacktracking: boolean;
}

/**
 * Additional static guard against excessive quantifier repetition or backreferences
 * on top of `isPotentiallyBacktrackingRegex` from `@/lib/search/compile`.
 */
export function isUnsafeFilterRegex(pattern: string): { unsafe: boolean; reason?: string } {
  if (pattern.length > MAX_FILTER_REGEX_LENGTH) {
    return {
      unsafe: true,
      reason: `Regex exceeds maximum length of ${MAX_FILTER_REGEX_LENGTH} characters.`,
    };
  }
  // Backreferences like \1 can cause exponential backtracking
  if (/\\[1-9]/.test(pattern)) {
    return { unsafe: true, reason: "Backreferences (\\1..\\9) are not allowed in filter regexes." };
  }
  // Excessive bounded repetition e.g. {1000}
  const repMatch = /\{(\d+)(?:,(\d*))?\}/.exec(pattern);
  if (repMatch) {
    const lo = Number.parseInt(repMatch[1], 10);
    const hi = repMatch[2] ? Number.parseInt(repMatch[2], 10) : lo;
    if (lo > 100 || hi > 100) {
      return { unsafe: true, reason: "Regex repetition count exceeds safe limit of 100." };
    }
  }
  return { unsafe: false };
}

/** Validate a `FilterExpression` AST strictly without evaluating code. */
export function validateFilterExpression(expr: unknown): ExpressionValidationResult {
  const errors: string[] = [];
  let nodeCount = 0;
  let maxDepth = 0;
  let hasRegex = false;
  let potentiallyBacktracking = false;

  const visit = (node: unknown, depth: number, path: string): void => {
    if (depth > maxDepth) maxDepth = depth;
    if (depth > MAX_EXPRESSION_DEPTH) {
      errors.push(`${path}: nesting exceeds maximum depth of ${MAX_EXPRESSION_DEPTH}.`);
      return;
    }
    nodeCount++;
    if (nodeCount > MAX_EXPRESSION_NODES) {
      errors.push(`Expression exceeds maximum of ${MAX_EXPRESSION_NODES} nodes.`);
      return;
    }
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      errors.push(`${path}: expected an expression object.`);
      return;
    }

    const e = node as FilterExpression;
    const hasAll = e.all !== undefined;
    const hasAny = e.any !== undefined;
    const hasNot = e.not !== undefined;
    const hasLeaf = e.field !== undefined || e.op !== undefined || e.value !== undefined;

    if (!hasAll && !hasAny && !hasNot && !hasLeaf) {
      errors.push(`${path}: empty expression node.`);
      return;
    }

    if (hasAll) {
      if (!Array.isArray(e.all) || e.all.length === 0) {
        errors.push(`${path}.all: must be a non-empty array.`);
      } else {
        e.all.forEach((child, i) => visit(child, depth + 1, `${path}.all[${i}]`));
      }
    }
    if (hasAny) {
      if (!Array.isArray(e.any) || e.any.length === 0) {
        errors.push(`${path}.any: must be a non-empty array.`);
      } else {
        e.any.forEach((child, i) => visit(child, depth + 1, `${path}.any[${i}]`));
      }
    }
    if (hasNot) {
      visit(e.not, depth + 1, `${path}.not`);
    }

    if (hasLeaf) {
      if (!e.field || !VALID_FIELDS.has(e.field)) {
        errors.push(`${path}.field: unsupported field "${String(e.field)}".`);
      }
      if (!e.op || !VALID_OPS.has(e.op)) {
        errors.push(`${path}.op: unsupported operator "${String(e.op)}".`);
      }
      if (e.value === undefined || (typeof e.value !== "string" && typeof e.value !== "number")) {
        errors.push(`${path}.value: expected string or number.`);
      } else if (typeof e.value === "number" && !Number.isFinite(e.value)) {
        errors.push(`${path}.value: number must be finite.`);
      }

      if (e.op === "matches") {
        hasRegex = true;
        const pat = String(e.value ?? "");
        const safety = isUnsafeFilterRegex(pat);
        if (safety.unsafe) {
          errors.push(`${path}.value: ${safety.reason}`);
        } else {
          if (isPotentiallyBacktrackingRegex(pat)) {
            potentiallyBacktracking = true;
          }
          try {
            new RegExp(pat, "iu");
          } catch (err) {
            errors.push(`${path}.value: invalid regex (${err instanceof Error ? err.message : String(err)}).`);
          }
        }
      }

      if (
        e.field &&
        NUMERIC_FIELDS.has(e.field) &&
        (e.op === "gt" || e.op === "gte" || e.op === "lt" || e.op === "lte")
      ) {
        const parsed =
          e.field === "size"
            ? parseSizeWithUnit(e.value as string | number)
            : typeof e.value === "number"
              ? e.value
              : Number(e.value);
        if (parsed === null || !Number.isFinite(parsed)) {
          errors.push(`${path}.value: numeric comparison on "${e.field}" requires a valid number.`);
        }
      }
    }
  };

  visit(expr, 1, "expr");
  return {
    valid: errors.length === 0,
    errors,
    hasRegex,
    potentiallyBacktracking,
    nodeCount,
    maxDepth,
  };
}

function getFieldValue(entry: FolderEntry, field: FilterExpressionField): string | number | null {
  switch (field) {
    case "name":
      return entry.name;
    case "path":
      return entry.relative_path;
    case "ext":
      return extractExtension(entry.name, entry.is_directory) ?? "";
    case "size": {
      const ls = entry.left?.size ?? entry.left_size;
      const rs = entry.right?.size ?? entry.right_size;
      if (ls !== null && ls !== undefined && rs !== null && rs !== undefined) {
        return Math.max(ls, rs);
      }
      return ls ?? rs ?? null;
    }
    case "mtime": {
      const lm = entry.left?.mtimeMs ?? entry.left_modified;
      const rm = entry.right?.mtimeMs ?? entry.right_modified;
      if (lm !== null && lm !== undefined && rm !== null && rm !== undefined) {
        return Math.max(lm, rm);
      }
      return lm ?? rm ?? null;
    }
    case "status":
      return entry.status;
    case "mode": {
      const lm = entry.left?.mode;
      const rm = entry.right?.mode;
      const m = lm ?? rm;
      return m !== undefined ? m & 0o7777 : null;
    }
    case "crc32": {
      const lc = entry.left?.crc32;
      const rc = entry.right?.crc32;
      return lc ?? rc ?? null;
    }
  }
}

export function compileFilterExpression(
  expr: FilterExpression
): { compiled: CompiledExpression } | { error: string } {
  const validation = validateFilterExpression(expr);
  if (!validation.valid) {
    return { error: validation.errors[0] };
  }

  const build = (node: FilterExpression): ((entry: FolderEntry) => boolean) => {
    const fns: Array<(entry: FolderEntry) => boolean> = [];

    if (node.all && node.all.length > 0) {
      const subs = node.all.map(build);
      fns.push((entry) => subs.every((fn) => fn(entry)));
    }
    if (node.any && node.any.length > 0) {
      const subs = node.any.map(build);
      fns.push((entry) => subs.some((fn) => fn(entry)));
    }
    if (node.not) {
      const sub = build(node.not);
      fns.push((entry) => !sub(entry));
    }

    if (node.field && node.op && node.value !== undefined) {
      const field = node.field;
      const op = node.op;
      const rawVal = node.value;

      if (op === "matches") {
        const re = new RegExp(String(rawVal), "iu");
        fns.push((entry) => {
          const v = getFieldValue(entry, field);
          return v !== null && re.test(String(v));
        });
      } else if (op === "contains") {
        const needle = String(rawVal).toLowerCase();
        fns.push((entry) => {
          const v = getFieldValue(entry, field);
          return v !== null && String(v).toLowerCase().includes(needle);
        });
      } else if (op === "gt" || op === "gte" || op === "lt" || op === "lte") {
        const target =
          field === "size"
            ? (parseSizeWithUnit(rawVal) ?? Number(rawVal))
            : Number(rawVal);
        fns.push((entry) => {
          const v = getFieldValue(entry, field);
          if (typeof v !== "number") return false;
          if (op === "gt") return v > target;
          if (op === "gte") return v >= target;
          if (op === "lt") return v < target;
          return v <= target;
        });
      } else {
        // eq / neq
        const isNumField = NUMERIC_FIELDS.has(field);
        const numTarget =
          isNumField
            ? field === "size"
              ? parseSizeWithUnit(rawVal)
              : field === "crc32" && typeof rawVal === "string" && /^[0-9a-f]{1,8}$/i.test(rawVal.trim())
                ? Number.parseInt(rawVal.trim(), 16)
                : Number(rawVal)
            : null;
        const strTarget = String(rawVal).toLowerCase();
        const negate = op === "neq";

        fns.push((entry) => {
          const v = getFieldValue(entry, field);
          let eq: boolean;
          if (v === null) {
            eq = false;
          } else if (isNumField && typeof v === "number" && numTarget !== null && Number.isFinite(numTarget)) {
            eq = v === numTarget;
          } else {
            // Also match hyphenated status group names (e.g. `status == "left-only"` matches `left_only`)
            const normV = String(v).toLowerCase();
            eq =
              normV === strTarget ||
              (field === "status" && normV.replace(/_/g, "-") === strTarget);
          }
          return negate ? !eq : eq;
        });
      }
    }

    if (fns.length === 1) return fns[0];
    return (entry) => fns.every((fn) => fn(entry));
  };

  return {
    compiled: {
      eval: build(expr),
      hasRegex: validation.hasRegex,
      potentiallyBacktracking: validation.potentiallyBacktracking,
    },
  };
}

// Safe recursive-descent parser for human-readable custom filter expressions AND JSON ASTs.
// Grammar:
//   expr := orExpr
//   orExpr := andExpr ( ("OR" | "||") andExpr )*
//   andExpr := notExpr ( ("AND" | "&&") notExpr )*
//   notExpr := ("NOT" | "!") notExpr | primary
//   primary := "(" expr ")" | field op value
//   op := "==" | "=" | "!=" | "contains" | "~" | "matches" | ">=" | ">" | "<=" | "<"

interface DslToken {
  kind: "ident" | "string" | "number" | "op" | "lparen" | "rparen";
  value: string;
  pos: number;
}

function tokenizeExpressionDsl(input: string): { tokens: DslToken[] } | { error: string } {
  const tokens: DslToken[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen", value: "(", pos: i++ });
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen", value: ")", pos: i++ });
      continue;
    }
    const two = input.slice(i, i + 2);
    if (
      two === "==" ||
      two === "!=" ||
      two === ">=" ||
      two === "<=" ||
      two === "&&" ||
      two === "||" ||
      two === "=~"
    ) {
      tokens.push({ kind: "op", value: two, pos: i });
      i += 2;
      continue;
    }
    if (ch === "=" || ch === ">" || ch === "<" || ch === "!" || ch === "~") {
      tokens.push({ kind: "op", value: ch, pos: i++ });
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i++;
      let out = "";
      let closed = false;
      while (i < input.length) {
        if (input[i] === "\\" && i + 1 < input.length) {
          out += input[i + 1];
          i += 2;
          continue;
        }
        if (input[i] === quote) {
          i++;
          closed = true;
          break;
        }
        out += input[i++];
      }
      if (!closed) {
        return { error: `Unterminated string literal at position ${start}.` };
      }
      tokens.push({ kind: "string", value: out, pos: start });
      continue;
    }
    // Identifier, bare word, or number/size literal (e.g. `10KB`, `ts`, `left_only`)
    const start = i;
    while (i < input.length && !/[\s()=!<>&|~'"]/.test(input[i])) {
      i++;
    }
    const raw = input.slice(start, i);
    if (/^\d+(?:\.\d+)?$/.test(raw)) {
      tokens.push({ kind: "number", value: raw, pos: start });
    } else {
      tokens.push({ kind: "ident", value: raw, pos: start });
    }
  }
  return { tokens };
}

function mapDslOp(raw: string): FilterExpressionOp | null {
  switch (raw.toLowerCase()) {
    case "==":
    case "=":
    case "eq":
      return "eq";
    case "!=":
    case "neq":
      return "neq";
    case "contains":
      return "contains";
    case "matches":
    case "=~":
    case "~":
      return "matches";
    case ">":
    case "gt":
      return "gt";
    case ">=":
    case "gte":
      return "gte";
    case "<":
    case "lt":
      return "lt";
    case "<=":
    case "lte":
      return "lte";
    default:
      return null;
  }
}

/**
 * Parse a custom filter expression from either JSON (`{"field":"ext","op":"eq","value":"ts"}`)
 * or human-readable DSL (`ext == "ts" AND size > 10KB`). Never calls `eval`.
 */
export function parseFilterExpressionText(
  text: string
): { expression: FilterExpression } | { error: string } {
  const trimmed = text.trim();
  if (!trimmed) {
    return { error: "Expression cannot be empty." };
  }
  if (trimmed.length > 4_000) {
    return { error: "Expression exceeds maximum length of 4,000 characters." };
  }

  // Support JSON AST input directly
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const val = validateFilterExpression(parsed);
      if (!val.valid) return { error: val.errors[0] };
      return { expression: parsed as FilterExpression };
    } catch (err) {
      return { error: `Invalid JSON expression: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  const lexed = tokenizeExpressionDsl(trimmed);
  if ("error" in lexed) return lexed;
  const { tokens } = lexed;
  if (tokens.length === 0) return { error: "Expression cannot be empty." };

  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  const parseOr = (depth: number): FilterExpression => {
    if (depth > MAX_EXPRESSION_DEPTH) {
      throw new Error(`Expression nesting exceeds maximum depth of ${MAX_EXPRESSION_DEPTH}.`);
    }
    const items: FilterExpression[] = [parseAnd(depth)];
    while (peek() && (peek().value === "||" || peek().value.toUpperCase() === "OR")) {
      consume();
      items.push(parseAnd(depth));
    }
    return items.length === 1 ? items[0] : { any: items };
  };

  const parseAnd = (depth: number): FilterExpression => {
    const items: FilterExpression[] = [parseNot(depth)];
    while (peek() && (peek().value === "&&" || peek().value.toUpperCase() === "AND")) {
      consume();
      items.push(parseNot(depth));
    }
    return items.length === 1 ? items[0] : { all: items };
  };

  const parseNot = (depth: number): FilterExpression => {
    if (peek() && (peek().value === "!" || peek().value.toUpperCase() === "NOT")) {
      consume();
      return { not: parseNot(depth + 1) };
    }
    return parsePrimary(depth);
  };

  const parsePrimary = (depth: number): FilterExpression => {
    const tok = peek();
    if (!tok) throw new Error("Unexpected end of expression.");
    if (tok.kind === "lparen") {
      consume();
      const inner = parseOr(depth + 1);
      if (!peek() || peek().kind !== "rparen") {
        throw new Error(`Missing closing ')' for '(' at position ${tok.pos}.`);
      }
      consume();
      return inner;
    }
    if (tok.kind !== "ident") {
      throw new Error(`Expected field name at position ${tok.pos}, got "${tok.value}".`);
    }
    const fieldTok = consume();
    const field = fieldTok.value.toLowerCase() as FilterExpressionField;
    if (!VALID_FIELDS.has(field)) {
      throw new Error(
        `Unknown field "${fieldTok.value}". Allowed: ${Array.from(VALID_FIELDS).join(", ")}.`
      );
    }

    const opTok = consume();
    if (!opTok) throw new Error(`Expected operator after field "${field}".`);
    const op = mapDslOp(opTok.value);
    if (!op) {
      throw new Error(
        `Unsupported operator "${opTok.value}" at position ${opTok.pos}. Use ==, !=, contains, matches, >, >=, <, <=.`
      );
    }

    const valTok = consume();
    if (!valTok || valTok.kind === "lparen" || valTok.kind === "rparen") {
      throw new Error(`Expected value after "${field} ${opTok.value}".`);
    }

    let value: string | number = valTok.value;
    if (valTok.kind === "number") {
      value = Number(valTok.value);
    } else if (field === "size" && valTok.kind === "ident") {
      const bytes = parseSizeWithUnit(valTok.value);
      if (bytes !== null) value = bytes;
    }

    return { field, op, value };
  };

  try {
    const expr = parseOr(1);
    if (pos < tokens.length) {
      return { error: `Unexpected token "${tokens[pos].value}" at position ${tokens[pos].pos}.` };
    }
    const val = validateFilterExpression(expr);
    if (!val.valid) return { error: val.errors[0] };
    return { expression: expr };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// OtherFilters evaluation
// ---------------------------------------------------------------------------

export function isOtherFiltersActive(other?: OtherFilters | null): boolean {
  if (!other) return false;
  if (other.dateRange && other.dateRange.mode !== "none") {
    if (other.dateRange.mode === "relative" && (other.dateRange.relativeDays ?? 0) > 0) return true;
    if (
      other.dateRange.mode === "absolute" &&
      (other.dateRange.fromMs != null || other.dateRange.toMs != null)
    ) {
      return true;
    }
  }
  if (other.sizeRange && (other.sizeRange.minBytes != null || other.sizeRange.maxBytes != null)) {
    return true;
  }
  if (other.extensions && other.extensions.length > 0) return true;
  if (
    other.attributes &&
    (other.attributes.readOnly != null ||
      other.attributes.hidden != null ||
      other.attributes.system != null ||
      other.attributes.archive != null)
  ) {
    return true;
  }
  if (other.ownerUid != null || other.groupGid != null) return true;
  return false;
}

interface CompiledOtherFilters {
  active: boolean;
  eval(entry: FolderEntry): { passed: boolean; reason?: string };
}

function compileOtherFilters(other: OtherFilters | undefined, nowMs: number): CompiledOtherFilters {
  if (!isOtherFiltersActive(other) || !other) {
    return { active: false, eval: () => ({ passed: true }) };
  }

  let dateFrom: number | null = null;
  let dateTo: number | null = null;
  if (other.dateRange?.mode === "relative" && (other.dateRange.relativeDays ?? 0) > 0) {
    dateFrom = nowMs - (other.dateRange.relativeDays! * 24 * 60 * 60 * 1000);
  } else if (other.dateRange?.mode === "absolute") {
    dateFrom = other.dateRange.fromMs ?? null;
    dateTo = other.dateRange.toMs ?? null;
  }

  const minBytes = other.sizeRange?.minBytes ?? null;
  const maxBytes = other.sizeRange?.maxBytes ?? null;
  const extSet =
    other.extensions && other.extensions.length > 0
      ? new Set(other.extensions.map((e) => e.trim().replace(/^\./, "").toLowerCase()).filter(Boolean))
      : null;
  const attrs = other.attributes;
  const ownerUid = other.ownerUid ?? null;
  const groupGid = other.groupGid ?? null;

  return {
    active: true,
    eval(entry: FolderEntry) {
      if (entry.is_directory) return { passed: true };

      if (extSet && extSet.size > 0) {
        const ext = (extractExtension(entry.name, false) ?? "").toLowerCase();
        if (!extSet.has(ext)) {
          return { passed: false, reason: "filtered by: extension" };
        }
      }

      if (minBytes !== null || maxBytes !== null) {
        const ls = entry.left?.size ?? entry.left_size;
        const rs = entry.right?.size ?? entry.right_size;
        const candidates = [ls, rs].filter((v): v is number => typeof v === "number");
        if (candidates.length === 0) {
          return { passed: false, reason: "filtered by: size range" };
        }
        const ok = candidates.some(
          (sz) => (minBytes === null || sz >= minBytes) && (maxBytes === null || sz <= maxBytes)
        );
        if (!ok) {
          return { passed: false, reason: "filtered by: size range" };
        }
      }

      if (dateFrom !== null || dateTo !== null) {
        const lm = entry.left?.mtimeMs ?? entry.left_modified;
        const rm = entry.right?.mtimeMs ?? entry.right_modified;
        const candidates = [lm, rm].filter((v): v is number => typeof v === "number" && v > 0);
        if (candidates.length === 0) {
          return { passed: false, reason: "filtered by: modified date" };
        }
        const ok = candidates.some(
          (ms) => (dateFrom === null || ms >= dateFrom) && (dateTo === null || ms <= dateTo)
        );
        if (!ok) {
          return { passed: false, reason: "filtered by: modified date" };
        }
      }

      if (attrs) {
        const sides = [entry.left, entry.right].filter(Boolean);
        if (attrs.hidden != null) {
          const isHidden =
            entry.name.startsWith(".") ||
            sides.some((s) => s?.attrs !== undefined && (s.attrs & 0x02) !== 0);
          if (isHidden !== attrs.hidden) {
            return { passed: false, reason: "filtered by: hidden attribute" };
          }
        }
        if (attrs.readOnly != null) {
          const hasAttrData = sides.some((s) => s?.attrs !== undefined || s?.mode !== undefined);
          if (hasAttrData) {
            const isRo = sides.some(
              (s) =>
                (s?.attrs !== undefined && (s.attrs & 0x01) !== 0) ||
                (s?.mode !== undefined && (s.mode & 0o222) === 0)
            );
            if (isRo !== attrs.readOnly) {
              return { passed: false, reason: "filtered by: read-only attribute" };
            }
          } else if (attrs.readOnly) {
            return { passed: false, reason: "filtered by: read-only attribute" };
          }
        }
        if (attrs.system != null) {
          const isSys = sides.some((s) => s?.attrs !== undefined && (s.attrs & 0x04) !== 0);
          if (isSys !== attrs.system) {
            return { passed: false, reason: "filtered by: system attribute" };
          }
        }
        if (attrs.archive != null) {
          const isArch = sides.some((s) => s?.attrs !== undefined && (s.attrs & 0x20) !== 0);
          if (isArch !== attrs.archive) {
            return { passed: false, reason: "filtered by: archive attribute" };
          }
        }
      }

      if (ownerUid !== null) {
        const ok = entry.left?.uid === ownerUid || entry.right?.uid === ownerUid;
        if (!ok) return { passed: false, reason: `filtered by: owner (${ownerUid})` };
      }
      if (groupGid !== null) {
        const ok = entry.left?.gid === groupGid || entry.right?.gid === groupGid;
        if (!ok) return { passed: false, reason: `filtered by: group (${groupGid})` };
      }

      return { passed: true };
    },
  };
}

// ---------------------------------------------------------------------------
// Full tree filter evaluation (non-mutating, single-pass bottom-up, worker-safe)
// ---------------------------------------------------------------------------

export interface FilterEvaluationContext {
  selectedPaths?: ReadonlySet<string>;
  excludedPaths?: ReadonlySet<string>;
  /** Exact status filter clicked from Status Legend (optional overlay). */
  statusFilter?: EntryStatus | null;
  /** Reference epoch ms for relative date filters (defaults to Date.now()). */
  nowMs?: number;
  /** Populate `suppressedReasons` map even when `state.showSuppressed` is false. */
  collectSuppressedReasons?: boolean;
  checkCancelled?: () => void;
  /** Optional cooperative deadline (epoch ms) for worker/timeout safety. */
  deadlineMs?: number;
}

export interface FilterEvaluationResult {
  /** Entries that directly pass all active filter predicates. */
  matchedPaths: Set<string>;
  /** Directories kept visible because they contain a matching descendant. */
  ancestorPaths: Set<string>;
  /** Reason each non-visible entry was suppressed (keyed by `relative_path`). */
  suppressedReasons: Map<string, string>;
  /** Per-builtin-filter match counts computed from the current result. */
  filterCounts: Record<string, number>;
  /** Per-status-group leaf file counts. */
  groupCounts: Record<StatusGroup, number>;
  /** Total leaf files (plus hidden empty folders) suppressed by active filters. */
  hiddenCount: number;
  /** Error entries hidden by the active filter (surfaced as "N errors hidden" badge). */
  hiddenErrorCount: number;
  /** Visible matching file count. */
  visibleFileCount: number;
  /** Total leaf files in the result. */
  totalFileCount: number;
  /** Validation error if custom expression is invalid. */
  expressionError?: string;
}

/** Check whether the active filter state contains a regex prone to backtracking. */
export function hasPotentiallyBacktrackingFilter(state: FilterState): boolean {
  if (!state.customExpression) return false;
  const val = validateFilterExpression(state.customExpression);
  return val.potentiallyBacktracking;
}

/** Check whether any non-default filter is active. */
export function isFilterStateActive(
  state: FilterState,
  extra?: { statusFilter?: EntryStatus | null; excludedPaths?: ReadonlySet<string> }
): boolean {
  if (state.activeId !== "all") return true;
  if (state.includeGroups.length > 0 || state.excludeGroups.length > 0) return true;
  if (!state.showEmptyFolders || !state.showIgnored) return true;
  if (state.quickQuery && state.quickQuery.trim().length > 0) return true;
  if (isNameFilterActive(state.nameFilter)) return true;
  if (isOtherFiltersActive(state.otherFilters)) return true;
  if (state.customExpression) return true;
  if (extra?.statusFilter) return true;
  if (extra?.excludedPaths && extra.excludedPaths.size > 0) return true;
  return false;
}

function isExcludedByManualSet(relPath: string, excluded?: ReadonlySet<string>): boolean {
  if (!excluded || excluded.size === 0) return false;
  if (excluded.has(relPath)) return true;
  for (const ex of excluded) {
    if (relPath.startsWith(`${ex}/`)) return true;
  }
  return false;
}

/**
 * Evaluate `FilterState` across a `FolderEntry` tree without mutating any entry.
 * Computes exact match sets, ancestor retention, suppression reasons, filter counts,
 * and hidden error count in a single O(N) pass.
 */
export function evaluateFolderFilters(
  entries: readonly FolderEntry[],
  state: FilterState,
  ctx: FilterEvaluationContext = {}
): FilterEvaluationResult {
  const matchedPaths = new Set<string>();
  const ancestorPaths = new Set<string>();
  const suppressedReasons = new Map<string, string>();
  const filterCounts: Record<string, number> = Object.fromEntries(
    BUILTIN_DISPLAY_FILTERS.map((f) => [f.id, 0])
  );
  const groupCounts: Record<StatusGroup, number> = {
    equal: 0,
    different: 0,
    "left-newer": 0,
    "right-newer": 0,
    "left-only": 0,
    "right-only": 0,
    error: 0,
    unknown: 0,
    link: 0,
  };

  let expressionError: string | undefined;
  let compiledExpr: CompiledExpression | null = null;
  if (state.customExpression) {
    const compiled = compileFilterExpression(state.customExpression);
    if ("error" in compiled) {
      expressionError = compiled.error;
    } else {
      compiledExpr = compiled.compiled;
    }
  } else if (state.activeId === "custom" && state.customExpressionText?.trim()) {
    const parsed = parseFilterExpressionText(state.customExpressionText);
    if ("error" in parsed) {
      expressionError = parsed.error;
    } else {
      const compiled = compileFilterExpression(parsed.expression);
      if ("error" in compiled) expressionError = compiled.error;
      else compiledExpr = compiled.compiled;
    }
  }

  const activeFilter = getDisplayFilter(state.activeId);
  const includeSet = state.includeGroups.length > 0 ? new Set(state.includeGroups) : null;
  const excludeSet = state.excludeGroups.length > 0 ? new Set(state.excludeGroups) : null;
  const compiledName: CompiledNameFilter | null = isNameFilterActive(state.nameFilter)
    ? compileNameFilter(state.nameFilter!)
    : null;
  const compiledOther = compileOtherFilters(state.otherFilters, ctx.nowMs ?? Date.now());
  const quickLower = state.quickQuery?.trim().toLowerCase() ?? "";
  const statusFilter = ctx.statusFilter ?? null;
  const filterCtx: DisplayFilterContext = {
    selectedPaths: ctx.selectedPaths,
    excludedPaths: ctx.excludedPaths,
    compiledExpression: compiledExpr,
  };

  let hiddenCount = 0;
  let hiddenErrorCount = 0;
  let visibleFileCount = 0;
  let totalFileCount = 0;
  let visitedCount = 0;

  const checkBudget = () => {
    visitedCount++;
    if ((visitedCount & 1023) === 0) {
      ctx.checkCancelled?.();
      if (ctx.deadlineMs !== undefined && Date.now() > ctx.deadlineMs) {
        const err = new Error(
          `Filter exceeded the ${(FILTER_BUDGET_MS / 1000).toFixed(1)}s time budget and was stopped. Simplify the regex or expression.`
        );
        err.name = "JobTimeoutError";
        throw err;
      }
    }
  };

  const defaultSuppressReason = `filtered by: ${activeFilter.id}`;
  const quickSuppressReason = quickLower ? `filtered by: "${state.quickQuery?.trim()}"` : "";
  const statusSuppressReason = statusFilter !== null ? `filtered by: ${statusFilter}` : "";
  const hasManualExcludes = Boolean(ctx.excludedPaths && ctx.excludedPaths.size > 0);
  const hasSelected = Boolean(ctx.selectedPaths && ctx.selectedPaths.size > 0);
  const recordSuppressed = state.showSuppressed || Boolean(ctx.collectSuppressedReasons);

  /** Returns `null` when the leaf file matches, or the suppression reason string when excluded. */
  const evalLeafReason = (entry: FolderEntry): string | null => {
    totalFileCount++;
    const st = entry.status;
    const group = entryStatusToGroup(st);
    groupCounts[group]++;

    // Compute per-filter dropdown counts on leaf files
    filterCounts.all++;
    if (st !== "equal") {
      filterCounts.differences++;
      if (st !== "left_only" && st !== "right_only") {
        filterCounts["differences-no-orphans"]++;
      }
    } else {
      filterCounts.same++;
    }
    if (st === "left_only") {
      filterCounts.orphans++;
      filterCounts["left-only"]++;
    } else if (st === "right_only") {
      filterCounts.orphans++;
      filterCounts["right-only"]++;
    } else if (st === "left_newer") {
      filterCounts.newer++;
      filterCounts["left-newer"]++;
    } else if (st === "right_newer") {
      filterCounts.newer++;
      filterCounts["right-newer"]++;
    } else if (st === "error" || st === "unknown") {
      filterCounts.errors++;
    }
    if (isSymlinkEntry(entry)) {
      filterCounts.links++;
    }
    if (entry.is_ignored || (hasManualExcludes && isExcludedByManualSet(entry.relative_path, ctx.excludedPaths))) {
      filterCounts.ignored++;
    }
    if (hasSelected && ctx.selectedPaths!.has(entry.relative_path)) {
      filterCounts.selected++;
    }
    if (compiledExpr && compiledExpr.eval(entry)) {
      filterCounts.custom++;
    }

    // 1. Manual path exclusions (unless viewing `ignored`)
    if (
      hasManualExcludes &&
      state.activeId !== "ignored" &&
      isExcludedByManualSet(entry.relative_path, ctx.excludedPaths)
    ) {
      return "excluded manually";
    }

    // 2. Ignored toggle
    if (!state.showIgnored && state.activeId !== "ignored" && entry.is_ignored) {
      return "ignored (.gitignore)";
    }

    // 3. Legend exact status filter overlay
    if (statusFilter !== null && st !== statusFilter) {
      return statusSuppressReason;
    }

    // 4. Display filter + includeGroups / excludeGroups composition
    let statusMatched = activeFilter.match(entry, filterCtx);
    if (!statusMatched && includeSet && includeSet.has(group)) {
      statusMatched = true;
    }
    if (statusMatched && excludeSet && excludeSet.has(group)) {
      return `excluded group: ${STATUS_GROUP_LABELS[group]}`;
    }
    if (!statusMatched) {
      return defaultSuppressReason;
    }

    // 5. Custom expression when active alongside non-custom display filter
    if (state.activeId !== "custom" && compiledExpr && !compiledExpr.eval(entry)) {
      return "filtered by: custom expression";
    }

    // 6. Quick search query (matches name, relative_path, left_path, right_path)
    if (quickLower) {
      const hay =
        entry.left_path || entry.right_path
          ? `${entry.relative_path}\0${entry.left_path ?? ""}\0${entry.right_path ?? ""}`.toLowerCase()
          : entry.relative_path.toLowerCase();
      if (!hay.includes(quickLower)) {
        return quickSuppressReason;
      }
    }

    // 7. Structured NameFilter
    if (compiledName) {
      const nr = evaluateCompiledNameFilter(compiledName, entry.relative_path, false, entry.name);
      if (!nr.passed) {
        return nr.reason ?? "filtered by: name mask";
      }
    }

    // 8. OtherFilters (date, size, extension, attributes, owner/group)
    if (compiledOther.active) {
      const or = compiledOther.eval(entry);
      if (!or.passed) {
        return or.reason ?? "filtered by: metadata";
      }
    }

    return null;
  };

  /**
   * Bottom-up evaluation: returns `{ hasVisibleDescendant, hasAnyFile }`.
   */
  const walk = (nodes: readonly FolderEntry[]): { hasVisibleDescendant: boolean; hasAnyFile: boolean } => {
    let anyVisible = false;
    let anyFile = false;

    for (let i = 0; i < nodes.length; i++) {
      checkBudget();
      const entry = nodes[i];

      if (!entry.is_directory) {
        anyFile = true;
        const reason = evalLeafReason(entry);
        if (reason === null) {
          matchedPaths.add(entry.relative_path);
          visibleFileCount++;
          anyVisible = true;
        } else {
          if (recordSuppressed) suppressedReasons.set(entry.relative_path, reason);
          hiddenCount++;
          if (entry.status === "error") {
            hiddenErrorCount++;
          }
        }
        continue;
      }

      // Directory: evaluate children FIRST so we know whether it has matching descendants or files.
      const childSummary = walk(entry.children);
      const isEmptyDir = !childSummary.hasAnyFile;
      if (childSummary.hasAnyFile) anyFile = true;

      // Check manual exclusion on directory
      if (
        state.activeId !== "ignored" &&
        isExcludedByManualSet(entry.relative_path, ctx.excludedPaths)
      ) {
        suppressedReasons.set(entry.relative_path, "excluded manually");
        continue;
      }

      // Check folder name mask exclusion
      if (compiledName) {
        const nr = evaluateCompiledNameFilter(compiledName, entry.relative_path, true, entry.name);
        if (!nr.passed && !childSummary.hasVisibleDescendant) {
          suppressedReasons.set(entry.relative_path, nr.reason ?? "excluded by folder mask");
          continue;
        }
      }

      // Check ignored toggle
      if (!state.showIgnored && state.activeId !== "ignored" && entry.is_ignored) {
        suppressedReasons.set(entry.relative_path, "ignored (.gitignore)");
        continue;
      }

      // Keep ancestor directories when any descendant matched (and keepAncestors is true)
      if (childSummary.hasVisibleDescendant && activeFilter.keepAncestors) {
        ancestorPaths.add(entry.relative_path);
        anyVisible = true;
        continue;
      }

      // Empty folder handling
      if (isEmptyDir) {
        if (!state.showEmptyFolders) {
          suppressedReasons.set(entry.relative_path, "empty folder");
          hiddenCount++;
          continue;
        }
        // Empty folder is visible only if it passes quick query, legend status, name filter, and display filter
        if (quickLower && !entry.relative_path.toLowerCase().includes(quickLower)) {
          suppressedReasons.set(entry.relative_path, `filtered by: "${state.quickQuery?.trim()}"`);
          hiddenCount++;
          continue;
        }
        if (statusFilter !== null && entry.status !== statusFilter) {
          suppressedReasons.set(entry.relative_path, `filtered by: ${statusFilter}`);
          hiddenCount++;
          continue;
        }
        const group = entryStatusToGroup(entry.status);
        let dirMatched = activeFilter.match(entry, filterCtx);
        if (!dirMatched && includeSet && includeSet.has(group)) dirMatched = true;
        if (dirMatched && excludeSet && excludeSet.has(group)) dirMatched = false;

        if (dirMatched) {
          matchedPaths.add(entry.relative_path);
          anyVisible = true;
        } else {
          suppressedReasons.set(entry.relative_path, `filtered by: ${activeFilter.id}`);
          hiddenCount++;
          if (entry.status === "folder_error") hiddenErrorCount++;
        }
        continue;
      }

      // Non-empty folder with zero visible descendants -> suppressed!
      suppressedReasons.set(entry.relative_path, `filtered by: ${activeFilter.id}`);
      if (entry.status === "folder_error") hiddenErrorCount++;
    }

    return { hasVisibleDescendant: anyVisible, hasAnyFile: anyFile };
  };

  walk(entries);

  return {
    matchedPaths,
    ancestorPaths,
    suppressedReasons,
    filterCounts,
    groupCounts,
    hiddenCount,
    hiddenErrorCount,
    visibleFileCount,
    totalFileCount,
    ...(expressionError ? { expressionError } : {}),
  };
}

// ---------------------------------------------------------------------------
// Persistence sanitization
// ---------------------------------------------------------------------------

const VALID_GROUP_SET = new Set<string>(ALL_STATUS_GROUPS);

export function sanitizeOtherFilters(raw: unknown): OtherFilters {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const r = raw as Record<string, unknown>;
  const out: OtherFilters = {};

  if (r.dateRange && typeof r.dateRange === "object" && !Array.isArray(r.dateRange)) {
    const dr = r.dateRange as Record<string, unknown>;
    const mode =
      dr.mode === "absolute" || dr.mode === "relative" ? dr.mode : "none";
    out.dateRange = {
      mode,
      ...(typeof dr.fromMs === "number" && Number.isFinite(dr.fromMs) ? { fromMs: dr.fromMs } : {}),
      ...(typeof dr.toMs === "number" && Number.isFinite(dr.toMs) ? { toMs: dr.toMs } : {}),
      ...(typeof dr.relativeDays === "number" && Number.isFinite(dr.relativeDays) && dr.relativeDays > 0
        ? { relativeDays: Math.min(36500, Math.round(dr.relativeDays)) }
        : {}),
    };
  }

  if (r.sizeRange && typeof r.sizeRange === "object" && !Array.isArray(r.sizeRange)) {
    const sr = r.sizeRange as Record<string, unknown>;
    const minBytes =
      typeof sr.minBytes === "number" && Number.isFinite(sr.minBytes) && sr.minBytes >= 0
        ? Math.floor(sr.minBytes)
        : null;
    const maxBytes =
      typeof sr.maxBytes === "number" && Number.isFinite(sr.maxBytes) && sr.maxBytes >= 0
        ? Math.floor(sr.maxBytes)
        : null;
    if (minBytes !== null || maxBytes !== null) {
      out.sizeRange = { minBytes, maxBytes };
    }
  }

  if (Array.isArray(r.extensions)) {
    const exts = r.extensions
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .map((x) => x.trim().replace(/^\./, "").toLowerCase())
      .slice(0, 100);
    if (exts.length > 0) out.extensions = Array.from(new Set(exts));
  }

  if (r.attributes && typeof r.attributes === "object" && !Array.isArray(r.attributes)) {
    const a = r.attributes as Record<string, unknown>;
    const attrs: AttributeFilter = {};
    if (typeof a.readOnly === "boolean") attrs.readOnly = a.readOnly;
    if (typeof a.hidden === "boolean") attrs.hidden = a.hidden;
    if (typeof a.system === "boolean") attrs.system = a.system;
    if (typeof a.archive === "boolean") attrs.archive = a.archive;
    if (Object.keys(attrs).length > 0) out.attributes = attrs;
  }

  if (typeof r.ownerUid === "number" && Number.isFinite(r.ownerUid) && r.ownerUid >= 0) {
    out.ownerUid = Math.floor(r.ownerUid);
  }
  if (typeof r.groupGid === "number" && Number.isFinite(r.groupGid) && r.groupGid >= 0) {
    out.groupGid = Math.floor(r.groupGid);
  }

  return out;
}

export function sanitizeFilterState(raw: unknown): FilterState {
  const def = createDefaultFilterState();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return def;
  const r = raw as Record<string, unknown>;

  const activeId =
    typeof r.activeId === "string" && r.activeId in BUILTIN_DISPLAY_FILTER_MAP
      ? r.activeId
      : "all";

  const cleanGroups = (v: unknown): StatusGroup[] =>
    Array.isArray(v)
      ? Array.from(
          new Set(v.filter((g): g is StatusGroup => typeof g === "string" && VALID_GROUP_SET.has(g)))
        )
      : [];

  let customExpression: FilterExpression | null = null;
  if (r.customExpression && typeof r.customExpression === "object") {
    const val = validateFilterExpression(r.customExpression);
    if (val.valid) customExpression = r.customExpression as FilterExpression;
  }

  return {
    activeId,
    includeGroups: cleanGroups(r.includeGroups),
    excludeGroups: cleanGroups(r.excludeGroups),
    showSuppressed: typeof r.showSuppressed === "boolean" ? r.showSuppressed : false,
    showEmptyFolders: typeof r.showEmptyFolders === "boolean" ? r.showEmptyFolders : true,
    showIgnored: typeof r.showIgnored === "boolean" ? r.showIgnored : true,
    quickQuery: typeof r.quickQuery === "string" ? r.quickQuery.slice(0, 500) : "",
    customExpression,
    customExpressionText:
      typeof r.customExpressionText === "string" ? r.customExpressionText.slice(0, 4_000) : "",
    nameFilter: sanitizeNameFilter(r.nameFilter),
    otherFilters: sanitizeOtherFilters(r.otherFilters),
    activePresetId: typeof r.activePresetId === "string" ? r.activePresetId : null,
    activePresetName: typeof r.activePresetName === "string" ? r.activePresetName : null,
  };
}

export function sanitizeFilterPresets(raw: unknown): FilterPreset[] {
  if (!Array.isArray(raw)) return [];
  const out: FilterPreset[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id.trim()) continue;
    if (typeof rec.name !== "string" || !rec.name.trim()) continue;
    out.push({
      id: rec.id.trim(),
      name: rec.name.trim().slice(0, 80),
      ...(typeof rec.description === "string" ? { description: rec.description.slice(0, 240) } : {}),
      filterState: sanitizeFilterState(rec.filterState),
    });
    if (out.length >= 100) break;
  }
  return out;
}

/** Merge a preset's partial `FilterState` onto defaults and mark it explicitly active. */
export function applyFilterPreset(preset: FilterPreset): FilterState {
  const base = createDefaultFilterState();
  const patch = preset.filterState;
  return {
    ...base,
    ...patch,
    includeGroups: patch.includeGroups ? [...patch.includeGroups] : [],
    excludeGroups: patch.excludeGroups ? [...patch.excludeGroups] : [],
    nameFilter: patch.nameFilter ? sanitizeNameFilter(patch.nameFilter) : createDefaultNameFilter(),
    otherFilters: patch.otherFilters ? sanitizeOtherFilters(patch.otherFilters) : {},
    activePresetId: preset.id,
    activePresetName: preset.name,
  };
}
