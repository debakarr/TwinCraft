/**
 * Safe, zero-dependency ICU MessageFormat parser, validator, and formatter
 * backed exclusively by native `Intl` APIs (`Intl.PluralRules`, `Intl.NumberFormat`,
 * `Intl.DateTimeFormat`).
 *
 * Security & constraints:
 * - Pure parser only (no dynamic code compilation or evaluation).
 * - Bounded nesting depth so malicious or malformed catalogs cannot blow the stack.
 * - Strict syntax & placeholder extraction for CI validation (`pnpm i18n:check`).
 */

import type { LocaleCode, MessageValues } from "./types";

const MAX_NESTING_DEPTH = 12;

export class IcuSyntaxError extends Error {
  readonly offset: number;
  readonly pattern: string;

  constructor(message: string, pattern: string, offset: number) {
    super(`${message} (at offset ${offset})`);
    this.name = "IcuSyntaxError";
    this.offset = offset;
    this.pattern = pattern;
  }
}

export type IcuArgKind =
  | "simple"
  | "number"
  | "date"
  | "time"
  | "plural"
  | "selectordinal"
  | "select";

export type IcuNode =
  | { type: "literal"; value: string }
  | { type: "pound" }
  | { type: "arg"; name: string; kind: "simple" | "number" | "date" | "time"; style?: string }
  | {
      type: "plural";
      name: string;
      ordinal: boolean;
      offset: number;
      options: Map<string, IcuNode[]>;
    }
  | {
      type: "select";
      name: string;
      options: Map<string, IcuNode[]>;
    };

const IDENT_RE = /^[a-zA-Z0-9_]+$/;
const VALID_PLURAL_KEYS = new Set(["zero", "one", "two", "few", "many", "other"]);
const EXACT_NUMBER_RE = /^=\d+$/;

/**
 * Allowed rich-text wrapper tag names in catalog strings.
 * Anything outside this set or carrying HTML attributes is rejected as raw HTML.
 */
export const ALLOWED_RICH_TEXT_TAGS: ReadonlySet<string> = new Set([
  "accent",
  "strong",
  "em",
  "code",
  "kbd",
  "link",
  "bdi",
]);

/**
 * Detect raw HTML tags, attributes, comments, or script payloads in a message string.
 * Controlled rich-text placeholder tags from `ALLOWED_RICH_TEXT_TAGS` (e.g. `<accent>...</accent>`)
 * without attributes are permitted.
 */
export function containsRawHtml(pattern: string): boolean {
  if (/<!--|-->/.test(pattern)) return true;
  if (/<\s*(script|style|iframe|object|embed|svg|img|a|div|span|p|br|hr|input|button|form|table|tr|td|th|ul|ol|li|h[1-6])\b/i.test(pattern)) {
    return true;
  }
  const tagRe = /<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9_-]*)([^>]*)>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(pattern)) !== null) {
    const tagName = match[2];
    const rest = match[3].trim();
    if (!ALLOWED_RICH_TEXT_TAGS.has(tagName)) {
      return true;
    }
    if (rest.length > 0) {
      return true;
    }
  }
  return false;
}

class IcuParser {
  private pos = 0;

  constructor(private readonly input: string) {}

  parse(depth = 0, inPlural = false, stopAtClosingBrace = false): IcuNode[] {
    if (depth > MAX_NESTING_DEPTH) {
      throw new IcuSyntaxError("ICU nesting depth exceeded", this.input, this.pos);
    }

    const nodes: IcuNode[] = [];
    let literal = "";

    const flushLiteral = () => {
      if (literal.length > 0) {
        nodes.push({ type: "literal", value: literal });
        literal = "";
      }
    };

    while (this.pos < this.input.length) {
      const ch = this.input[this.pos];

      if (ch === "'") {
        // ICU apostrophe escaping:
        // '' -> literal '
        // '{...}' or '#' -> quoted literal until closing '
        const next = this.input[this.pos + 1];
        if (next === "'") {
          literal += "'";
          this.pos += 2;
          continue;
        }
        if (next === "{" || next === "}" || (inPlural && next === "#")) {
          this.pos += 1;
          while (this.pos < this.input.length) {
            const c = this.input[this.pos];
            if (c === "'") {
              if (this.input[this.pos + 1] === "'") {
                literal += "'";
                this.pos += 2;
                continue;
              }
              this.pos += 1;
              break;
            }
            literal += c;
            this.pos += 1;
          }
          continue;
        }
        literal += "'";
        this.pos += 1;
        continue;
      }

      if (ch === "}") {
        if (stopAtClosingBrace) {
          flushLiteral();
          return nodes;
        }
        throw new IcuSyntaxError("Unmatched closing brace '}'", this.input, this.pos);
      }

      if (ch === "#" && inPlural) {
        flushLiteral();
        nodes.push({ type: "pound" });
        this.pos += 1;
        continue;
      }

      if (ch === "{") {
        flushLiteral();
        nodes.push(this.parseArg(depth));
        continue;
      }

      literal += ch;
      this.pos += 1;
    }

    if (stopAtClosingBrace) {
      throw new IcuSyntaxError("Unclosed brace '{'", this.input, this.pos);
    }

    flushLiteral();
    return nodes;
  }

  private skipWs(): void {
    while (this.pos < this.input.length && /\s/.test(this.input[this.pos])) {
      this.pos += 1;
    }
  }

  private readUntilDelimiter(): string {
    const start = this.pos;
    while (
      this.pos < this.input.length &&
      this.input[this.pos] !== "," &&
      this.input[this.pos] !== "}" &&
      this.input[this.pos] !== "{"
    ) {
      this.pos += 1;
    }
    return this.input.slice(start, this.pos).trim();
  }

  private parseArg(depth: number): IcuNode {
    const startOffset = this.pos;
    this.pos += 1; // consume '{'
    this.skipWs();

    const name = this.readUntilDelimiter();
    if (!name || !IDENT_RE.test(name)) {
      throw new IcuSyntaxError(`Invalid placeholder name "${name}"`, this.input, startOffset);
    }

    if (this.pos >= this.input.length) {
      throw new IcuSyntaxError(`Unclosed placeholder "{${name}"`, this.input, startOffset);
    }

    if (this.input[this.pos] === "}") {
      this.pos += 1;
      return { type: "arg", name, kind: "simple" };
    }

    if (this.input[this.pos] !== ",") {
      throw new IcuSyntaxError(`Expected ',' or '}' after "${name}"`, this.input, this.pos);
    }
    this.pos += 1; // consume ','
    this.skipWs();

    const argType = this.readUntilDelimiter();
    if (!argType) {
      throw new IcuSyntaxError(`Missing format type for "${name}"`, this.input, this.pos);
    }

    if (argType === "number" || argType === "date" || argType === "time") {
      let style: string | undefined;
      if (this.input[this.pos] === ",") {
        this.pos += 1;
        this.skipWs();
        style = this.readUntilDelimiter();
      }
      if (this.input[this.pos] !== "}") {
        throw new IcuSyntaxError(`Expected '}' closing "${name}"`, this.input, this.pos);
      }
      this.pos += 1;
      return { type: "arg", name, kind: argType, ...(style ? { style } : {}) };
    }

    if (argType === "plural" || argType === "selectordinal" || argType === "select") {
      if (this.input[this.pos] !== ",") {
        throw new IcuSyntaxError(`Expected ',' after "${argType}"`, this.input, this.pos);
      }
      this.pos += 1;
      this.skipWs();

      let offset = 0;
      const isPlural = argType === "plural" || argType === "selectordinal";
      if (isPlural && this.input.slice(this.pos).startsWith("offset:")) {
        this.pos += "offset:".length;
        const numStart = this.pos;
        while (this.pos < this.input.length && /[0-9]/.test(this.input[this.pos])) {
          this.pos += 1;
        }
        const rawOffset = this.input.slice(numStart, this.pos);
        if (!rawOffset) {
          throw new IcuSyntaxError("Invalid plural offset", this.input, numStart);
        }
        offset = Number(rawOffset);
        this.skipWs();
      }

      const options = new Map<string, IcuNode[]>();
      while (this.pos < this.input.length) {
        this.skipWs();
        if (this.input[this.pos] === "}") {
          this.pos += 1;
          break;
        }
        const keyStart = this.pos;
        while (
          this.pos < this.input.length &&
          !/[\s{}]/.test(this.input[this.pos])
        ) {
          this.pos += 1;
        }
        const selector = this.input.slice(keyStart, this.pos);
        if (!selector) {
          throw new IcuSyntaxError(`Expected selector key in ${argType}`, this.input, keyStart);
        }
        if (isPlural && !VALID_PLURAL_KEYS.has(selector) && !EXACT_NUMBER_RE.test(selector)) {
          throw new IcuSyntaxError(
            `Invalid plural selector "${selector}" in ${argType}`,
            this.input,
            keyStart
          );
        }
        this.skipWs();
        if (this.input[this.pos] !== "{") {
          throw new IcuSyntaxError(
            `Expected '{' after selector "${selector}"`,
            this.input,
            this.pos
          );
        }
        this.pos += 1; // consume '{'
        const branch = this.parse(depth + 1, isPlural, true);
        if (this.input[this.pos] !== "}") {
          throw new IcuSyntaxError(
            `Unclosed branch for selector "${selector}"`,
            this.input,
            this.pos
          );
        }
        this.pos += 1; // consume branch '}'
        options.set(selector, branch);
      }

      if (!options.has("other")) {
        throw new IcuSyntaxError(
          `Missing required "other" branch in ${argType} for "${name}"`,
          this.input,
          startOffset
        );
      }

      if (isPlural) {
        return {
          type: "plural",
          name,
          ordinal: argType === "selectordinal",
          offset,
          options,
        };
      }
      return { type: "select", name, options };
    }

    throw new IcuSyntaxError(`Unsupported ICU argument type "${argType}"`, this.input, startOffset);
  }
}

export function parseIcuMessage(pattern: string): IcuNode[] {
  return new IcuParser(pattern).parse(0, false, false);
}

/**
 * Extract placeholder names and their ICU kinds from a message pattern.
 * Used by `pnpm i18n:check` to enforce placeholder parity across locales.
 */
export function extractPlaceholders(pattern: string): Map<string, IcuArgKind> {
  const ast = parseIcuMessage(pattern);
  const out = new Map<string, IcuArgKind>();

  const walk = (nodes: readonly IcuNode[]) => {
    for (const node of nodes) {
      if (node.type === "arg") {
        out.set(node.name, node.kind);
      } else if (node.type === "plural") {
        out.set(node.name, node.ordinal ? "selectordinal" : "plural");
        for (const branch of node.options.values()) {
          walk(branch);
        }
      } else if (node.type === "select") {
        out.set(node.name, "select");
        for (const branch of node.options.values()) {
          walk(branch);
        }
      }
    }
  };

  walk(ast);
  return out;
}

function getNumberFormatOptions(style?: string): Intl.NumberFormatOptions | undefined {
  if (!style) return undefined;
  if (style === "integer") return { maximumFractionDigits: 0 };
  if (style === "percent") return { style: "percent" };
  if (style === "compact" || style === "::compact-short") {
    return { notation: "compact", compactDisplay: "short" };
  }
  return undefined;
}

function getDateStyle(style?: string): "short" | "medium" | "long" | "full" {
  if (style === "short" || style === "medium" || style === "long" || style === "full") {
    return style;
  }
  return "medium";
}

export interface FormatIcuResult {
  text: string;
  missingPlaceholders: string[];
}

export function formatIcuAst(
  ast: readonly IcuNode[],
  locale: LocaleCode,
  values?: MessageValues,
  caches?: {
    numberFormats?: Map<string, Intl.NumberFormat>;
    dateFormats?: Map<string, Intl.DateTimeFormat>;
    pluralRules?: Map<string, Intl.PluralRules>;
  }
): FormatIcuResult {
  const missing: string[] = [];

  const getNumFmt = (style?: string): Intl.NumberFormat => {
    const key = `${locale}|${style ?? ""}`;
    let fmt = caches?.numberFormats?.get(key);
    if (!fmt) {
      fmt = new Intl.NumberFormat(locale, getNumberFormatOptions(style));
      caches?.numberFormats?.set(key, fmt);
    }
    return fmt;
  };

  const getDateFmt = (kind: "date" | "time", style?: string): Intl.DateTimeFormat => {
    const key = `${locale}|${kind}|${style ?? ""}`;
    let fmt = caches?.dateFormats?.get(key);
    if (!fmt) {
      const ds = getDateStyle(style);
      fmt = new Intl.DateTimeFormat(
        locale,
        kind === "date" ? { dateStyle: ds } : { timeStyle: ds }
      );
      caches?.dateFormats?.set(key, fmt);
    }
    return fmt;
  };

  const getPluralRules = (ordinal: boolean): Intl.PluralRules => {
    const type = ordinal ? "ordinal" : "cardinal";
    const key = `${locale}|${type}`;
    let pr = caches?.pluralRules?.get(key);
    if (!pr) {
      pr = new Intl.PluralRules(locale, { type });
      caches?.pluralRules?.set(key, pr);
    }
    return pr;
  };

  const render = (nodes: readonly IcuNode[], pluralValue?: number): string => {
    let out = "";
    for (const node of nodes) {
      switch (node.type) {
        case "literal":
          out += node.value;
          break;
        case "pound":
          out +=
            pluralValue !== undefined ? getNumFmt().format(pluralValue) : "#";
          break;
        case "arg": {
          const hasValue =
            values !== undefined &&
            Object.prototype.hasOwnProperty.call(values, node.name) &&
            values[node.name] !== undefined &&
            values[node.name] !== null;
          if (!hasValue) {
            missing.push(node.name);
            break;
          }
          const raw = values[node.name];
          if (node.kind === "simple") {
            out += typeof raw === "number" ? getNumFmt().format(raw) : String(raw);
          } else if (node.kind === "number") {
            const num = typeof raw === "number" ? raw : Number(raw);
            out += Number.isFinite(num) ? getNumFmt(node.style).format(num) : String(raw);
          } else if (node.kind === "date" || node.kind === "time") {
            const d = raw instanceof Date ? raw : new Date(Number(raw));
            out += Number.isFinite(d.getTime())
              ? getDateFmt(node.kind, node.style).format(d)
              : String(raw);
          }
          break;
        }
        case "plural": {
          const hasValue =
            values !== undefined &&
            Object.prototype.hasOwnProperty.call(values, node.name) &&
            values[node.name] !== undefined &&
            values[node.name] !== null;
          if (!hasValue) {
            missing.push(node.name);
            break;
          }
          const num = Number(values[node.name]);
          const exactKey = `=${num}`;
          let branch = node.options.get(exactKey);
          const adjusted = num - node.offset;
          if (!branch) {
            const category = Number.isFinite(adjusted)
              ? getPluralRules(node.ordinal).select(adjusted)
              : "other";
            branch = node.options.get(category) ?? node.options.get("other");
          }
          if (branch) {
            out += render(branch, adjusted);
          }
          break;
        }
        case "select": {
          const hasValue =
            values !== undefined &&
            Object.prototype.hasOwnProperty.call(values, node.name) &&
            values[node.name] !== undefined &&
            values[node.name] !== null;
          if (!hasValue) {
            missing.push(node.name);
            break;
          }
          const key = String(values[node.name]);
          const branch = node.options.get(key) ?? node.options.get("other");
          if (branch) {
            out += render(branch, pluralValue);
          }
          break;
        }
      }
    }
    return out;
  };

  return { text: render(ast), missingPlaceholders: missing };
}

export function formatIcuMessage(
  pattern: string,
  locale: LocaleCode,
  values?: MessageValues
): FormatIcuResult {
  const ast = parseIcuMessage(pattern);
  return formatIcuAst(ast, locale, values);
}
