import type { TextChange } from "@/lib/editor/types";
import { compileQuery, MAX_MATCH_COUNT } from "./compile";
import type { SearchMatch, SearchQuery, SearchSelectionRange } from "./types";

/**
 * Expand replacement template:
 * - Literal when `isRegex` is false.
 * - Single-pass `$1`..`$9`, `$&`, and `$$` expansion when `isRegex` is true
 *   (so captured groups containing `$1` are never double-expanded).
 */
export function expandReplacement(
  template: string,
  match: RegExpExecArray | string[],
  isRegex: boolean
): string {
  if (!isRegex) return template;
  let out = "";
  for (let i = 0; i < template.length; i++) {
    if (template[i] === "$" && i + 1 < template.length) {
      const next = template[i + 1];
      if (next === "$") {
        out += "$";
        i++;
        continue;
      }
      if (next === "&") {
        out += match[0] ?? "";
        i++;
        continue;
      }
      if (next >= "1" && next <= "9") {
        const groupIdx = Number(next);
        out += match[groupIdx] ?? "";
        i++;
        continue;
      }
    }
    out += template[i];
  }
  return out;
}

function minimalTextChange(oldDoc: string, newDoc: string): TextChange | null {
  if (oldDoc === newDoc) return null;
  const minLen = Math.min(oldDoc.length, newDoc.length);
  let start = 0;
  while (start < minLen && oldDoc.charCodeAt(start) === newDoc.charCodeAt(start)) {
    start++;
  }
  let oldEnd = oldDoc.length;
  let newEnd = newDoc.length;
  while (
    oldEnd > start &&
    newEnd > start &&
    oldDoc.charCodeAt(oldEnd - 1) === newDoc.charCodeAt(newEnd - 1)
  ) {
    oldEnd--;
    newEnd--;
  }
  return {
    from: start,
    to: oldEnd,
    insert: newDoc.slice(start, newEnd),
  };
}

export interface ReplaceOneResult {
  nextDoc: string;
  change: TextChange;
  replacementText: string;
}

/**
 * Compute a single undoable `TextChange` replacing one `SearchMatch` in `doc`.
 */
export function computeReplaceOne(
  doc: string,
  match: SearchMatch,
  query: SearchQuery,
  replacement: string
): ReplaceOneResult | null {
  if (match.from < 0 || match.to > doc.length || match.from > match.to) return null;

  let expanded = replacement;
  if (query.regex) {
    const compiled = compileQuery(query);
    if ("error" in compiled) return null;
    // Sticky match at match.from so lookbehinds/anchors/groups evaluate against the real doc.
    const stickyFlags = compiled.regex.flags.replace(/g/g, "") + "y";
    const sticky = new RegExp(compiled.regex.source, stickyFlags);
    sticky.lastIndex = match.from;
    const execMatch = sticky.exec(doc);
    if (!execMatch || execMatch.index !== match.from || execMatch[0].length !== match.to - match.from) {
      return null;
    }
    expanded = expandReplacement(replacement, execMatch, true);
  }

  const change: TextChange = { from: match.from, to: match.to, insert: expanded };
  const nextDoc = doc.slice(0, match.from) + expanded + doc.slice(match.to);
  return { nextDoc, change, replacementText: expanded };
}

export interface ReplaceAllResult {
  nextDoc: string;
  change: TextChange;
  count: number;
  truncated: boolean;
}

/**
 * Replace all matches in `doc` (optionally bounded to `selection`) and return
 * a single minimal `TextChange` so the entire operation is one undo transaction.
 */
export function computeReplaceAll(
  doc: string,
  query: SearchQuery,
  replacement: string,
  selection?: SearchSelectionRange,
  maxMatches: number = MAX_MATCH_COUNT
): ReplaceAllResult | null {
  if (query.text.length === 0) return null;
  const compiled = compileQuery(query);
  if ("error" in compiled) return null;

  const rangeStart = selection
    ? Math.max(0, Math.min(doc.length, Math.min(selection.from, selection.to)))
    : 0;
  const rangeEnd = selection
    ? Math.max(rangeStart, Math.min(doc.length, Math.max(selection.from, selection.to)))
    : doc.length;

  if (selection && rangeStart === rangeEnd) return null;

  const haystack = rangeStart === 0 && rangeEnd === doc.length ? doc : doc.slice(rangeStart, rangeEnd);
  const regex = new RegExp(compiled.regex.source, compiled.regex.flags);

  const parts: string[] = [];
  if (rangeStart > 0) parts.push(doc.slice(0, rangeStart));

  let cursor = 0;
  let count = 0;
  let truncated = false;
  let m: RegExpExecArray | null;

  while ((m = regex.exec(haystack)) !== null) {
    if (count >= maxMatches) {
      truncated = true;
      break;
    }
    const start = m.index;
    const end = start + m[0].length;
    if (start > cursor) {
      parts.push(haystack.slice(cursor, start));
    }
    parts.push(expandReplacement(replacement, m, query.regex));
    cursor = end;
    count++;

    if (m[0].length === 0) {
      if (regex.lastIndex >= haystack.length) break;
      const code = haystack.charCodeAt(regex.lastIndex);
      const step = code >= 0xd800 && code <= 0xdbff ? 2 : 1;
      parts.push(haystack.slice(cursor, cursor + step));
      cursor += step;
      regex.lastIndex = cursor;
    }
  }

  if (count === 0) return null;

  if (cursor < haystack.length) {
    parts.push(haystack.slice(cursor));
  }
  if (rangeEnd < doc.length) {
    parts.push(doc.slice(rangeEnd));
  }

  const nextDoc = parts.join("");
  const change = minimalTextChange(doc, nextDoc);
  if (!change) return null;

  return { nextDoc, change, count, truncated };
}
