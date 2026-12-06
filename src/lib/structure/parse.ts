/**
 * Position-tracking JSON / JSONC parser for the structure compare.
 *
 * `JSON.parse` loses source positions, which the structure panel needs to jump
 * from a changed path to the line it lives on. This parser keeps the 1-based
 * line of every value and object key. JSONC extras (line and block comments,
 * trailing commas) are accepted only when `allowComments` is set, so a strict
 * `.json` file with a stray comment reports a truthful syntax error.
 */

export type StructureNode =
  | { type: "object"; line: number; entries: StructureEntry[] }
  | { type: "array"; line: number; items: StructureNode[] }
  | { type: "string"; line: number; value: string }
  | { type: "number"; line: number; value: number; raw: string }
  | { type: "boolean"; line: number; value: boolean }
  | { type: "null"; line: number };

export interface StructureEntry {
  key: string;
  keyLine: number;
  value: StructureNode;
}

export interface StructureParseError {
  message: string;
  line: number;
  column: number;
}

export type StructureParseResult =
  | { ok: true; root: StructureNode; duplicateKeys: string[] }
  | { ok: false; error: StructureParseError };

export interface StructureParseOptions {
  /** Accept `//` and block comments plus trailing commas (JSONC). */
  allowComments?: boolean;
  /** Maximum nesting depth before giving up (guards against stack overflow). */
  maxDepth?: number;
}

class ParseFailure extends Error {
  constructor(
    message: string,
    readonly line: number,
    readonly column: number
  ) {
    super(message);
  }
}

const ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

export function parseStructure(
  text: string,
  options: StructureParseOptions = {}
): StructureParseResult {
  const allowComments = options.allowComments ?? false;
  const maxDepth = options.maxDepth ?? 512;
  let pos = 0;
  let line = 1;
  let lineStart = 0;
  const duplicateKeys: string[] = [];

  // Skip a UTF-8 BOM so files saved by Windows editors still parse.
  if (text.charCodeAt(0) === 0xfeff) pos = 1;

  const fail = (message: string): never => {
    throw new ParseFailure(message, line, pos - lineStart + 1);
  };

  const skipWhitespace = () => {
    while (pos < text.length) {
      const ch = text[pos];
      if (ch === "\n") {
        pos++;
        line++;
        lineStart = pos;
      } else if (ch === " " || ch === "\t" || ch === "\r") {
        pos++;
      } else if (ch === "/" && allowComments && text[pos + 1] === "/") {
        while (pos < text.length && text[pos] !== "\n") pos++;
      } else if (ch === "/" && allowComments && text[pos + 1] === "*") {
        pos += 2;
        while (pos < text.length && !(text[pos] === "*" && text[pos + 1] === "/")) {
          if (text[pos] === "\n") {
            line++;
            lineStart = pos + 1;
          }
          pos++;
        }
        if (pos >= text.length) fail("Unterminated block comment");
        pos += 2;
      } else if (ch === "/" && (text[pos + 1] === "/" || text[pos + 1] === "*")) {
        fail("Comments are not allowed in strict JSON");
      } else {
        break;
      }
    }
  };

  const parseString = (): string => {
    // Caller guarantees text[pos] === '"'.
    pos++;
    let out = "";
    let chunkStart = pos;
    while (true) {
      if (pos >= text.length) fail("Unterminated string");
      const ch = text[pos];
      if (ch === '"') {
        out += text.slice(chunkStart, pos);
        pos++;
        return out;
      }
      if (ch === "\n") fail("Unterminated string");
      if (ch === "\\") {
        out += text.slice(chunkStart, pos);
        const esc = text[pos + 1];
        if (esc === "u") {
          const hex = text.slice(pos + 2, pos + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("Invalid unicode escape");
          out += String.fromCharCode(parseInt(hex, 16));
          pos += 6;
        } else if (esc !== undefined && esc in ESCAPES) {
          out += ESCAPES[esc];
          pos += 2;
        } else {
          fail(`Invalid escape sequence \\${esc ?? ""}`);
        }
        chunkStart = pos;
        continue;
      }
      if (ch.charCodeAt(0) < 0x20) fail("Control character in string");
      pos++;
    }
  };

  const parseNumber = (): StructureNode => {
    const start = pos;
    const startLine = line;
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(pos, pos + 400));
    if (!match) fail("Invalid number");
    const raw = match![0];
    pos += raw.length;
    if (/[0-9A-Za-z_.]/.test(text[pos] ?? "")) {
      pos = start;
      fail("Invalid number");
    }
    return { type: "number", line: startLine, value: Number(raw), raw };
  };

  const parseValue = (depth: number): StructureNode => {
    if (depth > maxDepth) fail(`Nesting deeper than ${maxDepth} levels`);
    skipWhitespace();
    if (pos >= text.length) fail("Unexpected end of input");
    const ch = text[pos];
    const startLine = line;
    if (ch === "{") {
      pos++;
      const entries: StructureEntry[] = [];
      const seen = new Set<string>();
      skipWhitespace();
      if (text[pos] === "}") {
        pos++;
        return { type: "object", line: startLine, entries };
      }
      while (true) {
        skipWhitespace();
        if (allowComments && text[pos] === "}" && entries.length > 0) {
          pos++;
          break;
        }
        if (text[pos] !== '"') fail("Expected a quoted property name");
        const keyLine = line;
        const key = parseString();
        skipWhitespace();
        if (text[pos] !== ":") fail("Expected ':' after property name");
        pos++;
        const value = parseValue(depth + 1);
        if (seen.has(key)) {
          duplicateKeys.push(key);
          // Last one wins, matching JSON.parse.
          const idx = entries.findIndex((e) => e.key === key);
          entries.splice(idx, 1);
        }
        seen.add(key);
        entries.push({ key, keyLine, value });
        skipWhitespace();
        if (text[pos] === ",") {
          pos++;
          continue;
        }
        if (text[pos] === "}") {
          pos++;
          break;
        }
        fail("Expected ',' or '}' in object");
      }
      return { type: "object", line: startLine, entries };
    }
    if (ch === "[") {
      pos++;
      const items: StructureNode[] = [];
      skipWhitespace();
      if (text[pos] === "]") {
        pos++;
        return { type: "array", line: startLine, items };
      }
      while (true) {
        skipWhitespace();
        if (allowComments && text[pos] === "]" && items.length > 0) {
          pos++;
          break;
        }
        items.push(parseValue(depth + 1));
        skipWhitespace();
        if (text[pos] === ",") {
          pos++;
          continue;
        }
        if (text[pos] === "]") {
          pos++;
          break;
        }
        fail("Expected ',' or ']' in array");
      }
      return { type: "array", line: startLine, items };
    }
    if (ch === '"') return { type: "string", line: startLine, value: parseString() };
    if (ch === "-" || (ch >= "0" && ch <= "9")) return parseNumber();
    if (text.startsWith("true", pos)) {
      pos += 4;
      return { type: "boolean", line: startLine, value: true };
    }
    if (text.startsWith("false", pos)) {
      pos += 5;
      return { type: "boolean", line: startLine, value: false };
    }
    if (text.startsWith("null", pos)) {
      pos += 4;
      return { type: "null", line: startLine };
    }
    return fail(`Unexpected character '${ch}'`);
  };

  try {
    const root = parseValue(0);
    skipWhitespace();
    if (pos < text.length) fail("Unexpected content after the top-level value");
    return { ok: true, root, duplicateKeys };
  } catch (err) {
    if (err instanceof ParseFailure) {
      return { ok: false, error: { message: err.message, line: err.line, column: err.column } };
    }
    throw err;
  }
}
