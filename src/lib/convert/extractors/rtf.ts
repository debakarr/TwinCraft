/**
 * Lazy-loaded RTF plain-text extractor (issue #17).
 *
 * Pure worker-safe tokenizer:
 * - Validates `{\rtf` header.
 * - Handles `\controlword`, `\'hh` hex escapes (respecting `\ansicpgN`),
 *   `\uN` Unicode escapes with `\ucN` fallback skip count, and nested `{...}` groups.
 * - Skips non-content destinations (`{\*\...}`, `fonttbl`, `colortbl`, `stylesheet`,
 *   `info`, `pict`, `object`, `fldinst`, etc.) and warns when embedded media is skipped.
 */
import { decodeText } from "@/lib/text/document";
import {
  ConversionError,
  checkExtractionAborted,
  clampExtractedText,
  type ExtractInput,
  type ExtractResult,
  type ExtractedBlock,
  type TextExtractorImpl,
} from "../types";

const SKIP_DESTINATIONS = new Set([
  "fonttbl",
  "colortbl",
  "stylesheet",
  "info",
  "pict",
  "object",
  "header",
  "footer",
  "headerl",
  "headerr",
  "headerf",
  "footerl",
  "footerr",
  "footerf",
  "fldinst",
  "listtable",
  "listoverridetable",
  "revtbl",
  "rsidtbl",
  "generator",
  "themedata",
  "colorschememapping",
  "latentstyles",
  "datastore",
  "mmathPr",
  "xmlnstbl",
]);

interface RtfGroupState {
  uc: number;
  skip: boolean;
}

function codePageToEncoding(cpg: number): string {
  switch (cpg) {
    case 1251:
      return "windows-1251";
    case 1252:
      return "windows-1252";
    case 65001:
      return "utf-8";
    case 932:
      return "shift_jis";
    case 936:
      return "gb18030";
    case 949:
      return "euc-kr";
    default:
      return "windows-1252";
  }
}

export const rtfExtractorImpl: TextExtractorImpl = {
  async extract(input: ExtractInput): Promise<ExtractResult> {
    checkExtractionAborted(input.signal, input.path);

    const raw = new TextDecoder("latin1").decode(input.bytes);
    const trimmedStart = raw.trimStart();
    if (!trimmedStart.startsWith("{\\rtf")) {
      throw new ConversionError("CORRUPT", "Invalid RTF document: missing {\\rtf header.", {
        path: input.path,
      });
    }

    const warnings: string[] = [];
    let hasEmbeddedMedia = false;
    let codePage = 1252;

    const stack: RtfGroupState[] = [{ uc: 1, skip: false }];
    let out = "";
    const hexBuf: number[] = [];

    const flushHex = () => {
      if (hexBuf.length === 0) return;
      const bytes = new Uint8Array(hexBuf);
      hexBuf.length = 0;
      const enc = codePageToEncoding(codePage);
      out += decodeText(bytes, enc, { forceHint: true }).text;
    };

    let i = raw.indexOf("{\\rtf");
    const len = raw.length;
    let skipChars = 0;

    while (i < len) {
      if ((i & 8191) === 0) checkExtractionAborted(input.signal, input.path);
      const ch = raw[i];
      const cur = stack[stack.length - 1];

      if (ch === "{") {
        flushHex();
        stack.push({ uc: cur.uc, skip: cur.skip });
        i++;
        continue;
      }

      if (ch === "}") {
        flushHex();
        if (stack.length > 1) stack.pop();
        i++;
        continue;
      }

      if (ch === "\r" || ch === "\n") {
        i++;
        continue;
      }

      if (ch === "\\") {
        i++;
        if (i >= len) break;
        const next = raw[i];

        // Control symbols
        if (next === "\\" || next === "{" || next === "}") {
          flushHex();
          if (!cur.skip) {
            if (skipChars > 0) skipChars--;
            else out += next;
          }
          i++;
          continue;
        }
        if (next === "*") {
          flushHex();
          cur.skip = true;
          i++;
          continue;
        }
        if (next === "~") {
          flushHex();
          if (!cur.skip) out += "\u00a0";
          i++;
          continue;
        }
        if (next === "_") {
          flushHex();
          if (!cur.skip) out += "-";
          i++;
          continue;
        }
        if (next === "-") {
          flushHex();
          i++;
          continue;
        }
        if (next === "\n" || next === "\r") {
          flushHex();
          if (!cur.skip) out += "\n";
          i++;
          if (next === "\r" && raw[i] === "\n") i++;
          continue;
        }
        if (next === "'") {
          // Hex escape \'hh
          const hh = raw.slice(i + 1, i + 3);
          const val = Number.parseInt(hh, 16);
          i += 3;
          if (!cur.skip && Number.isFinite(val)) {
            if (skipChars > 0) {
              skipChars--;
            } else {
              hexBuf.push(val & 0xff);
            }
          }
          continue;
        }

        // Control word: [a-zA-Z]+ followed by optional signed integer + optional single space delimiter
        flushHex();
        const wordStart = i;
        while (i < len && /[a-zA-Z]/.test(raw[i])) i++;
        const word = raw.slice(wordStart, i);

        let paramStr = "";
        if (i < len && (raw[i] === "-" || (raw[i] >= "0" && raw[i] <= "9"))) {
          const pStart = i;
          if (raw[i] === "-") i++;
          while (i < len && raw[i] >= "0" && raw[i] <= "9") i++;
          paramStr = raw.slice(pStart, i);
        }
        if (i < len && raw[i] === " ") i++;

        const param = paramStr ? Number.parseInt(paramStr, 10) : undefined;

        if (word === "pict" || word === "object") {
          hasEmbeddedMedia = true;
          cur.skip = true;
          continue;
        }
        if (SKIP_DESTINATIONS.has(word)) {
          cur.skip = true;
          continue;
        }
        if (word === "ansicpg" && param !== undefined && Number.isFinite(param)) {
          codePage = param;
          continue;
        }
        if (word === "uc" && param !== undefined && Number.isFinite(param)) {
          cur.uc = Math.max(0, param);
          continue;
        }
        if (cur.skip) continue;

        if (word === "par" || word === "line") {
          out += "\n";
        } else if (word === "tab") {
          out += "\t";
        } else if (word === "emdash") {
          out += "\u2014";
        } else if (word === "endash") {
          out += "\u2013";
        } else if (word === "lquote") {
          out += "\u2018";
        } else if (word === "rquote") {
          out += "\u2019";
        } else if (word === "ldblquote") {
          out += "\u201c";
        } else if (word === "rdblquote") {
          out += "\u201d";
        } else if (word === "bullet") {
          out += "\u2022";
        } else if (word === "u" && param !== undefined && Number.isFinite(param)) {
          const codeUnit = param < 0 ? param + 65536 : param;
          if (codeUnit >= 0 && codeUnit <= 0x10ffff) {
            out += String.fromCodePoint(codeUnit);
          }
          skipChars = cur.uc;
        }
        continue;
      }

      flushHex();
      if (!cur.skip) {
        if (skipChars > 0) {
          skipChars--;
        } else {
          out += ch;
        }
      }
      i++;
    }

    flushHex();

    if (hasEmbeddedMedia) {
      warnings.push("Embedded images or objects ignored.");
    }

    const cleaned = out.replace(/\n+$/, "");
    const text = clampExtractedText(cleaned, warnings);
    const blocks: ExtractedBlock[] = text
      .split("\n")
      .map((line) => ({ kind: "paragraph" as const, text: line }));

    return {
      text,
      warnings,
      metadata: {
        format: "rtf",
        codePage,
      },
      blocks,
    };
  },
};

export default rtfExtractorImpl;
