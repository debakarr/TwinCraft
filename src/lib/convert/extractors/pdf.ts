/**
 * Lazy-loaded, pure worker-safe PDF text extractor (issue #17).
 *
 * Security & constraints:
 * - Zero network access (never fetches external fonts, images, or URIs).
 * - Never executes PDF JavaScript actions or renders page content.
 * - Rejects encrypted / password-protected PDFs (`/Encrypt`) with a clear error.
 * - Reports "No extractable text" for image-only / scanned PDFs.
 * - Extracts uncompressed and `/FlateDecode` content streams with bounded
 *   decompression limits, `/ToUnicode` CMap decoding (`beginbfchar`/`beginbfrange`),
 *   and reading-order line/block reconstruction from `BT...ET` text operators.
 *
 * Designed behind the pluggable `TextExtractor` interface so a richer parser
 * (e.g., `pdfjs-dist` or an external `pdftotext` converter) can be swapped in
 * without changing any caller.
 */
import { bytesToStream, readStreamBytes } from "@/lib/fs/streams";
import { createInflateRawTransform, pipeDecompressStream } from "@/lib/fs/archive/codec";
import {
  ConversionError,
  EXTRACTION_LIMITS,
  checkExtractionAborted,
  clampExtractedText,
  type ExtractInput,
  type ExtractResult,
  type ExtractedBlock,
  type TextExtractorImpl,
} from "../types";

const MAX_STREAM_DECOMPRESSED = 32 * 1024 * 1024;
const MAX_PDF_RATIO = 100;

async function decompressFlateStream(
  raw: Uint8Array,
  signal?: AbortSignal,
  path?: string
): Promise<Uint8Array> {
  checkExtractionAborted(signal, path);
  // Trim leading/trailing CRLF/LF around stream payload
  let start = 0;
  let end = raw.byteLength;
  while (end > start && (raw[end - 1] === 0x0a || raw[end - 1] === 0x0d)) end--;
  const payload = raw.subarray(start, end);
  if (payload.byteLength === 0) return new Uint8Array(0);

  const maxAllowed = Math.min(
    MAX_STREAM_DECOMPRESSED,
    Math.max(1024 * 1024, payload.byteLength * MAX_PDF_RATIO)
  );

  // Try standard zlib (`deflate`) via Web Streams first
  if (typeof DecompressionStream !== "undefined") {
    try {
      const ds = new DecompressionStream("deflate") as unknown as TransformStream<
        Uint8Array,
        Uint8Array
      >;
      const out = await readStreamBytes(
        pipeDecompressStream(bytesToStream(payload, { signal }), ds, signal),
        { maxBytes: maxAllowed + 1, signal }
      );
      if (out.byteLength > maxAllowed) {
        throw new ConversionError("SIZE_LIMIT", "PDF FlateDecode stream exceeded decompression limit.", {
          path,
        });
      }
      return out;
    } catch (err) {
      if (err instanceof ConversionError) throw err;
      // Fall through to raw-deflate fallback (strip 2-byte zlib header if present)
    }
  }

  // Fallback: strip 2-byte zlib header (CMF/FLG) and use archive's raw inflate transform
  const rawStart =
    payload.byteLength >= 2 && (payload[0] & 0x0f) === 8 && ((payload[0] << 8) | payload[1]) % 31 === 0
      ? 2
      : 0;
  const rawPayload = payload.subarray(rawStart);
  const inflate = createInflateRawTransform(maxAllowed);
  const out = await readStreamBytes(
    pipeDecompressStream(bytesToStream(rawPayload, { signal }), inflate, signal),
    { maxBytes: maxAllowed + 1, signal }
  );
  if (out.byteLength > maxAllowed) {
    throw new ConversionError("SIZE_LIMIT", "PDF FlateDecode stream exceeded decompression limit.", {
      path,
    });
  }
  return out;
}

/** Decode a PDF literal string `(...)` with standard escape sequences. */
function decodePdfLiteralString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i++;
    if (i >= raw.length) break;
    const esc = raw[i];
    if (esc === "n") out += "\n";
    else if (esc === "r") out += "\r";
    else if (esc === "t") out += "\t";
    else if (esc === "b") out += "\b";
    else if (esc === "f") out += "\f";
    else if (esc === "(" || esc === ")" || esc === "\\") out += esc;
    else if (esc === "\r") {
      if (raw[i + 1] === "\n") i++;
    } else if (esc === "\n") {
      // Line continuation
    } else if (esc >= "0" && esc <= "7") {
      let oct = esc;
      if (raw[i + 1] >= "0" && raw[i + 1] <= "7") oct += raw[++i];
      if (raw[i + 1] >= "0" && raw[i + 1] <= "7") oct += raw[++i];
      out += String.fromCharCode(Number.parseInt(oct, 8) & 0xff);
    } else {
      out += esc;
    }
  }
  return out;
}

/** Decode a PDF hex string `<...>` using an optional ToUnicode CMap or UTF-16BE / Latin-1. */
function decodePdfHexString(hexRaw: string, cmap: Map<number, string>): string {
  const cleaned = hexRaw.replace(/\s+/g, "");
  const padded = cleaned.length % 2 === 1 ? `${cleaned}0` : cleaned;
  const bytes: number[] = [];
  for (let i = 0; i < padded.length; i += 2) {
    const v = Number.parseInt(padded.slice(i, i + 2), 16);
    if (Number.isFinite(v)) bytes.push(v);
  }
  if (bytes.length === 0) return "";

  // UTF-16BE BOM inside PDF string
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    }
    return out;
  }

  // Try 2-byte then 1-byte CMap lookup
  if (cmap.size > 0) {
    if (bytes.length >= 2 && bytes.length % 2 === 0) {
      let mapped = "";
      let hits = 0;
      for (let i = 0; i < bytes.length; i += 2) {
        const code = (bytes[i] << 8) | bytes[i + 1];
        const ch = cmap.get(code);
        if (ch !== undefined) {
          mapped += ch;
          hits++;
        } else {
          mapped += String.fromCharCode(code);
        }
      }
      if (hits > 0) return mapped;
    }
    let mapped1 = "";
    let hits1 = 0;
    for (const b of bytes) {
      const ch = cmap.get(b);
      if (ch !== undefined) {
        mapped1 += ch;
        hits1++;
      } else {
        mapped1 += String.fromCharCode(b);
      }
    }
    if (hits1 > 0) return mapped1;
  }

  return bytes.map((b) => String.fromCharCode(b)).join("");
}

function parseToUnicodeCMap(text: string, target: Map<number, string>): void {
  const decodeUnicodeHex = (hex: string): string => {
    const clean = hex.replace(/\s+/g, "");
    let out = "";
    for (let i = 0; i + 3 < clean.length; i += 4) {
      const cu = Number.parseInt(clean.slice(i, i + 4), 16);
      if (Number.isFinite(cu)) out += String.fromCharCode(cu);
    }
    if (out.length === 0 && clean.length >= 2) {
      const cu = Number.parseInt(clean, 16);
      if (Number.isFinite(cu)) out = String.fromCharCode(cu);
    }
    return out;
  };

  // beginbfchar ... endbfchar
  const bfCharRe = /beginbfchar\s*([\s\S]*?)endbfchar/g;
  let m: RegExpExecArray | null;
  while ((m = bfCharRe.exec(text)) !== null) {
    const pairRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let pm: RegExpExecArray | null;
    while ((pm = pairRe.exec(m[1])) !== null) {
      const src = Number.parseInt(pm[1], 16);
      const dst = decodeUnicodeHex(pm[2]);
      if (Number.isFinite(src) && dst) target.set(src, dst);
    }
  }

  // beginbfrange ... endbfrange
  const bfRangeRe = /beginbfrange\s*([\s\S]*?)endbfrange/g;
  while ((m = bfRangeRe.exec(text)) !== null) {
    const rangeRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let rm: RegExpExecArray | null;
    while ((rm = rangeRe.exec(m[1])) !== null) {
      const start = Number.parseInt(rm[1], 16);
      const end = Number.parseInt(rm[2], 16);
      const dstStart = Number.parseInt(rm[3], 16);
      if (Number.isFinite(start) && Number.isFinite(end) && Number.isFinite(dstStart) && end - start <= 1024) {
        for (let code = start; code <= end; code++) {
          target.set(code, String.fromCodePoint(dstStart + (code - start)));
        }
      }
    }
  }
}

interface PositionedLine {
  y: number;
  x: number;
  text: string;
}

/** Extract text runs and approximate layout coordinates from a PDF content stream. */
function extractTextFromContentStream(
  content: string,
  cmap: Map<number, string>
): PositionedLine[] {
  const lines: PositionedLine[] = [];
  const btRe = /\bBT\b([\s\S]*?)\bET\b/g;
  let btMatch: RegExpExecArray | null;

  while ((btMatch = btRe.exec(content)) !== null) {
    const block = btMatch[1];
    let curX = 0;
    let curY = 0;
    let curLine = "";
    let lineX = 0;
    let lineY = 0;
    let hasTextOnLine = false;

    const flushLine = () => {
      const trimmed = curLine.trimEnd();
      if (trimmed.length > 0) {
        lines.push({ x: lineX, y: lineY, text: trimmed });
      }
      curLine = "";
      hasTextOnLine = false;
    };

    const appendText = (s: string) => {
      if (!s) return;
      if (!hasTextOnLine) {
        lineX = curX;
        lineY = curY;
        hasTextOnLine = true;
      }
      curLine += s;
    };

    // Tokenize the BT..ET block sequentially
    let i = 0;
    const len = block.length;
    const operands: Array<{ kind: "str" | "hex" | "num" | "arr"; value: unknown }> = [];

    const readLiteral = (): string => {
      i++; // skip '('
      let depth = 1;
      let raw = "";
      while (i < len && depth > 0) {
        const ch = block[i];
        if (ch === "\\" && i + 1 < len) {
          raw += ch + block[i + 1];
          i += 2;
          continue;
        }
        if (ch === "(") depth++;
        else if (ch === ")") {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
        raw += ch;
        i++;
      }
      return decodePdfLiteralString(raw);
    };

    const readHex = (): string => {
      i++; // skip '<'
      const start = i;
      while (i < len && block[i] !== ">") i++;
      const hex = block.slice(start, i);
      if (i < len && block[i] === ">") i++;
      return decodePdfHexString(hex, cmap);
    };

    const readArray = (): Array<{ kind: "str" | "hex" | "num"; value: unknown }> => {
      i++; // skip '['
      const items: Array<{ kind: "str" | "hex" | "num"; value: unknown }> = [];
      while (i < len) {
        while (i < len && /\s/.test(block[i])) i++;
        if (i >= len) break;
        const ch = block[i];
        if (ch === "]") {
          i++;
          break;
        }
        if (ch === "(") {
          items.push({ kind: "str", value: readLiteral() });
        } else if (ch === "<" && block[i + 1] !== "<") {
          items.push({ kind: "hex", value: readHex() });
        } else {
          const start = i;
          while (i < len && !/[\s[\]()<>]/.test(block[i])) i++;
          const tok = block.slice(start, i);
          const n = Number(tok);
          if (Number.isFinite(n)) items.push({ kind: "num", value: n });
        }
      }
      return items;
    };

    while (i < len) {
      const ch = block[i];
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      if (ch === "%") {
        while (i < len && block[i] !== "\n" && block[i] !== "\r") i++;
        continue;
      }
      if (ch === "(") {
        operands.push({ kind: "str", value: readLiteral() });
        continue;
      }
      if (ch === "<") {
        if (block[i + 1] === "<") {
          i += 2;
          continue;
        }
        operands.push({ kind: "hex", value: readHex() });
        continue;
      }
      if (ch === "[") {
        operands.push({ kind: "arr", value: readArray() });
        continue;
      }
      if (ch === "/" || ch === ">") {
        // Name or dict close — skip token
        i++;
        while (i < len && !/[\s[\]()<>/]/.test(block[i])) i++;
        continue;
      }

      const start = i;
      while (i < len && !/[\s[\]()<>/%]/.test(block[i])) i++;
      const tok = block.slice(start, i);
      if (!tok) {
        i++;
        continue;
      }

      const num = Number(tok);
      if (tok !== "" && !Number.isNaN(num) && /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(tok)) {
        operands.push({ kind: "num", value: num });
        continue;
      }

      // Operator!
      if (tok === "Tj") {
        const op = operands[operands.length - 1];
        if (op && (op.kind === "str" || op.kind === "hex")) {
          appendText(String(op.value));
        }
      } else if (tok === "TJ") {
        const op = operands[operands.length - 1];
        if (op && op.kind === "arr") {
          const items = op.value as Array<{ kind: "str" | "hex" | "num"; value: unknown }>;
          for (const item of items) {
            if (item.kind === "str" || item.kind === "hex") {
              appendText(String(item.value));
            } else if (item.kind === "num" && (item.value as number) < -180) {
              appendText(" ");
            }
          }
        }
      } else if (tok === "'" || tok === '"') {
        flushLine();
        const op = operands[operands.length - 1];
        if (op && (op.kind === "str" || op.kind === "hex")) {
          appendText(String(op.value));
        }
      } else if (tok === "T*") {
        flushLine();
        curY -= 12;
      } else if (tok === "Td" || tok === "TD") {
        const ty = Number(operands[operands.length - 1]?.value ?? 0);
        const tx = Number(operands[operands.length - 2]?.value ?? 0);
        if (hasTextOnLine && Math.abs(ty) > 1) {
          flushLine();
        } else if (hasTextOnLine && tx > 20) {
          appendText(" ");
        }
        curX += tx;
        curY += ty;
      } else if (tok === "Tm") {
        const f = Number(operands[operands.length - 1]?.value ?? 0);
        const e = Number(operands[operands.length - 2]?.value ?? 0);
        if (hasTextOnLine && Math.abs(f - curY) > 1) {
          flushLine();
        }
        curX = e;
        curY = f;
      }

      operands.length = 0;
    }

    flushLine();
  }

  return lines;
}

function findAsciiSubsequence(haystack: Uint8Array, needle: string, fromIndex: number): number {
  const nLen = needle.length;
  const hLen = haystack.byteLength;
  outer: for (let i = fromIndex; i <= hLen - nLen; i++) {
    for (let j = 0; j < nLen; j++) {
      if (haystack[i + j] !== needle.charCodeAt(j)) continue outer;
    }
    return i;
  }
  return -1;
}

export const pdfExtractorImpl: TextExtractorImpl = {
  async extract(input: ExtractInput): Promise<ExtractResult> {
    checkExtractionAborted(input.signal, input.path);

    const bytes = input.bytes;
    if (bytes.byteLength < 8) {
      throw new ConversionError("CORRUPT", "File is too small to be a valid PDF document.", {
        path: input.path,
      });
    }

    const head = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(1024, bytes.byteLength)));
    if (!head.includes("%PDF-")) {
      throw new ConversionError("CORRUPT", "Invalid PDF document: missing %PDF- header.", {
        path: input.path,
      });
    }

    const latin1 = new TextDecoder("latin1").decode(bytes);

    // Detect encrypted / password-protected PDFs (`/Encrypt` reference or dictionary)
    if (/\/Encrypt\s+(?:\d+\s+\d+\s+R|<<)/.test(latin1)) {
      throw new ConversionError(
        "ENCRYPTED",
        "Password-protected or encrypted PDF document cannot be extracted.",
        { path: input.path }
      );
    }

    const warnings: string[] = [];
    const cmap = new Map<number, string>();
    const rawContentStreams: string[] = [];
    let hasImages = false;
    let hasUnsupportedFilter = false;
    let streamCount = 0;

    let searchPos = 0;
    while (searchPos < bytes.byteLength) {
      checkExtractionAborted(input.signal, input.path);
      const streamIdx = findAsciiSubsequence(bytes, "stream", searchPos);
      if (streamIdx < 0) break;

      // Ensure `stream` is not `endstream` and is followed by EOL (\r\n or \n)
      if (streamIdx >= 3 && latin1.slice(streamIdx - 3, streamIdx) === "end") {
        searchPos = streamIdx + 6;
        continue;
      }
      let dataStart = streamIdx + 6;
      if (bytes[dataStart] === 0x0d && bytes[dataStart + 1] === 0x0a) {
        dataStart += 2;
      } else if (bytes[dataStart] === 0x0a) {
        dataStart += 1;
      } else {
        searchPos = streamIdx + 6;
        continue;
      }

      const endIdx = findAsciiSubsequence(bytes, "endstream", dataStart);
      if (endIdx < 0) break;

      streamCount++;
      const dictStart = Math.max(0, streamIdx - 512);
      const dictHeader = latin1.slice(dictStart, streamIdx);
      searchPos = endIdx + 9;

      if (/\/Subtype\s*\/Image\b/.test(dictHeader)) {
        hasImages = true;
        continue;
      }

      const rawSlice = bytes.subarray(dataStart, endIdx);
      const isFlate = /\/FlateDecode\b/.test(dictHeader);
      const hasOtherFilter =
        /\/(?:DCTDecode|JPXDecode|JBIG2Decode|CCITTFaxDecode|LZWDecode|ASCII85Decode|RunLengthDecode)\b/.test(
          dictHeader
        );

      if (hasOtherFilter && !isFlate) {
        hasUnsupportedFilter = true;
        continue;
      }

      let streamText = "";
      try {
        const decodedBytes = isFlate
          ? await decompressFlateStream(rawSlice, input.signal, input.path)
          : rawSlice;
        streamText = new TextDecoder("latin1").decode(decodedBytes);
      } catch (err) {
        if (err instanceof ConversionError) throw err;
        warnings.push("Skipped one unreadable compressed PDF stream.");
        continue;
      }

      if (streamText.includes("begincmap") || streamText.includes("beginbfchar") || streamText.includes("beginbfrange")) {
        parseToUnicodeCMap(streamText, cmap);
      } else if (/\bBT\b/.test(streamText)) {
        rawContentStreams.push(streamText);
      }
    }

    // Extract text from all content streams using collected CMaps
    const blocks: ExtractedBlock[] = [];
    const pageTexts: string[] = [];

    for (let idx = 0; idx < rawContentStreams.length; idx++) {
      checkExtractionAborted(input.signal, input.path);
      const positioned = extractTextFromContentStream(rawContentStreams[idx], cmap);
      if (positioned.length === 0) continue;

      // Sort by reading order when explicit coordinates were used (top-to-bottom Y, left-to-right X)
      const hasCoords = positioned.some((l) => l.y !== 0 || l.x !== 0);
      if (hasCoords) {
        positioned.sort((a, b) => (Math.abs(b.y - a.y) > 2 ? b.y - a.y : a.x - b.x));
      }

      const pageText = positioned.map((l) => l.text).join("\n");
      pageTexts.push(pageText);
      blocks.push({
        kind: "page",
        text: pageText,
        meta: { pageIndex: idx + 1, lineCount: positioned.length },
      });
    }

    if (hasImages) {
      warnings.push("Images ignored (no OCR performed).");
    }
    if (hasUnsupportedFilter) {
      warnings.push("Some binary/image PDF stream filters were skipped.");
    }

    const joined = pageTexts.join("\n\n").trim();
    if (joined.length === 0) {
      warnings.unshift("No extractable text found in PDF (document may be image-only or scanned).");
    }

    if (bytes.byteLength > EXTRACTION_LIMITS.maxInputBytes) {
      throw new ConversionError("SIZE_LIMIT", "PDF exceeds maximum extraction size limit.", {
        path: input.path,
      });
    }

    const text = clampExtractedText(joined, warnings);
    return {
      text,
      warnings,
      metadata: {
        format: "pdf",
        streamCount,
        pagesExtracted: pageTexts.length,
        hasImages,
      },
      blocks,
    };
  },
};

export default pdfExtractorImpl;
