import { isUnsafeFilterRegex, MAX_FILTER_REGEX_LENGTH } from "@/lib/folder/filters";
import {
  compileNameMask,
  MAX_MASK_LENGTH,
  MAX_MASKS_PER_LIST,
} from "@/lib/folder/nameFilter";
import { isPotentiallyBacktrackingRegex } from "@/lib/search/compile";
import type { ComparisonRules, LineFilterRule, ReplacementRule } from "@/lib/compare/rules";
import type {
  DetectionRule,
  FileFormat,
  FormatConflict,
  FormatValidationIssue,
  ViewKind,
} from "./types";

export const VALID_FORMAT_VIEWS: ReadonlySet<ViewKind> = new Set([
  "folder",
  "folder-merge",
  "sync",
  "text",
  "merge",
  "patch",
  "editor",
  "hex",
  "table",
  "picture",
  "archive",
]);

export const SAFE_FORMAT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,79}$/;
const ALLOWED_DETECTION_FLAGS = new Set(["i", "m", "s", "u"]);
const ALLOWED_REPLACEMENT_FLAGS = new Set(["g", "i", "m", "s", "u"]);
export const MAX_DETECTION_SCAN_BYTES = 65_536;

export interface PatternValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Validate a filename/path mask using the ReDoS-safe linear-time glob compiler
 * from `src/lib/folder/nameFilter.ts`.
 */
export function validateFormatMask(rawMask: string): PatternValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const trimmed = rawMask.trim();

  if (!trimmed) {
    errors.push("Mask cannot be empty.");
    return { valid: false, errors, warnings };
  }
  if (trimmed.length > MAX_MASK_LENGTH) {
    errors.push(`Mask exceeds maximum length of ${MAX_MASK_LENGTH} characters.`);
    return { valid: false, errors, warnings };
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      errors.push("Mask contains control characters.");
      return { valid: false, errors, warnings };
    }
  }

  try {
    const compiled = compileNameMask(trimmed, { relative: true, caseSensitive: false });
    if (!compiled) {
      errors.push("Mask did not produce a matchable pattern.");
    } else if (trimmed === "*" || trimmed === "**" || trimmed === "**/*") {
      warnings.push("Catch-all mask matches every file; assign a low priority.");
    }
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  return { valid: errors.length === 0, errors, warnings };
}

/**
 * Validate a regex pattern and flags for detection or comparison rules.
 * Reuses `isUnsafeFilterRegex` (`src/lib/folder/filters.ts`) and
 * `isPotentiallyBacktrackingRegex` (`src/lib/search/compile.ts`).
 */
export function validateFormatRegex(
  pattern: string,
  flags?: string,
  opts: { allowGlobalFlag?: boolean; allowEmpty?: boolean } = {}
): PatternValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!opts.allowEmpty && pattern.length === 0) {
    errors.push("Regex pattern cannot be empty.");
    return { valid: false, errors, warnings };
  }

  if (pattern.length > MAX_FILTER_REGEX_LENGTH) {
    errors.push(`Regex exceeds maximum length of ${MAX_FILTER_REGEX_LENGTH} characters.`);
    return { valid: false, errors, warnings };
  }

  const allowed = opts.allowGlobalFlag ? ALLOWED_REPLACEMENT_FLAGS : ALLOWED_DETECTION_FLAGS;
  const flagSet = new Set<string>(["u"]);
  if (flags) {
    const seen = new Set<string>();
    for (const ch of flags) {
      if (!allowed.has(ch)) {
        errors.push(`Unsupported regex flag "${ch}".`);
      } else if (seen.has(ch)) {
        warnings.push(`Duplicate regex flag "${ch}".`);
      } else {
        seen.add(ch);
        flagSet.add(ch);
      }
    }
  }

  const safety = isUnsafeFilterRegex(pattern);
  if (safety.unsafe && safety.reason) {
    errors.push(safety.reason);
  }

  if (pattern.length > 0 && isPotentiallyBacktrackingRegex(pattern)) {
    warnings.push("Pattern may cause catastrophic backtracking on long inputs.");
  }

  if (errors.length === 0 && pattern.length > 0) {
    try {
      new RegExp(pattern, Array.from(flagSet).sort().join(""));
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

export function parseHexBytes(raw: string): { bytes: Uint8Array; error?: string } {
  const clean = raw.replace(/\s+/g, "");
  if (clean.length === 0) {
    return { bytes: new Uint8Array(0), error: "Magic signature cannot be empty." };
  }
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) {
    return { bytes: new Uint8Array(0), error: "Hex signature must be pairs of 0-9 / A-F digits." };
  }
  if (clean.length / 2 > 256) {
    return { bytes: new Uint8Array(0), error: "Magic signature cannot exceed 256 bytes." };
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return { bytes: out };
}

export function validateDetectionRule(rule: DetectionRule, index = 0): FormatValidationIssue[] {
  const issues: FormatValidationIssue[] = [];
  const fieldPrefix = `detection[${index}]`;

  if (!Number.isFinite(rule.score)) {
    issues.push({
      field: `${fieldPrefix}.score`,
      severity: "error",
      code: "invalid_score",
      message: "Rule score must be a finite number.",
      ruleIndex: index,
    });
  }

  switch (rule.kind) {
    case "extension":
    case "filename": {
      const check = validateFormatMask(rule.pattern ?? "");
      for (const err of check.errors) {
        issues.push({
          field: `${fieldPrefix}.pattern`,
          severity: "error",
          code: "invalid_mask",
          message: err,
          ruleIndex: index,
        });
      }
      for (const warn of check.warnings) {
        issues.push({
          field: `${fieldPrefix}.pattern`,
          severity: "warning",
          code: "broad_mask",
          message: warn,
          ruleIndex: index,
        });
      }
      break;
    }
    case "path":
    case "content": {
      const check = validateFormatRegex(rule.pattern ?? "", rule.flags, { allowGlobalFlag: false });
      for (const err of check.errors) {
        issues.push({
          field: `${fieldPrefix}.pattern`,
          severity: "error",
          code: "invalid_regex",
          message: err,
          ruleIndex: index,
        });
      }
      for (const warn of check.warnings) {
        issues.push({
          field: `${fieldPrefix}.pattern`,
          severity: "warning",
          code: "backtracking_risk",
          message: warn,
          ruleIndex: index,
        });
      }
      if (
        rule.maxScanBytes !== undefined &&
        (!Number.isFinite(rule.maxScanBytes) || rule.maxScanBytes < 1 || rule.maxScanBytes > MAX_DETECTION_SCAN_BYTES)
      ) {
        issues.push({
          field: `${fieldPrefix}.maxScanBytes`,
          severity: "error",
          code: "invalid_scan_limit",
          message: `Scan limit must be between 1 and ${MAX_DETECTION_SCAN_BYTES} bytes.`,
          ruleIndex: index,
        });
      }
      break;
    }
    case "magic": {
      const offset = rule.offset ?? 0;
      if (!Number.isInteger(offset) || offset < 0 || offset > MAX_DETECTION_SCAN_BYTES) {
        issues.push({
          field: `${fieldPrefix}.offset`,
          severity: "error",
          code: "invalid_offset",
          message: `Offset must be an integer between 0 and ${MAX_DETECTION_SCAN_BYTES}.`,
          ruleIndex: index,
        });
      }
      if (rule.signatureEncoding === "ascii") {
        if (!rule.signature || rule.signature.length === 0) {
          issues.push({
            field: `${fieldPrefix}.signature`,
            severity: "error",
            code: "empty_signature",
            message: "ASCII magic signature cannot be empty.",
            ruleIndex: index,
          });
        }
      } else {
        const parsedSig = parseHexBytes(rule.signature ?? "");
        if (parsedSig.error) {
          issues.push({
            field: `${fieldPrefix}.signature`,
            severity: "error",
            code: "invalid_hex",
            message: parsedSig.error,
            ruleIndex: index,
          });
        } else if (rule.mask && rule.mask.trim().length > 0) {
          const parsedMask = parseHexBytes(rule.mask);
          if (parsedMask.error) {
            issues.push({
              field: `${fieldPrefix}.mask`,
              severity: "error",
              code: "invalid_hex_mask",
              message: parsedMask.error,
              ruleIndex: index,
            });
          } else if (parsedMask.bytes.byteLength !== parsedSig.bytes.byteLength) {
            issues.push({
              field: `${fieldPrefix}.mask`,
              severity: "error",
              code: "mask_length_mismatch",
              message: "Magic mask length must match signature byte length.",
              ruleIndex: index,
            });
          }
        }
      }
      break;
    }
    case "mime": {
      const pat = (rule.pattern ?? "").trim();
      if (!pat || !/^[a-zA-Z0-9.+*-]+\/[a-zA-Z0-9.+*-]+$/.test(pat)) {
        issues.push({
          field: `${fieldPrefix}.pattern`,
          severity: "error",
          code: "invalid_mime",
          message: 'MIME pattern must look like "type/subtype" (wildcards * allowed).',
          ruleIndex: index,
        });
      }
      break;
    }
    case "size": {
      const min = rule.minBytes;
      const max = rule.maxBytes;
      if (min === undefined && max === undefined) {
        issues.push({
          field: `${fieldPrefix}.minBytes`,
          severity: "error",
          code: "empty_size_rule",
          message: "Size rule requires a minimum or maximum byte bound.",
          ruleIndex: index,
        });
      }
      if (min !== undefined && (!Number.isFinite(min) || min < 0)) {
        issues.push({
          field: `${fieldPrefix}.minBytes`,
          severity: "error",
          code: "invalid_size",
          message: "Minimum size must be >= 0.",
          ruleIndex: index,
        });
      }
      if (max !== undefined && (!Number.isFinite(max) || max < 0)) {
        issues.push({
          field: `${fieldPrefix}.maxBytes`,
          severity: "error",
          code: "invalid_size",
          message: "Maximum size must be >= 0.",
          ruleIndex: index,
        });
      }
      if (min !== undefined && max !== undefined && min > max) {
        issues.push({
          field: `${fieldPrefix}.maxBytes`,
          severity: "error",
          code: "inverted_size_range",
          message: "Maximum size cannot be smaller than minimum size.",
          ruleIndex: index,
        });
      }
      break;
    }
  }

  return issues;
}

/**
 * Detect rules inside a single format that are duplicates or shadowed by an earlier
 * unconditional catch-all or identical exclude rule.
 */
export function detectUnreachableRules(rules: readonly DetectionRule[]): FormatConflict[] {
  const conflicts: FormatConflict[] = [];
  const seenKeys = new Set<string>();
  let catchAllExcludeAt: number | null = null;

  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    if (catchAllExcludeAt !== null) {
      conflicts.push({
        kind: "unreachable-rule",
        severity: "warning",
        formatId: "",
        ruleIndex: i,
        message: `Rule #${i + 1} is unreachable because rule #${catchAllExcludeAt + 1} excludes everything earlier.`,
      });
      continue;
    }
    const key = `${r.kind}:${r.include}:${(r.pattern ?? "").toLowerCase()}:${r.signature ?? ""}:${r.offset ?? 0}:${r.minBytes ?? ""}:${r.maxBytes ?? ""}`;
    if (seenKeys.has(key)) {
      conflicts.push({
        kind: "unreachable-rule",
        severity: "warning",
        formatId: "",
        ruleIndex: i,
        message: `Rule #${i + 1} duplicates an earlier rule and has no additional effect.`,
      });
    } else {
      seenKeys.add(key);
    }

    if (
      !r.include &&
      (r.kind === "extension" || r.kind === "filename") &&
      (r.pattern?.trim() === "*" || r.pattern?.trim() === "**" || r.pattern?.trim() === "**/*")
    ) {
      catchAllExcludeAt = i;
    }
  }

  return conflicts;
}

export function validateComparisonRuleSet(rules: Partial<ComparisonRules>): FormatValidationIssue[] {
  const issues: FormatValidationIssue[] = [];

  if (rules.inlineDiffMaxChars !== undefined) {
    if (!Number.isFinite(rules.inlineDiffMaxChars) || rules.inlineDiffMaxChars < 0) {
      issues.push({
        field: "rules.inlineDiffMaxChars",
        severity: "error",
        code: "invalid_inline_limit",
        message: "Inline diff character limit must be >= 0.",
      });
    }
  }

  const validateList = (
    items: readonly (ReplacementRule | LineFilterRule)[] | undefined,
    kind: "replacements" | "lineFilters"
  ) => {
    if (!items) return;
    const seen = new Set<string>();
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const field = `rules.${kind}[${i}].pattern`;
      const check = validateFormatRegex(item.pattern, item.flags, {
        allowGlobalFlag: kind === "replacements",
      });
      for (const err of check.errors) {
        issues.push({ field, severity: "error", code: "invalid_regex", message: err, ruleIndex: i });
      }
      for (const warn of check.warnings) {
        issues.push({
          field,
          severity: "warning",
          code: "backtracking_risk",
          message: warn,
          ruleIndex: i,
        });
      }
      const dedupKey = `${item.pattern}\0${item.flags ?? ""}`;
      if (item.pattern && seen.has(dedupKey)) {
        issues.push({
          field,
          severity: "warning",
          code: "duplicate_rule",
          message: "Duplicate regex rule.",
          ruleIndex: i,
        });
      } else {
        seen.add(dedupKey);
      }
    }
  };

  validateList(rules.replacements, "replacements");
  validateList(rules.lineFilters, "lineFilters");

  return issues;
}

export function validateFormatDefinition(
  fmt: FileFormat,
  opts: { existingIds?: ReadonlySet<string>; requireUniqueId?: boolean } = {}
): FormatValidationIssue[] {
  const issues: FormatValidationIssue[] = [];

  if (!fmt.id || !SAFE_FORMAT_ID_RE.test(fmt.id.trim())) {
    issues.push({
      field: "id",
      severity: "error",
      code: "invalid_id",
      message: "Format ID must be 2-80 alphanumeric, dot, dash, or underscore characters.",
    });
  } else if (opts.requireUniqueId && opts.existingIds?.has(fmt.id.trim())) {
    issues.push({
      field: "id",
      severity: "error",
      code: "duplicate_id",
      message: `Format ID "${fmt.id}" already exists.`,
    });
  }

  if (!fmt.label || fmt.label.trim().length === 0) {
    issues.push({
      field: "label",
      severity: "error",
      code: "empty_label",
      message: "Format name is required.",
    });
  }

  if (!VALID_FORMAT_VIEWS.has(fmt.view)) {
    issues.push({
      field: "view",
      severity: "error",
      code: "invalid_view",
      message: `Unsupported view kind "${String(fmt.view)}".`,
    });
  }

  if (!Number.isFinite(fmt.priority) || fmt.priority < -10_000 || fmt.priority > 10_000) {
    issues.push({
      field: "priority",
      severity: "error",
      code: "invalid_priority",
      message: "Priority must be a number between -10000 and 10000.",
    });
  }

  if (fmt.masks.length > MAX_MASKS_PER_LIST) {
    issues.push({
      field: "masks",
      severity: "error",
      code: "too_many_masks",
      message: `Masks exceed limit of ${MAX_MASKS_PER_LIST}.`,
    });
  }

  for (let i = 0; i < fmt.masks.length; i++) {
    const res = validateFormatMask(fmt.masks[i]);
    for (const err of res.errors) {
      issues.push({ field: `masks[${i}]`, severity: "error", code: "invalid_mask", message: err });
    }
    for (const warn of res.warnings) {
      issues.push({ field: `masks[${i}]`, severity: "warning", code: "broad_mask", message: warn });
    }
  }

  if (fmt.detection) {
    for (let i = 0; i < fmt.detection.length; i++) {
      issues.push(...validateDetectionRule(fmt.detection[i], i));
    }
    for (const c of detectUnreachableRules(fmt.detection)) {
      issues.push({
        field: `detection[${c.ruleIndex ?? 0}]`,
        severity: "warning",
        code: c.kind,
        message: c.message,
        ruleIndex: c.ruleIndex,
      });
    }
  }

  issues.push(...validateComparisonRuleSet(fmt.rules));

  if (
    fmt.masks.length === 0 &&
    (!fmt.detection || fmt.detection.filter((r) => r.include).length === 0)
  ) {
    issues.push({
      field: "masks",
      severity: "info",
      code: "no_detection",
      message: "No detection rules or masks configured. This format will only apply when chosen manually.",
    });
  }

  return issues;
}

function normalizedMasksOf(fmt: FileFormat): string[] {
  const out: string[] = [];
  for (const m of fmt.masks) {
    const clean = m.trim().toLowerCase();
    if (clean && clean !== "*") out.push(clean);
  }
  if (fmt.detection) {
    for (const r of fmt.detection) {
      if (r.include && (r.kind === "extension" || r.kind === "filename") && r.pattern) {
        const clean = r.pattern.trim().toLowerCase();
        if (clean && clean !== "*") out.push(clean);
      }
    }
  }
  return Array.from(new Set(out));
}

/**
 * Detect cross-format conflicts across the registry:
 * - Two enabled formats sharing the same mask/extension and priority
 * - A custom format shadowing an enabled built-in format on a mask/extension
 * - Unreachable internal rules
 * - Formats with no detection rules
 */
export function detectFormatConflicts(formats: readonly FileFormat[]): FormatConflict[] {
  const conflicts: FormatConflict[] = [];
  const enabled = formats.filter((f) => f.enabled);
  const byMask = new Map<string, FileFormat[]>();

  for (const fmt of enabled) {
    const masks = normalizedMasksOf(fmt);
    if (masks.length === 0 && (!fmt.detection || fmt.detection.length === 0)) {
      conflicts.push({
        kind: "no-detection",
        severity: "info",
        formatId: fmt.id,
        message: `"${fmt.label}" has no detection rules; select it manually with Compare As….`,
      });
    }
    if (fmt.detection) {
      for (const c of detectUnreachableRules(fmt.detection)) {
        conflicts.push({ ...c, formatId: fmt.id });
      }
    }
    for (const m of masks) {
      const list = byMask.get(m);
      if (list) list.push(fmt);
      else byMask.set(m, [fmt]);
    }
  }

  for (const [mask, list] of byMask) {
    if (list.length < 2) continue;
    const customs = list.filter((f) => !f.builtin);
    const builtins = list.filter((f) => f.builtin);

    // Custom format shadowing an enabled built-in on the same mask
    for (const custom of customs) {
      for (const builtin of builtins) {
        conflicts.push({
          kind: "shadows-builtin",
          severity: "warning",
          formatId: custom.id,
          otherFormatId: builtin.id,
          maskOrPattern: mask,
          message: `Custom format "${custom.label}" shadows built-in "${builtin.label}" for "${mask}".`,
        });
      }
    }

    // Same-source + same-priority tie
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        if (a.builtin === b.builtin && a.priority === b.priority) {
          conflicts.push({
            kind: "extension-tie",
            severity: "warning",
            formatId: a.id,
            otherFormatId: b.id,
            maskOrPattern: mask,
            message: `"${a.label}" and "${b.label}" both match "${mask}" at priority ${a.priority}.`,
          });
        }
      }
    }
  }

  return conflicts;
}

export function summarizeFormatRules(rules: Partial<ComparisonRules>): string {
  const parts: string[] = [];
  if (rules.whitespace && rules.whitespace !== "exact") {
    parts.push(`WS: ${rules.whitespace}`);
  }
  if (rules.case === "insensitive") {
    parts.push("Case-insensitive");
  }
  if (rules.blankLines === "ignore") {
    parts.push("Ignore blanks");
  }
  if (rules.comments === "ignore" || rules.importance?.comments === "ignore") {
    parts.push("Ignore comments");
  } else if (rules.importance?.comments === "unimportant") {
    parts.push("Comments minor");
  }
  if (rules.lineEndings === "compare") {
    parts.push("Compare EOL");
  }
  if (rules.replacements && rules.replacements.length > 0) {
    parts.push(`${rules.replacements.length} replacement${rules.replacements.length === 1 ? "" : "s"}`);
  }
  if (rules.lineFilters && rules.lineFilters.length > 0) {
    parts.push(`${rules.lineFilters.length} line filter${rules.lineFilters.length === 1 ? "" : "s"}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "Exact (default)";
}
