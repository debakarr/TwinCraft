import { computeSearchLineStarts } from "./execute";

export interface ParsedGoTo {
  line: number; // 1-based
  column?: number; // 1-based
}

export interface ResolvedGoTo {
  line: number; // 1-based, clamped
  column: number; // 1-based, clamped to line length + 1 (or 1 on empty line)
  offset: number; // 0-based document offset
  lineText: string;
  totalLines: number;
}

/**
 * Parse go-to input accepting `123`, `123:45`, `L123`, `L123:45`, `123,45`, `L123,45`.
 * Both line and column are 1-based positive integers.
 */
export function parseGoToInput(raw: string): ParsedGoTo | { error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { error: "Enter a line number (e.g. 42, 42:10, L42, or 42,10)." };
  }

  const match = /^[lL]?(\d+)(?:\s*[:,]\s*(\d+))?$/.exec(trimmed);
  if (!match) {
    return { error: `Invalid location "${trimmed}". Use formats like 123, 123:45, L123, or 123,45.` };
  }

  const line = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(line) || line < 1) {
    return { error: "Line number must be 1 or greater." };
  }

  if (match[2] !== undefined) {
    const column = Number.parseInt(match[2], 10);
    if (!Number.isSafeInteger(column) || column < 1) {
      return { error: "Column number must be 1 or greater." };
    }
    return { line, column };
  }

  return { line };
}

/**
 * Resolve a parsed go-to location against `doc`, clamping line to `[1, totalLines]`
 * and 1-based column to `[1, lineLength + 1]` (or `[1, 1]` on an empty line).
 */
export function resolveGoToTarget(doc: string, target: ParsedGoTo): ResolvedGoTo {
  const starts = computeSearchLineStarts(doc);
  // Ignore trailing empty line created solely by final '\n' when counting logical lines,
  // unless the document itself is empty.
  const logicalLines =
    doc.length > 0 && doc.endsWith("\n") && starts.length > 1
      ? starts.length - 1
      : starts.length;
  const totalLines = Math.max(1, logicalLines);
  const clampedLine = Math.max(1, Math.min(totalLines, target.line));

  const idx = clampedLine - 1;
  const from = starts[idx];
  let to = idx + 1 < starts.length ? starts[idx + 1] - 1 : doc.length;
  if (to > from && doc.charCodeAt(to - 1) === 13 /* '\r' */) {
    to -= 1;
  }

  const lineText = doc.slice(from, to);
  const maxCol = Math.max(1, lineText.length + 1);
  const clampedCol = target.column !== undefined ? Math.max(1, Math.min(maxCol, target.column)) : 1;
  const offset = from + (clampedCol - 1);

  return {
    line: clampedLine,
    column: clampedCol,
    offset,
    lineText,
    totalLines,
  };
}
