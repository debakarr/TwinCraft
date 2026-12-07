/**
 * TOML front end for the structure compare: a small TOML 1.0 parser that builds
 * the same position-carrying StructureNode tree as the JSON and YAML parsers,
 * so the one diff engine (and jump-to-line) works for TOML too.
 *
 * Covers tables, arrays of tables, dotted keys, inline tables, arrays, all four
 * string forms, integers (hex/octal/binary, underscores), floats (inf/nan),
 * booleans and date-times. Date-times have no StructureNode type of their own,
 * so they become strings holding their source text. Redefining a key or table
 * is an error, as the spec requires.
 *
 * Pure and dependency-free so the headless CLI can use it.
 */
import type { StructureEntry, StructureNode, StructureParseResult } from "./parse";

const MAX_DEPTH = 512;

class TomlFailure extends Error {
  constructor(
    message: string,
    readonly line: number,
    readonly column: number
  ) {
    super(message);
  }
}

/** How a table came to exist; decides whether a later header may define it. */
type TableOrigin = "implicit" | "header" | "dotted" | "inline" | "root";

interface TTable {
  kind: "table";
  line: number;
  origin: TableOrigin;
  keys: Map<string, { keyLine: number; value: TValue }>;
}

interface TArray {
  kind: "array";
  line: number;
  /** True for arrays built from `[[header]]` sections. */
  ofTables: boolean;
  items: TValue[];
}

interface TScalar {
  kind: "scalar";
  node: StructureNode;
}

type TValue = TTable | TArray | TScalar;

const newTable = (line: number, origin: TableOrigin): TTable => ({
  kind: "table",
  line,
  origin,
  keys: new Map(),
});

const BARE_KEY = /[A-Za-z0-9_-]/;
const DATE_TIME =
  /^(\d{4}-\d{2}-\d{2}([Tt ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?([Zz]|[+-]\d{2}:\d{2})?|\d{2}:\d{2}(:\d{2}(\.\d+)?)?)/;

class Parser {
  private pos = 0;
  private line = 1;
  private lineStart = 0;

  constructor(private readonly src: string) {}

  private fail(message: string): never {
    throw new TomlFailure(message, this.line, this.pos - this.lineStart + 1);
  }

  private peek(offset = 0): string {
    return this.src[this.pos + offset] ?? "";
  }

  private advance(n = 1) {
    for (let i = 0; i < n; i++) {
      if (this.src[this.pos] === "\n") {
        this.line++;
        this.lineStart = this.pos + 1;
      }
      this.pos++;
    }
  }

  private startsWith(s: string): boolean {
    return this.src.startsWith(s, this.pos);
  }

  private skipSpaces() {
    while (this.peek() === " " || this.peek() === "\t") this.advance();
  }

  private skipComment() {
    if (this.peek() !== "#") return;
    while (this.pos < this.src.length && this.peek() !== "\n") this.advance();
  }

  /** Spaces, comments and newlines (inside arrays). */
  private skipBlank() {
    for (;;) {
      this.skipSpaces();
      this.skipComment();
      if (this.peek() === "\n") this.advance();
      else if (this.peek() === "\r" && this.peek(1) === "\n") this.advance(2);
      else return;
    }
  }

  /** After a statement: optional spaces/comment, then a newline or the end. */
  private endOfLine() {
    this.skipSpaces();
    this.skipComment();
    if (this.pos >= this.src.length) return;
    if (this.peek() === "\n") return this.advance();
    if (this.peek() === "\r" && this.peek(1) === "\n") return this.advance(2);
    this.fail(`Expected the end of the line, found "${this.peek()}"`);
  }

  parse(): TTable {
    const root = newTable(1, "root");
    let current = root;
    if (this.peek() === "﻿") this.advance();
    while (this.pos < this.src.length) {
      this.skipBlank();
      if (this.pos >= this.src.length) break;
      if (this.peek() === "[") {
        current = this.parseHeader(root);
      } else {
        this.parseKeyValue(current);
      }
      this.endOfLine();
    }
    return root;
  }

  private parseHeader(root: TTable): TTable {
    const line = this.line;
    const isArray = this.peek(1) === "[";
    this.advance(isArray ? 2 : 1);
    this.skipSpaces();
    const keys = this.parseKey();
    this.skipSpaces();
    if (isArray ? !this.startsWith("]]") : this.peek() !== "]") {
      this.fail(isArray ? 'Expected "]]" to close the array-of-tables header' : 'Expected "]" to close the table header');
    }
    this.advance(isArray ? 2 : 1);

    let table = root;
    for (let i = 0; i < keys.length - 1; i++) {
      table = this.descendForHeader(table, keys[i], line);
    }
    const last = keys[keys.length - 1];
    const existing = table.keys.get(last);
    const display = keys.join(".");
    if (isArray) {
      const fresh = newTable(line, "header");
      if (!existing) {
        table.keys.set(last, {
          keyLine: line,
          value: { kind: "array", line, ofTables: true, items: [fresh] },
        });
      } else if (existing.value.kind === "array" && existing.value.ofTables) {
        existing.value.items.push(fresh);
      } else {
        this.fail(`"${display}" is already defined and is not an array of tables`);
      }
      return fresh;
    }
    if (!existing) {
      const fresh = newTable(line, "header");
      table.keys.set(last, { keyLine: line, value: fresh });
      return fresh;
    }
    if (existing.value.kind === "table" && existing.value.origin === "implicit") {
      existing.value.origin = "header";
      return existing.value;
    }
    this.fail(`Table "${display}" is defined more than once`);
  }

  private descendForHeader(table: TTable, key: string, line: number): TTable {
    const existing = table.keys.get(key);
    if (!existing) {
      const fresh = newTable(line, "implicit");
      table.keys.set(key, { keyLine: line, value: fresh });
      return fresh;
    }
    const v = existing.value;
    if (v.kind === "table" && v.origin !== "inline") return v;
    if (v.kind === "array" && v.ofTables) {
      const last = v.items[v.items.length - 1];
      if (last?.kind === "table") return last;
    }
    this.fail(`"${key}" is not a table`);
  }

  private parseKeyValue(table: TTable, depth = 0) {
    const keyLine = this.line;
    const keys = this.parseKey();
    this.skipSpaces();
    if (this.peek() !== "=") this.fail(`Expected "=" after the key "${keys.join(".")}"`);
    this.advance();
    this.skipSpaces();
    let target = table;
    for (let i = 0; i < keys.length - 1; i++) {
      const existing = target.keys.get(keys[i]);
      if (!existing) {
        const fresh = newTable(keyLine, "dotted");
        target.keys.set(keys[i], { keyLine, value: fresh });
        target = fresh;
      } else if (existing.value.kind === "table" && (existing.value.origin === "dotted" || existing.value.origin === "implicit")) {
        target = existing.value;
      } else {
        this.fail(`Cannot add keys to "${keys.slice(0, i + 1).join(".")}" with a dotted key`);
      }
    }
    const last = keys[keys.length - 1];
    if (target.keys.has(last)) this.fail(`Key "${keys.join(".")}" is defined more than once`);
    const value = this.parseValue(depth);
    target.keys.set(last, { keyLine, value });
  }

  private parseKey(): string[] {
    const parts: string[] = [];
    for (;;) {
      this.skipSpaces();
      const ch = this.peek();
      if (ch === '"') parts.push(this.parseBasicString());
      else if (ch === "'") parts.push(this.parseLiteralString());
      else {
        const start = this.pos;
        while (BARE_KEY.test(this.peek())) this.advance();
        if (this.pos === start) this.fail(ch ? `Unexpected "${ch}" where a key was expected` : "Expected a key");
        parts.push(this.src.slice(start, this.pos));
      }
      this.skipSpaces();
      if (this.peek() !== ".") return parts;
      this.advance();
    }
  }

  private parseValue(depth: number): TValue {
    if (depth > MAX_DEPTH) this.fail("Nesting is too deep");
    const line = this.line;
    const ch = this.peek();
    const scalar = (node: StructureNode): TScalar => ({ kind: "scalar", node });
    if (ch === '"') {
      const value = this.startsWith('"""') ? this.parseMultilineBasic() : this.parseBasicString();
      return scalar({ type: "string", line, value });
    }
    if (ch === "'") {
      const value = this.startsWith("'''") ? this.parseMultilineLiteral() : this.parseLiteralString();
      return scalar({ type: "string", line, value });
    }
    if (ch === "[") return this.parseArray(depth);
    if (ch === "{") return this.parseInlineTable(depth);
    if (this.startsWith("true") && !BARE_KEY.test(this.peek(4))) {
      this.advance(4);
      return scalar({ type: "boolean", line, value: true });
    }
    if (this.startsWith("false") && !BARE_KEY.test(this.peek(5))) {
      this.advance(5);
      return scalar({ type: "boolean", line, value: false });
    }
    const rest = this.src.slice(this.pos, this.pos + 64);
    const dt = DATE_TIME.exec(rest);
    if (dt && (dt[0].length > 4 || dt[0].includes(":"))) {
      this.advance(dt[0].length);
      return scalar({ type: "string", line, value: dt[0] });
    }
    return scalar(this.parseNumber(line));
  }

  private parseNumber(line: number): StructureNode {
    const start = this.pos;
    while (/[0-9A-Za-z_+.\-]/.test(this.peek())) this.advance();
    const raw = this.src.slice(start, this.pos);
    if (!raw) this.fail(this.peek() ? `Unexpected "${this.peek()}" where a value was expected` : "Expected a value");
    const special = /^([+-])?(inf|nan)$/.exec(raw);
    if (special) {
      const v = special[2] === "inf" ? Infinity : NaN;
      return { type: "number", line, value: special[1] === "-" ? -v : v, raw };
    }
    const prefixed = /^0([xob])([0-9A-Fa-f_]+)$/.exec(raw);
    if (prefixed) {
      const digits = prefixed[2];
      if (/^_|_$|__/.test(digits)) this.fail(`Invalid number "${raw}"`);
      const radix = prefixed[1] === "x" ? 16 : prefixed[1] === "o" ? 8 : 2;
      const value = parseInt(digits.replace(/_/g, ""), radix);
      if (!Number.isFinite(value) || Number.isNaN(value)) this.fail(`Invalid number "${raw}"`);
      return { type: "number", line, value, raw };
    }
    const dec = /^[+-]?(0|[1-9](_?\d)*)(\.\d(_?\d)*)?([eE][+-]?\d(_?\d)*)?$/;
    if (!dec.test(raw)) this.fail(`Invalid value "${raw}"`);
    return { type: "number", line, value: Number(raw.replace(/_/g, "")), raw };
  }

  private parseArray(depth: number): TArray {
    const line = this.line;
    this.advance(); // [
    const items: TValue[] = [];
    for (;;) {
      this.skipBlank();
      if (this.peek() === "]") break;
      if (this.pos >= this.src.length) this.fail('Expected "]" to close the array');
      items.push(this.parseValue(depth + 1));
      this.skipBlank();
      if (this.peek() === ",") {
        this.advance();
        continue;
      }
      if (this.peek() !== "]") this.fail('Expected "," or "]" in the array');
      break;
    }
    this.advance(); // ]
    return { kind: "array", line, ofTables: false, items };
  }

  private parseInlineTable(depth: number): TTable {
    const table = newTable(this.line, "inline");
    this.advance(); // {
    this.skipSpaces();
    if (this.peek() === "}") {
      this.advance();
      return table;
    }
    for (;;) {
      this.skipSpaces();
      this.parseKeyValue(table, depth + 1);
      this.skipSpaces();
      if (this.peek() === ",") {
        this.advance();
        continue;
      }
      if (this.peek() === "}") {
        this.advance();
        return table;
      }
      this.fail('Expected "," or "}" in the inline table');
    }
  }

  private parseEscape(): string {
    this.advance(); // backslash
    const ch = this.peek();
    const simple: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\", e: "\x1b" };
    if (ch in simple) {
      this.advance();
      return simple[ch];
    }
    if (ch === "u" || ch === "U") {
      const len = ch === "u" ? 4 : 8;
      const hex = this.src.slice(this.pos + 1, this.pos + 1 + len);
      if (!new RegExp(`^[0-9A-Fa-f]{${len}}$`).test(hex)) this.fail("Invalid unicode escape");
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) this.fail("Invalid unicode escape");
      this.advance(1 + len);
      return String.fromCodePoint(cp);
    }
    this.fail(`Invalid escape "\\${ch}"`);
  }

  private parseBasicString(): string {
    this.advance(); // "
    let out = "";
    for (;;) {
      const ch = this.peek();
      if (ch === '"') {
        this.advance();
        return out;
      }
      if (ch === "" || ch === "\n") this.fail("Unterminated string");
      if (ch === "\\") out += this.parseEscape();
      else {
        out += ch;
        this.advance();
      }
    }
  }

  private parseLiteralString(): string {
    this.advance(); // '
    const start = this.pos;
    while (this.peek() !== "'") {
      if (this.peek() === "" || this.peek() === "\n") this.fail("Unterminated string");
      this.advance();
    }
    const value = this.src.slice(start, this.pos);
    this.advance();
    return value;
  }

  private skipFirstNewline() {
    if (this.peek() === "\n") this.advance();
    else if (this.peek() === "\r" && this.peek(1) === "\n") this.advance(2);
  }

  private parseMultilineBasic(): string {
    this.advance(3);
    this.skipFirstNewline();
    let out = "";
    for (;;) {
      if (this.pos >= this.src.length) this.fail("Unterminated multi-line string");
      if (this.startsWith('"""')) {
        // Up to two quotes may sit right before the closing delimiter.
        let extra = 0;
        while (extra < 2 && this.peek(3 + extra) === '"') extra++;
        out += '"'.repeat(extra);
        this.advance(3 + extra);
        return out;
      }
      const ch = this.peek();
      if (ch === "\\") {
        // Line-ending backslash trims the newline and following whitespace.
        const m = /^\\[ \t]*\r?\n/.exec(this.src.slice(this.pos, this.pos + 256));
        if (m) {
          this.advance(m[0].length);
          while (/[ \t\r\n]/.test(this.peek()) && this.peek() !== "") this.advance();
          continue;
        }
        out += this.parseEscape();
        continue;
      }
      out += ch === "\r" && this.peek(1) === "\n" ? "" : ch;
      this.advance();
    }
  }

  private parseMultilineLiteral(): string {
    this.advance(3);
    this.skipFirstNewline();
    const start = this.pos;
    for (;;) {
      if (this.pos >= this.src.length) this.fail("Unterminated multi-line string");
      if (this.startsWith("'''")) {
        let extra = 0;
        while (extra < 2 && this.peek(3 + extra) === "'") extra++;
        const value = this.src.slice(start, this.pos + extra).replace(/\r\n/g, "\n");
        this.advance(3 + extra);
        return value;
      }
      this.advance();
    }
  }
}

function toNode(value: TValue): StructureNode {
  if (value.kind === "scalar") return value.node;
  if (value.kind === "array") return { type: "array", line: value.line, items: value.items.map(toNode) };
  const entries: StructureEntry[] = [];
  for (const [key, { keyLine, value: v }] of value.keys) {
    entries.push({ key, keyLine, value: toNode(v) });
  }
  return { type: "object", line: value.line, entries };
}

export function parseTomlStructure(text: string): StructureParseResult {
  try {
    const root = new Parser(text).parse();
    return { ok: true, root: toNode(root), duplicateKeys: [] };
  } catch (err) {
    if (err instanceof TomlFailure) {
      return { ok: false, error: { message: err.message, line: err.line, column: err.column } };
    }
    if (err instanceof RangeError) {
      return { ok: false, error: { message: "Document is too deeply nested", line: 1, column: 1 } };
    }
    throw err;
  }
}
