import {
  DEFAULT_RULES,
  mergeRules,
  type ComparisonRules,
} from "@/lib/compare/rules";

export type ViewKind =
  | "folder"
  | "folder-merge"
  | "sync"
  | "text"
  | "merge"
  | "patch"
  | "editor"
  | "hex"
  | "table"
  | "picture"
  | "archive";

export interface ConversionSpec {
  /** `"builtin"` or `"external"` (or legacy custom converter kind). */
  kind: "builtin" | "external" | string;
  /** Extractor or external converter identifier, e.g. `"pdf"`, `"docx"`, `"xlsx"`, `"odt"`, `"rtf"`, `"html"`. */
  id?: string;
  /** Optional converter-specific JSON-serializable options. */
  options?: Record<string, unknown>;
}

export interface FileFormat {
  id: string;
  label: string;
  /** Ordered masks, most specific first. Supports "*", "?", "**". */
  masks: string[];
  view: ViewKind;
  grammarId?: string;
  tabWidth?: number;
  /** Preferred decode order; detection can override. */
  encodingHint?: string;
  conversion?: ConversionSpec;
  rules: Partial<ComparisonRules>;
  /** Higher priority wins when two formats match equally. */
  priority: number;
  builtin: boolean;
  enabled: boolean;
}

export interface FormatOverride {
  formatId?: string;
  rules?: Partial<ComparisonRules>;
  tabWidth?: number;
  encoding?: string;
}

export interface ResolveContext {
  path: string;
  /** First 8 KiB of the file, optional. */
  sample?: Uint8Array;
  override?: FormatOverride;
}

export type BomEncoding = "utf-8" | "utf-16le" | "utf-16be" | "utf-32le" | "utf-32be";

export interface BomInfo {
  encoding: BomEncoding;
  length: number;
}

const SNIFF_LIMIT_BYTES = 8192;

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
    rules: { ...f.rules },
    ...(f.conversion
      ? {
          conversion: {
            kind: f.conversion.kind,
            ...(f.conversion.id !== undefined ? { id: f.conversion.id } : {}),
            ...(f.conversion.options ? { options: { ...f.conversion.options } } : {}),
          },
        }
      : {}),
  };
}

const registry = new Map<string, FileFormat>();

function seedRegistry(): void {
  registry.clear();
  for (const fmt of BUILTIN_FORMATS) {
    registry.set(fmt.id, cloneFormat(fmt));
  }
}

seedRegistry();

export function listFormats(): FileFormat[] {
  return Array.from(registry.values(), cloneFormat);
}

export function getFormat(id: string): FileFormat | undefined {
  const found = registry.get(id);
  return found ? cloneFormat(found) : undefined;
}

export function registerFormat(format: FileFormat): void {
  registry.set(format.id, cloneFormat(format));
}

export function unregisterFormat(id: string): boolean {
  return registry.delete(id);
}

export function resetFormats(): void {
  seedRegistry();
}

export function rulesFor(format: FileFormat, override?: FormatOverride): ComparisonRules {
  return mergeRules(DEFAULT_RULES, format.rules, override?.rules);
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function maskToRegExp(mask: string): RegExp {
  let pattern = "";
  let i = 0;
  while (i < mask.length) {
    const ch = mask[i];
    if (ch === "*") {
      if (mask[i + 1] === "*") {
        if (mask[i + 2] === "/") {
          pattern += "(?:.*/)?";
          i += 3;
        } else {
          pattern += ".*";
          i += 2;
        }
      } else {
        pattern += "[^/]*";
        i++;
      }
    } else if (ch === "?") {
      pattern += "[^/]";
      i++;
    } else if (".+^${}()|[]\\".includes(ch)) {
      pattern += `\\${ch}`;
      i++;
    } else {
      pattern += ch;
      i++;
    }
  }
  return new RegExp(`^${pattern}$`, "i");
}

interface MaskMatch {
  specificity: number;
  isCatchAll: boolean;
}

function matchMask(mask: string, normPath: string, baseName: string): MaskMatch | null {
  const trimmed = mask.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!trimmed) return null;

  const hasSlash = trimmed.includes("/");
  const re = maskToRegExp(trimmed);
  const matched = hasSlash ? re.test(normPath) : re.test(baseName);
  if (!matched) return null;

  let literalChars = 0;
  let doubleStars = 0;
  let singleStars = 0;
  let questions = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "*") {
      if (trimmed[i + 1] === "*") {
        doubleStars++;
        i++;
      } else {
        singleStars++;
      }
    } else if (ch === "?") {
      questions++;
    } else if (ch !== "/") {
      literalChars++;
    }
  }

  const isCatchAll = literalChars === 0;
  const exactBonus = doubleStars === 0 && singleStars === 0 && questions === 0 ? 1000 : 0;
  const pathBonus = hasSlash ? 100 : 0;
  const specificity =
    exactBonus + pathBonus + literalChars * 10 - doubleStars * 10 - singleStars * 2 - questions;

  return { specificity, isCatchAll };
}

function bestFormatForMasks(
  formats: FileFormat[],
  normPath: string,
  baseName: string,
  allowCatchAll: boolean
): FileFormat | null {
  let best: FileFormat | null = null;
  let bestNonCatchAll = false;
  let bestSpecificity = -Infinity;
  let bestPriority = -Infinity;

  for (const fmt of formats) {
    if (!fmt.enabled) continue;
    for (const mask of fmt.masks) {
      const m = matchMask(mask, normPath, baseName);
      if (!m) continue;
      if (!allowCatchAll && m.isCatchAll) continue;

      const nonCatchAll = !m.isCatchAll;
      const better =
        !best ||
        (nonCatchAll && !bestNonCatchAll) ||
        (nonCatchAll === bestNonCatchAll &&
          (m.specificity > bestSpecificity ||
            (m.specificity === bestSpecificity && fmt.priority > bestPriority)));

      if (better) {
        best = fmt;
        bestNonCatchAll = nonCatchAll;
        bestSpecificity = m.specificity;
        bestPriority = fmt.priority;
      }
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

function lookupEnabled(id: string): FileFormat | null {
  const fmt = registry.get(id);
  return fmt && fmt.enabled ? cloneFormat(fmt) : null;
}

function fallbackFormat(id: "text.plain" | "hex.binary"): FileFormat {
  const registered = registry.get(id);
  if (registered) return cloneFormat(registered);
  const seed = BUILTIN_FORMATS.find((f) => f.id === id)!;
  return cloneFormat(seed);
}

/**
 * Resolve the file format for a path + optional sample + optional override.
 *
 * Precedence:
 * 1. Explicit session override (`override.formatId`).
 * 2. Enabled user-defined format by mask specificity and priority.
 * 3. Enabled built-in format by longest/most-specific non-catch-all mask and priority.
 * 4. Content sniff (BOM, NUL-byte binary, JSON/XML/HTML leading tokens, CSV consistency).
 * 5. Fallback (`text.plain` for decodable text, `hex.binary` for binary).
 */
export function resolveFormat(ctx: ResolveContext): FileFormat {
  // 1. Explicit session override
  if (ctx.override?.formatId) {
    const explicit = registry.get(ctx.override.formatId);
    if (explicit) return cloneFormat(explicit);
  }

  const normPath = normalizePath(ctx.path);
  const slashIdx = normPath.lastIndexOf("/");
  const baseName = slashIdx === -1 ? normPath : normPath.slice(slashIdx + 1);

  const all = Array.from(registry.values());

  // 2. User-defined formats
  const userMatch = bestFormatForMasks(
    all.filter((f) => !f.builtin),
    normPath,
    baseName,
    true
  );
  if (userMatch) return cloneFormat(userMatch);

  // 3. Built-in formats (specific masks only so unknown extensions fall through to sniff)
  const builtinMatch = bestFormatForMasks(
    all.filter((f) => f.builtin),
    normPath,
    baseName,
    false
  );
  if (builtinMatch) return cloneFormat(builtinMatch);

  // 4. Content sniff
  if (ctx.sample && ctx.sample.byteLength > 0) {
    const decoded = decodeSampleForSniff(ctx.sample);
    if (decoded === null) {
      return lookupEnabled("hex.binary") ?? fallbackFormat("hex.binary");
    }

    const trimmed = decoded.text.trim();
    if (trimmed.length > 0) {
      if (looksLikeXmlOrHtml(trimmed)) {
        const xml = lookupEnabled("text.xml");
        if (xml) return xml;
      }
      if (looksLikeJson(trimmed, decoded.truncated)) {
        const json = lookupEnabled("text.json");
        if (json) return json;
      }
      if (looksLikeDelimitedTable(decoded.text, decoded.truncated)) {
        const csv = lookupEnabled("table.csv");
        if (csv) return csv;
      }
    }
  }

  // 5. Fallback
  return lookupEnabled("text.plain") ?? fallbackFormat("text.plain");
}
