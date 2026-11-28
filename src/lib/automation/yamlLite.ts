/**
 * Minimal, zero-dependency, safe YAML-subset parser for TwinCraft automation recipes (#27).
 *
 * Supports:
 * - Block mappings (`key: value`, nested indented mappings)
 * - Block sequences (`- item`, `- key: val`)
 * - Flow arrays (`[a, b, "c"]`) and flow objects (`{a: 1, b: true}`)
 * - Quoted strings (`"..."`, `'...'`), numbers, booleans (`true`/`false`), `null`/`~`, `#` comments
 *
 * Security invariants:
 * - Rejects YAML tags (`!`, `!!`), anchors (`&`), aliases (`*`), and merge keys (`<<`)
 *   to avoid billion-laughs / custom-type gadgets.
 * - Bounded input size, line count, and nesting depth.
 */

export const MAX_YAML_LINES = 5_000;
const MAX_YAML_DEPTH = 24;

export class YamlParseError extends SyntaxError {
  readonly line: number;

  constructor(message: string, line: number) {
    super(`YAML error at line ${line}: ${message}`);
    this.name = "YamlParseError";
    this.line = line;
  }
}

interface ParsedLine {
  lineNo: number;
  indent: number;
  text: string;
}

function stripInlineComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inDouble) {
      if (ch === "\\" && i + 1 < raw.length) {
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'" && raw[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function splitKeyValue(text: string, lineNo: number): { key: string; rest: string } | null {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inDouble) {
      if (ch === "\\" && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'" && text[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === ":" && (i + 1 === text.length || /\s/.test(text[i + 1]))) {
      const rawKey = text.slice(0, i).trim();
      const key = unquoteKey(rawKey, lineNo);
      const rest = text.slice(i + 1).trim();
      return { key, rest };
    }
  }
  return null;
}

function unquoteKey(raw: string, lineNo: number): string {
  if (!raw) throw new YamlParseError("Empty mapping key.", lineNo);
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return parseScalar(raw, lineNo) as string;
  }
  return raw;
}

function rejectDangerousTokens(raw: string, lineNo: number): void {
  const trimmed = raw.trimStart();
  if (trimmed.startsWith("!") || trimmed.startsWith("&") || trimmed.startsWith("*")) {
    throw new YamlParseError("YAML tags, anchors, and aliases are not supported for safety.", lineNo);
  }
}

function parseFlowSequence(raw: string, lineNo: number, depth: number): unknown[] {
  if (depth > MAX_YAML_DEPTH) throw new YamlParseError("Maximum nesting depth exceeded.", lineNo);
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  const items = splitTopLevelComma(inner, lineNo);
  return items.map((item) => parseFlowValue(item.trim(), lineNo, depth + 1));
}

function parseFlowMapping(raw: string, lineNo: number, depth: number): Record<string, unknown> {
  if (depth > MAX_YAML_DEPTH) throw new YamlParseError("Maximum nesting depth exceeded.", lineNo);
  const inner = raw.slice(1, -1).trim();
  if (!inner) return {};
  const parts = splitTopLevelComma(inner, lineNo);
  const out: Record<string, unknown> = {};
  for (const part of parts) {
    const kv = splitKeyValue(part.trim(), lineNo);
    if (!kv) throw new YamlParseError(`Invalid flow mapping entry "${part}".`, lineNo);
    if (kv.key === "__proto__" || kv.key === "constructor" || kv.key === "prototype") {
      throw new YamlParseError(`Disallowed key "${kv.key}".`, lineNo);
    }
    out[kv.key] = parseFlowValue(kv.rest, lineNo, depth + 1);
  }
  return out;
}

function splitTopLevelComma(text: string, lineNo: number): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inDouble) {
      if (ch === "\\" && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'" && text[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (depth !== 0 || inSingle || inDouble) {
    throw new YamlParseError("Unclosed bracket or quote in flow collection.", lineNo);
  }
  parts.push(text.slice(start));
  return parts;
}

function parseFlowValue(raw: string, lineNo: number, depth: number): unknown {
  rejectDangerousTokens(raw, lineNo);
  if (raw.startsWith("[") && raw.endsWith("]")) {
    return parseFlowSequence(raw, lineNo, depth);
  }
  if (raw.startsWith("{") && raw.endsWith("}")) {
    return parseFlowMapping(raw, lineNo, depth);
  }
  return parseScalar(raw, lineNo);
}

function parseScalar(raw: string, lineNo: number): unknown {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;

  if (trimmed.startsWith('"')) {
    if (!trimmed.endsWith('"') || trimmed.length < 2) {
      throw new YamlParseError("Unterminated double-quoted string.", lineNo);
    }
    try {
      return JSON.parse(trimmed);
    } catch {
      throw new YamlParseError(`Invalid double-quoted string ${trimmed}.`, lineNo);
    }
  }

  if (trimmed.startsWith("'")) {
    if (!trimmed.endsWith("'") || trimmed.length < 2) {
      throw new YamlParseError("Unterminated single-quoted string.", lineNo);
    }
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }

  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n)) return n;
  }

  return trimmed;
}

export function parseYamlSubset(input: string): unknown {
  const rawLines = input.replace(/\r\n?/g, "\n").split("\n");
  if (rawLines.length > MAX_YAML_LINES) {
    throw new YamlParseError(`YAML exceeds maximum line limit (${MAX_YAML_LINES}).`, MAX_YAML_LINES);
  }

  const lines: ParsedLine[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const cleaned = stripInlineComment(rawLines[i]);
    if (!cleaned.trim()) continue;
    if (cleaned.trim() === "---" || cleaned.trim() === "...") continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    if (cleaned.slice(0, indent).includes("\t")) {
      throw new YamlParseError("Tabs are not allowed for YAML indentation.", i + 1);
    }
    const text = cleaned.slice(indent);
    rejectDangerousTokens(text, i + 1);
    lines.push({ lineNo: i + 1, indent, text });
  }

  if (lines.length === 0) return {};

  let idx = 0;

  const parseBlock = (minIndent: number, depth: number): unknown => {
    if (depth > MAX_YAML_DEPTH) {
      throw new YamlParseError("Maximum YAML nesting depth exceeded.", lines[idx]?.lineNo ?? 1);
    }
    const first = lines[idx];
    if (!first) return null;
    if (first.text === "-" || first.text.startsWith("- ")) {
      return parseSequence(first.indent, depth);
    }
    return parseMapping(minIndent, depth);
  };

  const parseSequence = (seqIndent: number, depth: number): unknown[] => {
    const arr: unknown[] = [];
    while (idx < lines.length) {
      const line = lines[idx];
      if (line.indent < seqIndent) break;
      if (line.indent > seqIndent) {
        throw new YamlParseError("Unexpected indentation inside sequence.", line.lineNo);
      }
      if (line.text !== "-" && !line.text.startsWith("- ")) break;

      const afterDash = line.text === "-" ? "" : line.text.slice(2).trim();
      idx += 1;

      if (!afterDash) {
        if (idx < lines.length && lines[idx].indent > seqIndent) {
          arr.push(parseBlock(lines[idx].indent, depth + 1));
        } else {
          arr.push(null);
        }
        continue;
      }

      // Check for `- key: value` (inline object item in sequence)
      const kv = splitKeyValue(afterDash, line.lineNo);
      if (kv) {
        if (kv.key === "__proto__" || kv.key === "constructor" || kv.key === "prototype") {
          throw new YamlParseError(`Disallowed key "${kv.key}".`, line.lineNo);
        }
        const itemIndent = seqIndent + 2;
        const obj: Record<string, unknown> = {};
        if (kv.rest) {
          obj[kv.key] = parseFlowValue(kv.rest, line.lineNo, depth + 1);
        } else if (idx < lines.length && lines[idx].indent > itemIndent) {
          obj[kv.key] = parseBlock(lines[idx].indent, depth + 1);
        } else {
          obj[kv.key] = null;
        }
        // Parse remaining keys aligned at `itemIndent`
        while (idx < lines.length && lines[idx].indent >= itemIndent) {
          const next = lines[idx];
          if (next.indent > itemIndent) {
            throw new YamlParseError("Unexpected indentation in sequence object.", next.lineNo);
          }
          if (next.text === "-" || next.text.startsWith("- ")) break;
          const nextKv = splitKeyValue(next.text, next.lineNo);
          if (!nextKv) {
            throw new YamlParseError(`Expected key: value at "${next.text}".`, next.lineNo);
          }
          if (nextKv.key === "__proto__" || nextKv.key === "constructor" || nextKv.key === "prototype") {
            throw new YamlParseError(`Disallowed key "${nextKv.key}".`, next.lineNo);
          }
          idx += 1;
          if (nextKv.rest) {
            obj[nextKv.key] = parseFlowValue(nextKv.rest, next.lineNo, depth + 1);
          } else if (idx < lines.length && lines[idx].indent > itemIndent) {
            obj[nextKv.key] = parseBlock(lines[idx].indent, depth + 1);
          } else {
            obj[nextKv.key] = null;
          }
        }
        arr.push(obj);
        continue;
      }

      arr.push(parseFlowValue(afterDash, line.lineNo, depth + 1));
    }
    return arr;
  };

  const parseMapping = (mapIndent: number, depth: number): Record<string, unknown> => {
    const obj: Record<string, unknown> = {};
    while (idx < lines.length) {
      const line = lines[idx];
      if (line.indent < mapIndent) break;
      if (line.indent > mapIndent) {
        throw new YamlParseError("Unexpected indentation inside mapping.", line.lineNo);
      }
      if (line.text === "-" || line.text.startsWith("- ")) break;
      const kv = splitKeyValue(line.text, line.lineNo);
      if (!kv) {
        throw new YamlParseError(`Expected key: value at "${line.text}".`, line.lineNo);
      }
      if (kv.key === "__proto__" || kv.key === "constructor" || kv.key === "prototype") {
        throw new YamlParseError(`Disallowed key "${kv.key}".`, line.lineNo);
      }
      if (kv.key === "<<") {
        throw new YamlParseError("YAML merge keys ('<<') are not supported.", line.lineNo);
      }
      idx += 1;
      if (kv.rest) {
        obj[kv.key] = parseFlowValue(kv.rest, line.lineNo, depth + 1);
      } else if (idx < lines.length && lines[idx].indent > mapIndent) {
        obj[kv.key] = parseBlock(lines[idx].indent, depth + 1);
      } else if (idx < lines.length && lines[idx].indent === mapIndent && (lines[idx].text === "-" || lines[idx].text.startsWith("- "))) {
        // YAML allows sequences under a mapping key at the same indent level
        obj[kv.key] = parseSequence(lines[idx].indent, depth + 1);
      } else {
        obj[kv.key] = null;
      }
    }
    return obj;
  };

  return parseBlock(lines[0].indent, 1);
}
