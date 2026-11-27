/**
 * Safe rich-text message parser for controlled placeholder tags
 * (e.g. "New <accent>Comparison</accent>" or "Read <link>documentation</link>").
 *
 * Never parses arbitrary HTML or attributes; unknown or malformed tags are
 * treated as literal text.
 */

import { ALLOWED_RICH_TEXT_TAGS } from "./icu";
import type { RichTextSegment } from "./types";

const TAG_PAIR_RE = /<([a-zA-Z][a-zA-Z0-9_-]*)>([\s\S]*?)<\/\1>/g;

export function parseRichText(message: string): RichTextSegment[] {
  const segments: RichTextSegment[] = [];
  let lastIndex = 0;

  TAG_PAIR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TAG_PAIR_RE.exec(message)) !== null) {
    const tag = match[1];
    if (!ALLOWED_RICH_TEXT_TAGS.has(tag)) {
      continue;
    }
    if (match.index > lastIndex) {
      segments.push({ type: "text", text: message.slice(lastIndex, match.index) });
    }
    segments.push({ type: "tag", tag, text: match[2] });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < message.length) {
    segments.push({ type: "text", text: message.slice(lastIndex) });
  }

  return segments;
}
