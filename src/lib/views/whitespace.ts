/**
 * Pure whitespace tokenization and line-ending analysis for visible whitespace rendering.
 *
 * Glyphs rendered without mutating document text:
 * - Space (U+0020): `·`
 * - Tab (U+0009): `→` (preserving native tab-stop width via `\t` inside the DOM node)
 * - Non-breaking space (U+00A0): `⍽`
 * - Zero-width characters (U+200B, U+200C, U+200D, U+2060, U+FEFF): dotted outline
 * - Line endings: CRLF `␍␊`, LF `␊`, CR `␍`
 */

export type LineEndingKind = "crlf" | "lf" | "cr" | "none";
export type LineEndingSummary = "LF" | "CRLF" | "CR" | "Mixed" | "None";

export type WhitespacePieceKind = "text" | "space" | "tab" | "nbsp" | "zw";

export interface WhitespacePiece {
  kind: WhitespacePieceKind;
  text: string;
}

export interface LineEndingInfo {
  summary: LineEndingSummary;
  perLine: LineEndingKind[];
  trailingNewline: boolean;
  counts: {
    crlf: number;
    lf: number;
    cr: number;
  };
}

export function isZeroWidthCode(code: number): boolean {
  return (
    code === 0x200b || // ZERO WIDTH SPACE
    code === 0x200c || // ZERO WIDTH NON-JOINER
    code === 0x200d || // ZERO WIDTH JOINER
    code === 0x2060 || // WORD JOINER
    code === 0xfeff // ZERO WIDTH NO-BREAK SPACE / BOM
  );
}

/**
 * Fast check whether a string contains any special whitespace character that
 * needs glyph decoration when `showWhitespace` is active.
 */
export function hasRenderableWhitespace(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x20 || c === 0x09 || c === 0x00a0 || isZeroWidthCode(c)) {
      return true;
    }
  }
  return false;
}

/**
 * Split a line segment into plain text runs and individual special whitespace pieces,
 * preserving the EXACT original characters so copy/selection yields authentic text.
 */
export function tokenizeWhitespace(text: string): WhitespacePiece[] {
  if (text.length === 0) return [];
  const out: WhitespacePiece[] = [];
  let plainStart = 0;

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      out.push({ kind: "text", text: text.slice(plainStart, end) });
    }
  };

  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    let kind: WhitespacePieceKind | null = null;
    if (c === 0x20) kind = "space";
    else if (c === 0x09) kind = "tab";
    else if (c === 0x00a0) kind = "nbsp";
    else if (isZeroWidthCode(c)) kind = "zw";

    if (kind !== null) {
      flushPlain(i);
      out.push({ kind, text: text[i] });
      plainStart = i + 1;
    }
  }
  flushPlain(text.length);
  return out;
}

/**
 * Detect per-line and file-level line endings from raw (non-normalized) text.
 * Matches `toLines()` line count conventions (trailing newline terminates final line
 * without adding a phantom extra empty line).
 */
export function detectLineEndings(rawText: string): LineEndingInfo {
  if (rawText.length === 0) {
    return {
      summary: "None",
      perLine: [],
      trailingNewline: false,
      counts: { crlf: 0, lf: 0, cr: 0 },
    };
  }

  const perLine: LineEndingKind[] = [];
  let crlf = 0;
  let lf = 0;
  let cr = 0;

  let i = 0;
  const len = rawText.length;
  while (i < len) {
    let j = i;
    while (j < len) {
      const c = rawText.charCodeAt(j);
      if (c === 0x0d || c === 0x0a) break;
      j++;
    }
    if (j < len) {
      if (rawText.charCodeAt(j) === 0x0d) {
        if (j + 1 < len && rawText.charCodeAt(j + 1) === 0x0a) {
          perLine.push("crlf");
          crlf++;
          i = j + 2;
        } else {
          perLine.push("cr");
          cr++;
          i = j + 1;
        }
      } else {
        perLine.push("lf");
        lf++;
        i = j + 1;
      }
    } else {
      perLine.push("none");
      i = len;
    }
  }

  const lastCode = rawText.charCodeAt(len - 1);
  const trailingNewline = lastCode === 0x0a || lastCode === 0x0d;

  const kindsPresent = (crlf > 0 ? 1 : 0) + (lf > 0 ? 1 : 0) + (cr > 0 ? 1 : 0);
  let summary: LineEndingSummary = "None";
  if (kindsPresent > 1) summary = "Mixed";
  else if (crlf > 0) summary = "CRLF";
  else if (lf > 0) summary = "LF";
  else if (cr > 0) summary = "CR";

  return {
    summary,
    perLine,
    trailingNewline,
    counts: { crlf, lf, cr },
  };
}

export function eolGlyph(kind: LineEndingKind | undefined): string {
  switch (kind) {
    case "crlf":
      return "␍␊";
    case "lf":
      return "␊";
    case "cr":
      return "␍";
    default:
      return "";
  }
}

export function eolLabel(kind: LineEndingKind | undefined): string {
  switch (kind) {
    case "crlf":
      return "CRLF";
    case "lf":
      return "LF";
    case "cr":
      return "CR";
    default:
      return "";
  }
}
