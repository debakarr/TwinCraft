import { DEFAULT_RULES, type ComparisonRules, type LineFilterRule, type ReplacementRule } from "@/lib/compare/rules";
import { ALL_TOKEN_KINDS, type TokenKind } from "@/lib/compare/grammar";
import type {
  ConversionSpec,
  DetectionRule,
  FileFormat,
  FormatCategory,
  FormatDisplayOptions,
  ViewKind,
} from "./types";
import {
  DETECTION_RULE_KINDS,
  FORMAT_CATEGORIES,
} from "./types";
import {
  SAFE_FORMAT_ID_RE,
  VALID_FORMAT_VIEWS,
  validateFormatDefinition,
} from "./validation";

import { LEGACY_FORMAT_PACK_SCHEMA } from "@/lib/legacyNames";

export const FORMAT_PACK_SCHEMA = "twincraft-format-pack";
export const FORMAT_PACK_VERSION = 1;
export const MAX_FORMAT_PACK_BYTES = 2 * 1024 * 1024; // 2 MiB bounded import
export const MAX_FORMAT_PACK_ITEMS = 500;

export interface FormatPack {
  format: "twincraft-format-pack";
  version: 1;
  createdAt: string;
  formats: FileFormat[];
}

export type FormatConflictKind = "new" | "same" | "conflict-custom" | "override-builtin";
export type FormatImportResolution = "merge" | "replace" | "skip";

export interface FormatImportPreviewItem {
  incoming: FileFormat;
  existing?: FileFormat;
  conflictKind: FormatConflictKind;
  resolution: FormatImportResolution;
  hasConversionWarning: boolean;
  warnings: string[];
  errors: string[];
}

export interface FormatPackImportPreview {
  ok: boolean;
  errors: string[];
  warnings: string[];
  items: FormatImportPreviewItem[];
  hasConversions: boolean;
}

const SECRET_KEY_RE =
  /(secret|token|password|passwd|credential|apikey|api_key|private_key|auth_?token|bearer|sampleBytes|sampleText)/i;
const VALID_CATEGORIES = new Set<string>(FORMAT_CATEGORIES);
const VALID_RULE_KINDS = new Set<string>(DETECTION_RULE_KINDS);
const VALID_TOKEN_KINDS = new Set<string>(ALL_TOKEN_KINDS);

function isUnsafeKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeJsonRecord(raw: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (isUnsafeKey(k) || SECRET_KEY_RE.test(k)) continue;
    if (
      v === null ||
      typeof v === "string" ||
      typeof v === "number" ||
      typeof v === "boolean"
    ) {
      if (typeof v === "number" && !Number.isFinite(v)) continue;
      out[k] = v;
    } else if (Array.isArray(v)) {
      out[k] = v.filter(
        (item) => typeof item === "string" || typeof item === "number" || typeof item === "boolean"
      );
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeRules(raw: unknown): Partial<ComparisonRules> {
  if (!isPlainRecord(raw)) return {};
  const out: Partial<ComparisonRules> = {};
  if (
    raw.whitespace === "exact" ||
    raw.whitespace === "ignore-all" ||
    raw.whitespace === "ignore-leading" ||
    raw.whitespace === "ignore-trailing" ||
    raw.whitespace === "ignore-embedded" ||
    raw.whitespace === "ignore-changes"
  ) {
    out.whitespace = raw.whitespace;
  }
  if (raw.case === "sensitive" || raw.case === "insensitive") out.case = raw.case;
  if (raw.lineEndings === "compare" || raw.lineEndings === "ignore") out.lineEndings = raw.lineEndings;
  if (raw.blankLines === "compare" || raw.blankLines === "ignore") out.blankLines = raw.blankLines;
  if (raw.comments === "compare" || raw.comments === "ignore") out.comments = raw.comments;
  if (typeof raw.inlineDiffMaxChars === "number" && Number.isFinite(raw.inlineDiffMaxChars)) {
    out.inlineDiffMaxChars = Math.max(0, Math.min(1_000_000, Math.round(raw.inlineDiffMaxChars)));
  }
  if (Array.isArray(raw.importantTokens)) {
    out.importantTokens = raw.importantTokens.filter(
      (k): k is TokenKind => typeof k === "string" && VALID_TOKEN_KINDS.has(k)
    );
  }
  if (isPlainRecord(raw.importance)) {
    const imp = raw.importance;
    const validImp = (v: unknown) => v === "important" || v === "unimportant";
    const validIgn = (v: unknown) => v === "important" || v === "unimportant" || v === "ignore";
    out.importance = {
      comments: validIgn(imp.comments) ? imp.comments : "unimportant",
      strings: validImp(imp.strings) ? imp.strings : "important",
      keywords: validImp(imp.keywords) ? imp.keywords : "important",
      numbers: validImp(imp.numbers) ? imp.numbers : "important",
      identifiers: validImp(imp.identifiers) ? imp.identifiers : "important",
      operators: validImp(imp.operators) ? imp.operators : "important",
      whitespace: validIgn(imp.whitespace) ? imp.whitespace : "important",
      unimportantLines: imp.unimportantLines === "ignore" ? "ignore" : "compare",
    };
  }
  if (Array.isArray(raw.replacements)) {
    const cleanRepl: ReplacementRule[] = [];
    for (const item of raw.replacements.slice(0, 100)) {
      if (!isPlainRecord(item) || typeof item.pattern !== "string" || typeof item.replacement !== "string") {
        continue;
      }
      cleanRepl.push({
        pattern: item.pattern,
        ...(typeof item.flags === "string" ? { flags: item.flags } : {}),
        replacement: item.replacement,
        ...(Array.isArray(item.scope)
          ? {
              scope: item.scope.filter(
                (s): s is TokenKind => typeof s === "string" && VALID_TOKEN_KINDS.has(s)
              ),
            }
          : {}),
      });
    }
    out.replacements = cleanRepl;
  }
  if (Array.isArray(raw.lineFilters)) {
    const cleanFilters: LineFilterRule[] = [];
    for (const item of raw.lineFilters.slice(0, 100)) {
      if (
        !isPlainRecord(item) ||
        typeof item.pattern !== "string" ||
        (item.action !== "ignore" && item.action !== "keep")
      ) {
        continue;
      }
      cleanFilters.push({
        pattern: item.pattern,
        ...(typeof item.flags === "string" ? { flags: item.flags } : {}),
        action: item.action,
      });
    }
    out.lineFilters = cleanFilters;
  }
  return out;
}

function sanitizeDetectionRules(raw: unknown): DetectionRule[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: DetectionRule[] = [];
  for (let i = 0; i < Math.min(raw.length, 100); i++) {
    const item = raw[i];
    if (!isPlainRecord(item) || typeof item.kind !== "string" || !VALID_RULE_KINDS.has(item.kind)) {
      continue;
    }
    out.push({
      id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `rule_${i + 1}`,
      kind: item.kind as DetectionRule["kind"],
      include: typeof item.include === "boolean" ? item.include : true,
      score: typeof item.score === "number" && Number.isFinite(item.score) ? item.score : 100,
      ...(typeof item.comment === "string" ? { comment: item.comment.slice(0, 300) } : {}),
      ...(typeof item.pattern === "string" ? { pattern: item.pattern } : {}),
      ...(typeof item.flags === "string" ? { flags: item.flags } : {}),
      ...(typeof item.caseSensitive === "boolean" ? { caseSensitive: item.caseSensitive } : {}),
      ...(typeof item.offset === "number" && Number.isFinite(item.offset) ? { offset: item.offset } : {}),
      ...(typeof item.signature === "string" ? { signature: item.signature } : {}),
      ...(item.signatureEncoding === "ascii" || item.signatureEncoding === "hex"
        ? { signatureEncoding: item.signatureEncoding }
        : {}),
      ...(typeof item.mask === "string" ? { mask: item.mask } : {}),
      ...(typeof item.maxScanBytes === "number" && Number.isFinite(item.maxScanBytes)
        ? { maxScanBytes: item.maxScanBytes }
        : {}),
      ...(typeof item.minBytes === "number" && Number.isFinite(item.minBytes)
        ? { minBytes: item.minBytes }
        : {}),
      ...(typeof item.maxBytes === "number" && Number.isFinite(item.maxBytes)
        ? { maxBytes: item.maxBytes }
        : {}),
    });
  }
  return out;
}

function sanitizeDisplay(raw: unknown): FormatDisplayOptions | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: FormatDisplayOptions = {};
  if (typeof raw.tabWidth === "number" && Number.isFinite(raw.tabWidth)) {
    out.tabWidth = Math.max(1, Math.min(16, Math.round(raw.tabWidth)));
  }
  if (raw.columnLine === null || (typeof raw.columnLine === "number" && Number.isFinite(raw.columnLine))) {
    out.columnLine = raw.columnLine === null ? null : Math.max(20, Math.min(300, Math.round(raw.columnLine)));
  }
  if (typeof raw.showWhitespace === "boolean") out.showWhitespace = raw.showWhitespace;
  if (typeof raw.wordWrap === "boolean") out.wordWrap = raw.wordWrap;
  if (typeof raw.showLineNumbers === "boolean") out.showLineNumbers = raw.showLineNumbers;
  if (typeof raw.fontSize === "number" && Number.isFinite(raw.fontSize)) {
    out.fontSize = Math.max(8, Math.min(32, Math.round(raw.fontSize)));
  }
  if (typeof raw.accentColor === "string" && /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(raw.accentColor)) {
    out.accentColor = raw.accentColor;
  }
  if (
    raw.lineWeights === "normal" ||
    raw.lineWeights === "bold-diffs" ||
    raw.lineWeights === "compact"
  ) {
    out.lineWeights = raw.lineWeights;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeConversion(
  raw: unknown,
  opts: { allowExternalCommandPaths?: boolean } = {}
): { spec?: ConversionSpec; hadExternalWarning: boolean } {
  if (!isPlainRecord(raw) || typeof raw.kind !== "string") {
    return { hadExternalWarning: false };
  }
  const kind = raw.kind === "external" ? "external" : raw.kind === "builtin" ? "builtin" : "builtin";
  const hadExternalWarning = kind === "external" || "command" in raw || "args" in raw;
  const spec: ConversionSpec = {
    kind,
    ...(typeof raw.id === "string" && SAFE_FORMAT_ID_RE.test(raw.id.trim())
      ? { id: raw.id.trim() }
      : {}),
    ...(typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs)
      ? { timeoutMs: Math.max(100, Math.min(120_000, Math.round(raw.timeoutMs))) }
      : {}),
    ...(typeof raw.maxInputBytes === "number" && Number.isFinite(raw.maxInputBytes)
      ? { maxInputBytes: Math.max(1024, Math.min(200 * 1024 * 1024, Math.round(raw.maxInputBytes))) }
      : {}),
    ...(raw.failureMode === "compare-raw" ||
    raw.failureMode === "show-unsupported" ||
    raw.failureMode === "fail"
      ? { failureMode: raw.failureMode }
      : {}),
    ...(opts.allowExternalCommandPaths ? { options: sanitizeJsonRecord(raw.options) } : {}),
  };
  return { spec, hadExternalWarning };
}

/**
 * Sanitize and migrate a raw untrusted JSON object into a valid `FileFormat`
 * without copying prototype keys, secrets, or arbitrary executable paths.
 */
export function sanitizeImportedFormat(
  raw: unknown,
  opts: { forceDisableConversions?: boolean } = {}
): { format: FileFormat | null; warnings: string[]; errors: string[]; hasConversionWarning: boolean } {
  if (!isPlainRecord(raw)) {
    return { format: null, warnings: [], errors: ["Format entry must be a JSON object."], hasConversionWarning: false };
  }
  const warnings: string[] = [];
  const errors: string[] = [];

  // Migrate legacy aliases (`name` -> `label`, `source` -> `builtin`)
  const rawLabel = typeof raw.label === "string" ? raw.label : typeof raw.name === "string" ? raw.name : "";
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const view = typeof raw.view === "string" && VALID_FORMAT_VIEWS.has(raw.view as ViewKind)
    ? (raw.view as ViewKind)
    : "text";
  if (typeof raw.view !== "string" || !VALID_FORMAT_VIEWS.has(raw.view as ViewKind)) {
    errors.push(`Unsupported or missing view "${String(raw.view)}".`);
  }

  const masks = Array.isArray(raw.masks)
    ? raw.masks.filter((m): m is string => typeof m === "string" && m.trim().length > 0).map((m) => m.trim())
    : [];

  const conv = sanitizeConversion(raw.conversion);
  const hasConversion = Boolean(conv.spec);
  const hasConversionWarning = hasConversion && (conv.hadExternalWarning || conv.spec?.kind === "external");
  if (hasConversion && opts.forceDisableConversions) {
    warnings.push("Format includes a document/external converter and will be disabled until reviewed.");
  }

  for (const k of Object.keys(raw)) {
    if (SECRET_KEY_RE.test(k)) {
      warnings.push(`Stripped disallowed field "${k}".`);
    }
  }

  const builtin = typeof raw.builtin === "boolean" ? raw.builtin : raw.source === "builtin";
  const format: FileFormat = {
    id,
    label: rawLabel.trim(),
    ...(typeof raw.description === "string" && raw.description.trim()
      ? { description: raw.description.trim().slice(0, 500) }
      : {}),
    ...(typeof raw.category === "string" && VALID_CATEGORIES.has(raw.category)
      ? { category: raw.category as FormatCategory }
      : {}),
    ...(typeof raw.icon === "string" && raw.icon.trim() ? { icon: raw.icon.trim().slice(0, 40) } : {}),
    masks,
    ...(raw.detection !== undefined ? { detection: sanitizeDetectionRules(raw.detection) } : {}),
    view,
    ...(typeof raw.grammarId === "string" && raw.grammarId.trim()
      ? { grammarId: raw.grammarId.trim() }
      : {}),
    ...(typeof raw.tabWidth === "number" && Number.isFinite(raw.tabWidth)
      ? { tabWidth: Math.max(1, Math.min(16, Math.round(raw.tabWidth))) }
      : {}),
    ...(typeof raw.encodingHint === "string" && raw.encodingHint.trim()
      ? { encodingHint: raw.encodingHint.trim() }
      : {}),
    ...(conv.spec ? { conversion: conv.spec } : {}),
    ...(raw.display !== undefined ? { display: sanitizeDisplay(raw.display) } : {}),
    ...(typeof raw.parentFormatId === "string" && raw.parentFormatId.trim()
      ? { parentFormatId: raw.parentFormatId.trim() }
      : {}),
    rules: sanitizeRules(raw.rules),
    priority: typeof raw.priority === "number" && Number.isFinite(raw.priority)
      ? Math.max(-10_000, Math.min(10_000, Math.round(raw.priority)))
      : 10,
    builtin,
    enabled:
      hasConversion && opts.forceDisableConversions
        ? false
        : typeof raw.enabled === "boolean"
          ? raw.enabled
          : true,
    version: typeof raw.version === "number" && Number.isFinite(raw.version) ? Math.max(1, Math.round(raw.version)) : 1,
  };

  const issues = validateFormatDefinition(format);
  for (const iss of issues) {
    if (iss.severity === "error") errors.push(iss.message);
    else if (iss.severity === "warning") warnings.push(iss.message);
  }

  return { format: errors.length === 0 ? format : null, warnings, errors, hasConversionWarning };
}

/** Export one or more formats as a clean, secret-free `FormatPack`. */
export function exportFormatPack(formats: readonly FileFormat[]): FormatPack {
  const sanitized: FileFormat[] = [];
  for (const fmt of formats.slice(0, MAX_FORMAT_PACK_ITEMS)) {
    const res = sanitizeImportedFormat(fmt, { forceDisableConversions: false });
    if (res.format) {
      sanitized.push(res.format);
    }
  }
  return {
    format: FORMAT_PACK_SCHEMA,
    version: FORMAT_PACK_VERSION,
    createdAt: new Date().toISOString(),
    formats: sanitized,
  };
}

/**
 * Parse and validate an untrusted JSON format pack without mutating live state.
 * Enforces bounded byte size, schema version, prototype-pollution protection, and conflict detection.
 */
export function previewFormatPackImport(
  rawInput: unknown,
  currentFormats: readonly FileFormat[]
): FormatPackImportPreview {
  const errors: string[] = [];
  const warnings: string[] = [];

  let parsed: unknown = rawInput;
  if (typeof rawInput === "string") {
    if (rawInput.length > MAX_FORMAT_PACK_BYTES) {
      return {
        ok: false,
        errors: [`Format pack exceeds maximum size of ${Math.round(MAX_FORMAT_PACK_BYTES / 1024)} KB.`],
        warnings: [],
        items: [],
        hasConversions: false,
      };
    }
    try {
      parsed = JSON.parse(rawInput) as unknown;
    } catch (err) {
      return {
        ok: false,
        errors: [`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`],
        warnings: [],
        items: [],
        hasConversions: false,
      };
    }
  }

  if (!isPlainRecord(parsed)) {
    return {
      ok: false,
      errors: ["Format pack must be a JSON object."],
      warnings: [],
      items: [],
      hasConversions: false,
    };
  }

  // Reject prototype pollution keys in raw root
  if (
    Object.prototype.hasOwnProperty.call(parsed, "__proto__") ||
    Object.prototype.hasOwnProperty.call(parsed, "constructor") ||
    Object.prototype.hasOwnProperty.call(parsed, "prototype")
  ) {
    return {
      ok: false,
      errors: ["Rejected unsafe prototype key in format pack."],
      warnings: [],
      items: [],
      hasConversions: false,
    };
  }

  if (parsed.format !== FORMAT_PACK_SCHEMA && parsed.format !== LEGACY_FORMAT_PACK_SCHEMA) {
    errors.push(`Expected format "${FORMAT_PACK_SCHEMA}".`);
  }
  if (parsed.version !== FORMAT_PACK_VERSION && parsed.version !== 0) {
    errors.push(`Unsupported format pack version "${String(parsed.version)}".`);
  }
  if (!Array.isArray(parsed.formats)) {
    errors.push('Format pack must include a "formats" array.');
  }
  if (errors.length > 0) {
    return { ok: false, errors, warnings, items: [], hasConversions: false };
  }

  const rawList = parsed.formats as unknown[];
  if (rawList.length > MAX_FORMAT_PACK_ITEMS) {
    return {
      ok: false,
      errors: [`Format pack contains ${rawList.length} formats (max ${MAX_FORMAT_PACK_ITEMS}).`],
      warnings: [],
      items: [],
      hasConversions: false,
    };
  }

  const currentById = new Map(currentFormats.map((f) => [f.id, f]));
  const items: FormatImportPreviewItem[] = [];
  let hasConversions = false;

  for (const entry of rawList) {
    const res = sanitizeImportedFormat(entry, { forceDisableConversions: true });
    if (!res.format) {
      errors.push(...res.errors);
      continue;
    }
    const incoming = res.format;
    if (incoming.conversion) hasConversions = true;

    const existing = currentById.get(incoming.id);
    let conflictKind: FormatConflictKind = "new";
    let resolution: FormatImportResolution = "replace";

    if (existing) {
      if (existing.builtin) {
        conflictKind = "override-builtin";
        resolution = "merge";
      } else if (JSON.stringify(existing) === JSON.stringify(incoming)) {
        conflictKind = "same";
        resolution = "skip";
      } else {
        conflictKind = "conflict-custom";
        resolution = "replace";
      }
    }

    items.push({
      incoming,
      existing,
      conflictKind,
      resolution,
      hasConversionWarning: res.hasConversionWarning || Boolean(incoming.conversion),
      warnings: res.warnings,
      errors: res.errors,
    });
  }

  if (items.length === 0 && errors.length === 0) {
    warnings.push("Format pack contains no formats.");
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    items,
    hasConversions,
  };
}

/** Apply resolved import items atomically onto a copy of `currentFormats`. */
export function applyFormatPackImport(
  currentFormats: readonly FileFormat[],
  items: readonly FormatImportPreviewItem[],
  opts: { enableConversions?: boolean } = {}
): { nextFormats: FileFormat[]; appliedCount: number; skippedCount: number } {
  const map = new Map(currentFormats.map((f) => [f.id, f]));
  let appliedCount = 0;
  let skippedCount = 0;

  for (const item of items) {
    if (item.resolution === "skip" || item.errors.length > 0) {
      skippedCount++;
      continue;
    }
    const existing = map.get(item.incoming.id);
    const inc: FileFormat = {
      ...item.incoming,
      enabled:
        item.incoming.conversion && !opts.enableConversions
          ? false
          : item.incoming.enabled,
    };

    if (item.resolution === "merge" && existing) {
      const mergedMasks = Array.from(new Set([...inc.masks, ...existing.masks]));
      map.set(inc.id, {
        ...existing,
        ...inc,
        // Never turn a built-in into custom or vice versa silently when merging built-in overrides
        builtin: existing.builtin,
        masks: mergedMasks,
        rules: { ...DEFAULT_RULES, ...existing.rules, ...inc.rules },
        version: (existing.version ?? 1) + 1,
      });
    } else {
      map.set(inc.id, {
        ...inc,
        builtin: existing?.builtin ? true : false,
        version: existing ? (existing.version ?? 1) + 1 : inc.version ?? 1,
      });
    }
    appliedCount++;
  }

  return {
    nextFormats: Array.from(map.values()),
    appliedCount,
    skippedCount,
  };
}
