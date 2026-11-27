import {
  type ComparisonRules,
} from "@/lib/compare/rules";
import {
  DEFAULT_SNIFF_LIMIT_BYTES,
  evaluateFormatMatch,
  explainFormatDetection,
  resolveInheritedRulesForFormat,
} from "./detection";
import type {
  BomEncoding,
  BomInfo,
  ConversionSpec,
  DetectionExplanation,
  FileFormat,
  FormatCategory,
  FormatOverride,
  ResolveContext,
  ViewKind,
} from "./types";

export type {
  BomEncoding,
  BomInfo,
  ConversionSpec,
  FileFormat,
  FormatOverride,
  ResolveContext,
  ViewKind,
};

const SNIFF_LIMIT_BYTES = DEFAULT_SNIFF_LIMIT_BYTES;

export const BUILTIN_FORMATS: readonly FileFormat[] = [
  {
    id: "text.plain",
    label: "Plain Text",
    masks: ["*"],
    view: "text",
    grammarId: "none",
    tabWidth: 4,
    rules: {},
    priority: 0,
    builtin: true,
    enabled: true,
  },
  {
    id: "text.typescript",
    label: "TypeScript / JavaScript",
    masks: ["*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.cjs"],
    view: "text",
    grammarId: "c-family",
    tabWidth: 2,
    rules: {},
    priority: 10,
    builtin: true,
    enabled: true,
  },
  {
    id: "text.c-family",
    label: "C / Java / Go / Swift / Kotlin / PHP",
    masks: ["*.c", "*.h", "*.cpp", "*.hpp", "*.cc", "*.cs", "*.java", "*.go", "*.swift", "*.kt", "*.php"],
    view: "text",
    grammarId: "c-family",
    tabWidth: 4,
    rules: {},
    priority: 10,
    builtin: true,
    enabled: true,
  },
  {
    id: "text.hash-config",
    label: "YAML / TOML / Ruby / Perl / R",
    masks: ["*.yaml", "*.yml", "*.toml", "*.rb", "*.pl", "*.r"],
    view: "text",
    grammarId: "hash",
    tabWidth: 2,
    rules: {},
    priority: 10,
    builtin: true,
    enabled: true,
  },
  {
    id: "text.json",
    label: "JSON",
    masks: ["*.json", "*.jsonc", "*.ndjson"],
    view: "text",
    grammarId: "json",
    tabWidth: 2,
    rules: {},
    priority: 10,
    builtin: true,
    enabled: true,
  },
  {
    id: "text.xml",
    label: "XML / HTML",
    masks: ["*.xml", "*.svg", "*.html", "*.htm"],
    view: "text",
    grammarId: "markup",
    tabWidth: 2,
    rules: {},
    priority: 10,
    builtin: true,
    enabled: true,
  },
  {
    id: "text.css",
    label: "CSS / SCSS",
    masks: ["*.css", "*.scss"],
    view: "text",
    grammarId: "c-family",
    tabWidth: 2,
    rules: {},
    priority: 10,
    builtin: true,
    enabled: true,
  },
  {
    id: "text.python",
    label: "Python",
    masks: ["*.py", "*.pyi"],
    view: "text",
    grammarId: "hash",
    tabWidth: 4,
    rules: {},
    priority: 10,
    builtin: true,
    enabled: true,
  },
  {
    id: "text.shell",
    label: "Shell Script",
    masks: ["*.sh", "*.bash", "*.zsh"],
    view: "text",
    grammarId: "hash",
    tabWidth: 2,
    rules: {},
    priority: 10,
    builtin: true,
    enabled: true,
  },
  {
    id: "text.sql",
    label: "SQL",
    masks: ["*.sql"],
    view: "text",
    grammarId: "sql",
    tabWidth: 2,
    rules: {},
    priority: 10,
    builtin: true,
    enabled: true,
  },
  {
    id: "text.markdown",
    label: "Markdown",
    masks: ["*.md", "*.mdx"],
    view: "text",
    grammarId: "markdown",
    tabWidth: 2,
    rules: {},
    priority: 10,
    builtin: true,
    enabled: true,
  },
  {
    id: "table.csv",
    label: "CSV / TSV Table",
    masks: ["*.csv", "*.tsv"],
    view: "table",
    rules: {},
    priority: 10,
    builtin: true,
    enabled: true,
  },
  {
    id: "picture.image",
    label: "Image",
    masks: ["*.png", "*.jpg", "*.jpeg", "*.gif", "*.webp", "*.bmp", "*.tif", "*.tiff"],
    view: "picture",
    rules: {},
    priority: 10,
    builtin: true,
    enabled: true,
  },
  {
    id: "hex.binary",
    label: "Binary (Hex)",
    masks: [],
    view: "hex",
    rules: {},
    priority: 0,
    builtin: true,
    enabled: true,
  },
  {
    id: "patch.unified",
    label: "Unified Patch",
    masks: ["*.diff", "*.patch"],
    view: "patch",
    rules: {},
    priority: 10,
    builtin: true,
    enabled: true,
  },
  {
    id: "archive.bundle",
    label: "Archive",
    masks: ["*.zip", "*.tar", "*.tgz", "*.tar.gz", "*.gz"],
    view: "archive",
    rules: {},
    priority: 10,
    builtin: true,
    enabled: true,
  },
  {
    id: "doc.pdf",
    label: "PDF Document",
    masks: ["*.pdf"],
    view: "text",
    conversion: { kind: "builtin", id: "pdf" },
    rules: {},
    priority: 10,
    builtin: true,
    enabled: true,
  },
  {
    id: "doc.docx",
    label: "Word Document (DOCX)",
    masks: ["*.docx", "*.docm"],
    view: "text",
    conversion: { kind: "builtin", id: "docx" },
    rules: {},
    priority: 10,
    builtin: true,
    enabled: true,
  },
  {
    id: "doc.xlsx",
    label: "Excel Workbook (XLSX)",
    masks: ["*.xlsx", "*.xlsm"],
    view: "table",
    conversion: { kind: "builtin", id: "xlsx" },
    rules: {},
    priority: 10,
    builtin: true,
    enabled: true,
  },
  {
    id: "doc.odf",
    label: "OpenDocument (ODT/ODS/ODP)",
    masks: ["*.odt", "*.ods", "*.odp"],
    view: "text",
    conversion: { kind: "builtin", id: "odt" },
    rules: {},
    priority: 10,
    builtin: true,
    enabled: true,
  },
  {
    id: "doc.rtf",
    label: "Rich Text Format (RTF)",
    masks: ["*.rtf"],
    view: "text",
    conversion: { kind: "builtin", id: "rtf" },
    rules: {},
    priority: 10,
    builtin: true,
    enabled: true,
  },
];

function cloneFormat(f: FileFormat): FileFormat {
  return {
    ...f,
    masks: [...f.masks],
    ...(f.detection ? { detection: f.detection.map((r) => ({ ...r })) } : {}),
    ...(f.display ? { display: { ...f.display } } : {}),
    rules: {
      ...f.rules,
      ...(f.rules.importantTokens ? { importantTokens: [...f.rules.importantTokens] } : {}),
      ...(f.rules.importance ? { importance: { ...f.rules.importance } } : {}),
      ...(f.rules.replacements
        ? {
            replacements: f.rules.replacements.map((r) => ({
              ...r,
              ...(r.scope ? { scope: [...r.scope] } : {}),
            })),
          }
        : {}),
      ...(f.rules.lineFilters
        ? { lineFilters: f.rules.lineFilters.map((lf) => ({ ...lf })) }
        : {}),
    },
    ...(f.conversion
      ? {
          conversion: {
            kind: f.conversion.kind,
            ...(f.conversion.id !== undefined ? { id: f.conversion.id } : {}),
            ...(f.conversion.timeoutMs !== undefined ? { timeoutMs: f.conversion.timeoutMs } : {}),
            ...(f.conversion.maxInputBytes !== undefined
              ? { maxInputBytes: f.conversion.maxInputBytes }
              : {}),
            ...(f.conversion.failureMode !== undefined
              ? { failureMode: f.conversion.failureMode }
              : {}),
            ...(f.conversion.options ? { options: { ...f.conversion.options } } : {}),
          },
        }
      : {}),
  };
}

const registry = new Map<string, FileFormat>();
const builtinMap = new Map<string, FileFormat>(BUILTIN_FORMATS.map((f) => [f.id, f]));
const listeners = new Set<() => void>();
let formatsRevision = 0;

function notifyListeners(): void {
  formatsRevision += 1;
  for (const cb of listeners) {
    cb();
  }
}

function seedRegistry(): void {
  registry.clear();
  for (const fmt of BUILTIN_FORMATS) {
    registry.set(fmt.id, cloneFormat(fmt));
  }
}

seedRegistry();

export function subscribeFormats(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getFormatsRevision(): number {
  return formatsRevision;
}

export function listFormats(): FileFormat[] {
  return Array.from(registry.values(), cloneFormat);
}

export function listBuiltinFormats(): FileFormat[] {
  return BUILTIN_FORMATS.map(cloneFormat);
}

export function isBuiltinFormatId(id: string): boolean {
  return builtinMap.has(id);
}

export function isFormatOverridden(id: string): boolean {
  const builtin = builtinMap.get(id);
  if (!builtin) return false;
  const current = registry.get(id);
  if (!current) return true;
  return JSON.stringify(current) !== JSON.stringify(builtin);
}

export function getFormat(id: string): FileFormat | undefined {
  const found = registry.get(id);
  return found ? cloneFormat(found) : undefined;
}

export function registerFormat(format: FileFormat): void {
  registry.set(format.id, cloneFormat(format));
  notifyListeners();
}

export function unregisterFormat(id: string): boolean {
  const deleted = registry.delete(id);
  if (deleted) notifyListeners();
  return deleted;
}

export function resetBuiltinFormat(id: string): FileFormat | null {
  const builtin = builtinMap.get(id);
  if (!builtin) return null;
  const restored = cloneFormat(builtin);
  registry.set(id, restored);
  notifyListeners();
  return cloneFormat(restored);
}

export function resetFormats(): void {
  seedRegistry();
  notifyListeners();
}

export function getFormatCategory(fmt: FileFormat): FormatCategory {
  if (fmt.category) return fmt.category;
  if (fmt.conversion) return "document";
  switch (fmt.view) {
    case "picture":
      return "image";
    case "hex":
      return "binary";
    case "archive":
      return "archive";
    case "table":
      return "data";
    default:
      if (fmt.id === "text.json" || fmt.id === "text.xml") return "data";
      if (fmt.grammarId && fmt.grammarId !== "none" && fmt.grammarId !== "markdown") return "code";
      return fmt.builtin ? "text" : "custom";
  }
}

export function rulesFor(
  format: FileFormat,
  override?: FormatOverride,
  allFormats: readonly FileFormat[] = Array.from(registry.values())
): ComparisonRules {
  const base = resolveInheritedRulesForFormat(format, allFormats);
  if (!override?.rules) return base;
  return {
    ...base,
    ...override.rules,
    ...(override.rules.importance || base.importance
      ? {
          importance: {
            ...(base.importance ?? {
              comments: "unimportant",
              strings: "important",
              keywords: "important",
              numbers: "important",
              identifiers: "important",
              operators: "important",
              whitespace: "important",
              unimportantLines: "compare",
            }),
            ...override.rules.importance,
          },
        }
      : {}),
  };
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function bestFormatForMasks(
  formats: FileFormat[],
  ctx: ResolveContext,
  normPath: string,
  baseName: string,
  allowCatchAll: boolean
): FileFormat | null {
  let best: FileFormat | null = null;
  let bestNonCatchAll = false;
  let bestSpecificity = -Infinity;
  let bestPriority = -Infinity;
  let bestScore = -Infinity;

  for (const fmt of formats) {
    if (!fmt.enabled) continue;
    const evalRes = evaluateFormatMatch(fmt, ctx, normPath, baseName, allowCatchAll);
    if (!evalRes.matched) continue;

    const nonCatchAll = !evalRes.isCatchAllOnly;
    const better =
      !best ||
      (nonCatchAll && !bestNonCatchAll) ||
      (nonCatchAll === bestNonCatchAll &&
        (evalRes.specificity > bestSpecificity ||
          (evalRes.specificity === bestSpecificity &&
            (fmt.priority > bestPriority ||
              (fmt.priority === bestPriority && evalRes.score > bestScore)))));

    if (better) {
      best = fmt;
      bestNonCatchAll = nonCatchAll;
      bestSpecificity = evalRes.specificity;
      bestPriority = fmt.priority;
      bestScore = evalRes.score;
    }
  }

  return best;
}

export function detectBom(sample: Uint8Array): BomInfo | null {
  if (sample.byteLength >= 4) {
    if (sample[0] === 0xff && sample[1] === 0xfe && sample[2] === 0x00 && sample[3] === 0x00) {
      return { encoding: "utf-32le", length: 4 };
    }
    if (sample[0] === 0x00 && sample[1] === 0x00 && sample[2] === 0xfe && sample[3] === 0xff) {
      return { encoding: "utf-32be", length: 4 };
    }
  }
  if (sample.byteLength >= 3) {
    if (sample[0] === 0xef && sample[1] === 0xbb && sample[2] === 0xbf) {
      return { encoding: "utf-8", length: 3 };
    }
  }
  if (sample.byteLength >= 2) {
    if (sample[0] === 0xff && sample[1] === 0xfe) {
      return { encoding: "utf-16le", length: 2 };
    }
    if (sample[0] === 0xfe && sample[1] === 0xff) {
      return { encoding: "utf-16be", length: 2 };
    }
  }
  return null;
}

export function isBinarySample(sample: Uint8Array): boolean {
  const bom = detectBom(sample);
  if (bom && bom.encoding !== "utf-8") {
    // UTF-16 and UTF-32 legitimately contain NUL bytes.
    return false;
  }
  const start = bom ? bom.length : 0;
  const end = Math.min(sample.byteLength, SNIFF_LIMIT_BYTES);
  for (let i = start; i < end; i++) {
    if (sample[i] === 0) return true;
  }
  return false;
}

function decodeSampleForSniff(sample: Uint8Array): { text: string; truncated: boolean } | null {
  const truncated = sample.byteLength > SNIFF_LIMIT_BYTES;
  const slice = truncated ? sample.subarray(0, SNIFF_LIMIT_BYTES) : sample;
  const bom = detectBom(slice);

  if (bom) {
    const body = slice.subarray(bom.length);
    if (bom.encoding === "utf-16le") {
      const evenLen = body.byteLength & ~1;
      return { text: new TextDecoder("utf-16le").decode(body.subarray(0, evenLen)), truncated };
    }
    if (bom.encoding === "utf-16be") {
      const evenLen = body.byteLength & ~1;
      return { text: new TextDecoder("utf-16be").decode(body.subarray(0, evenLen)), truncated };
    }
    if (bom.encoding === "utf-32le" || bom.encoding === "utf-32be") {
      // Decodable Unicode text with explicit BOM.
      return { text: "", truncated };
    }
    // UTF-8 BOM: still check for NUL bytes after the BOM.
    if (isBinarySample(slice)) return null;
    return decodeUtf8Checked(body, truncated);
  }

  if (isBinarySample(slice)) return null;
  return decodeUtf8Checked(slice, truncated);
}

function decodeUtf8Checked(
  bytes: Uint8Array,
  truncated: boolean
): { text: string; truncated: boolean } | null {
  let effective = bytes;
  if (truncated && effective.byteLength > 0) {
    // Trim a possibly split multi-byte UTF-8 sequence at the 8 KiB boundary.
    let end = effective.byteLength;
    let back = 0;
    while (end > 0 && back < 4 && (effective[end - 1] & 0xc0) === 0x80) {
      end--;
      back++;
    }
    if (end > 0 && (effective[end - 1] & 0xc0) === 0xc0) {
      end--;
    }
    effective = effective.subarray(0, end);
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(effective);
    return { text, truncated };
  } catch {
    return null;
  }
}

function looksLikeXmlOrHtml(trimmed: string): boolean {
  if (!trimmed.startsWith("<")) return false;
  if (/^<\?xml\b/i.test(trimmed)) return true;
  if (/^<!doctype\s+html\b/i.test(trimmed)) return true;
  if (/^<(?:html|svg|xml|head|body|!\[CDATA\[)\b/i.test(trimmed)) return true;
  return /^<[a-zA-Z][\w:-]*(?:\s+[^>]*)?\/?>/.test(trimmed);
}

function looksLikeJson(trimmed: string, truncated: boolean): boolean {
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  if (!truncated) {
    try {
      JSON.parse(trimmed);
      return true;
    } catch {
      return false;
    }
  }
  // Sample truncated at 8 KiB: check strict JSON leading tokens.
  return (
    /^\{\s*(?:\}|"[^"\\]*(?:\\.[^"\\]*)*"\s*:)/.test(trimmed) ||
    /^\[\s*(?:\]|[{["\-\d]|true\b|false\b|null\b)/.test(trimmed)
  );
}

function countDelimInCsvLine(line: string, delim: string): number {
  let count = 0;
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (!inQuotes && ch === delim) {
      count++;
    }
  }
  return inQuotes ? -1 : count;
}

function looksLikeDelimitedTable(text: string, truncated: boolean): boolean {
  const rawLines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  if (truncated && rawLines.length > 1) rawLines.pop();
  const lines = rawLines.filter((l) => l.trim().length > 0).slice(0, 20);
  if (lines.length < 2) return false;

  for (const delim of [",", "\t"]) {
    const first = countDelimInCsvLine(lines[0], delim);
    if (first < 1) continue;
    let consistent = true;
    for (let i = 1; i < lines.length; i++) {
      if (countDelimInCsvLine(lines[i], delim) !== first) {
        consistent = false;
        break;
      }
    }
    if (consistent) return true;
  }
  return false;
}

function fallbackFormat(id: "text.plain" | "hex.binary"): FileFormat {
  const registered = registry.get(id);
  if (registered) return cloneFormat(registered);
  const seed = BUILTIN_FORMATS.find((f) => f.id === id)!;
  return cloneFormat(seed);
}

function resolveFormatWithReason(
  ctx: ResolveContext,
  formatsList: FileFormat[]
): { format: FileFormat; reason: DetectionExplanation["winnerReason"] } {
  const byId = new Map(formatsList.map((f) => [f.id, f]));

  // 1. Explicit session override
  if (ctx.override?.formatId) {
    const explicit = byId.get(ctx.override.formatId) ?? registry.get(ctx.override.formatId);
    if (explicit) return { format: cloneFormat(explicit), reason: "override" };
  }

  const normPath = normalizePath(ctx.path);
  const slashIdx = normPath.lastIndexOf("/");
  const baseName = slashIdx === -1 ? normPath : normPath.slice(slashIdx + 1);

  // 2. User-defined formats
  const userMatch = bestFormatForMasks(
    formatsList.filter((f) => !f.builtin),
    ctx,
    normPath,
    baseName,
    true
  );
  if (userMatch) return { format: cloneFormat(userMatch), reason: "user-rule" };

  // 3. Built-in formats (specific masks only so unknown extensions fall through to sniff)
  const builtinMatch = bestFormatForMasks(
    formatsList.filter((f) => f.builtin),
    ctx,
    normPath,
    baseName,
    false
  );
  if (builtinMatch) return { format: cloneFormat(builtinMatch), reason: "builtin-rule" };

  const lookupFromList = (id: string): FileFormat | null => {
    const f = byId.get(id);
    return f && f.enabled ? cloneFormat(f) : null;
  };

  // 4. Content sniff
  if (ctx.sample && ctx.sample.byteLength > 0) {
    const decoded = decodeSampleForSniff(ctx.sample);
    if (decoded === null) {
      return {
        format: lookupFromList("hex.binary") ?? fallbackFormat("hex.binary"),
        reason: "content-sniff",
      };
    }

    const trimmed = decoded.text.trim();
    if (trimmed.length > 0) {
      if (looksLikeXmlOrHtml(trimmed)) {
        const xml = lookupFromList("text.xml");
        if (xml) return { format: xml, reason: "content-sniff" };
      }
      if (looksLikeJson(trimmed, decoded.truncated)) {
        const json = lookupFromList("text.json");
        if (json) return { format: json, reason: "content-sniff" };
      }
      if (looksLikeDelimitedTable(decoded.text, decoded.truncated)) {
        const csv = lookupFromList("table.csv");
        if (csv) return { format: csv, reason: "content-sniff" };
      }
    }
  }

  // 5. Fallback
  return {
    format: lookupFromList("text.plain") ?? fallbackFormat("text.plain"),
    reason: "fallback",
  };
}

/**
 * Resolve the file format for a path + optional sample + optional override.
 *
 * Precedence:
 * 1. Explicit session override (`override.formatId`).
 * 2. Enabled user-defined format by mask/detection specificity and priority.
 * 3. Enabled built-in format by longest/most-specific non-catch-all mask and priority.
 * 4. Content sniff (BOM, NUL-byte binary, JSON/XML/HTML leading tokens, CSV consistency).
 * 5. Fallback (`text.plain` for decodable text, `hex.binary` for binary).
 */
export function resolveFormat(ctx: ResolveContext): FileFormat {
  return resolveFormatWithReason(ctx, Array.from(registry.values())).format;
}

/**
 * Explain format detection against the live registry (or a custom list of formats).
 */
export function explainFormat(
  ctx: ResolveContext,
  formats: readonly FileFormat[] = listFormats()
): DetectionExplanation {
  const list = formats.map(cloneFormat);
  return explainFormatDetection(ctx, list, (c) => resolveFormatWithReason(c, list));
}
