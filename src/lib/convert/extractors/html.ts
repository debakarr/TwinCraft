/**
 * Lazy-loaded HTML plain-text extractor (issue #17).
 *
 * Pure worker-safe tokenizer:
 * - Zero DOM APIs (`DOMParser`, `document`, `innerHTML`).
 * - Never executes scripts, never fetches remote stylesheets/images/iframes.
 * - Strips `<script>`, `<style>`, `<noscript>`, `<template>`, `<svg>`, `<head>` content.
 * - Preserves readable block boundaries and table cells.
 */
import { decodeText } from "@/lib/text/document";
import {
  checkExtractionAborted,
  clampExtractedText,
  type ExtractInput,
  type ExtractResult,
  type ExtractedBlock,
  type TextExtractorImpl,
} from "../types";

const SKIP_CONTENT_TAGS = new Set(["script", "style", "noscript", "template", "svg", "head"]);

const BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "br",
  "dd",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "tr",
  "ul",
]);

const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "\u2013",
  mdash: "\u2014",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  hellip: "\u2026",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  bull: "\u2022",
  euro: "\u20ac",
};

function decodeHtmlEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (full, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const cp = Number.parseInt(body.slice(2), 16);
      if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
        return String.fromCodePoint(cp);
      }
      return full;
    }
    if (body.startsWith("#")) {
      const cp = Number.parseInt(body.slice(1), 10);
      if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
        return String.fromCodePoint(cp);
      }
      return full;
    }
    return HTML_ENTITIES[body.toLowerCase()] ?? full;
  });
}

export const htmlExtractorImpl: TextExtractorImpl = {
  async extract(input: ExtractInput): Promise<ExtractResult> {
    checkExtractionAborted(input.signal, input.path);

    const decoded = decodeText(input.bytes);
    const html = decoded.text;
    const warnings: string[] = [];

    let strippedScripts = false;
    let strippedStyles = false;
    let strippedMedia = false;

    let out = "";
    let skipTag: string | null = null;
    let inPre = false;
    let inCell = false;
    let cellCountInRow = 0;

    let pos = 0;
    const len = html.length;

    const pushNewline = () => {
      if (out.length > 0 && !out.endsWith("\n")) {
        out += "\n";
      }
    };

    while (pos < len) {
      if ((pos & 8191) === 0) checkExtractionAborted(input.signal, input.path);

      if (skipTag) {
        const closeRe = new RegExp(`</${skipTag}\\b[^>]*>`, "i");
        const rest = html.slice(pos);
        const match = closeRe.exec(rest);
        if (!match) break;
        pos += match.index + match[0].length;
        skipTag = null;
        continue;
      }

      const lt = html.indexOf("<", pos);
      if (lt < 0) {
        const chunk = decodeHtmlEntities(html.slice(pos));
        out += inPre ? chunk : chunk.replace(/[ \t\r\n]+/g, " ");
        break;
      }

      if (lt > pos) {
        const chunk = decodeHtmlEntities(html.slice(pos, lt));
        out += inPre ? chunk : chunk.replace(/[ \t\r\n]+/g, " ");
      }

      // Comment
      if (html.startsWith("<!--", lt)) {
        const end = html.indexOf("-->", lt + 4);
        pos = end < 0 ? len : end + 3;
        continue;
      }

      // DOCTYPE or processing instruction
      if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
        const end = html.indexOf(">", lt + 2);
        pos = end < 0 ? len : end + 1;
        continue;
      }

      // Locate tag end respecting quotes
      let gt = -1;
      let quote: string | null = null;
      for (let i = lt + 1; i < len; i++) {
        const ch = html[i];
        if (quote) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === ">") {
          gt = i;
          break;
        }
      }
      if (gt < 0) break;

      const inside = html.slice(lt + 1, gt).trim();
      pos = gt + 1;
      if (!inside) continue;

      const isClose = inside.startsWith("/");
      const rawName = (isClose ? inside.slice(1) : inside).split(/[\s/>]/, 1)[0].toLowerCase();
      const selfClosing = inside.endsWith("/");

      if (!isClose) {
        if (rawName === "script") strippedScripts = true;
        if (rawName === "style") strippedStyles = true;
        if (rawName === "img" || rawName === "iframe" || rawName === "video" || rawName === "audio") {
          strippedMedia = true;
        }
        if (SKIP_CONTENT_TAGS.has(rawName) && !selfClosing) {
          skipTag = rawName;
          continue;
        }
        if (rawName === "pre") {
          pushNewline();
          inPre = true;
        } else if (rawName === "tr") {
          pushNewline();
          cellCountInRow = 0;
        } else if (rawName === "td" || rawName === "th") {
          if (cellCountInRow > 0) out += "\t";
          cellCountInRow++;
          inCell = true;
        } else if (rawName === "br") {
          out += "\n";
        } else if (BLOCK_TAGS.has(rawName)) {
          pushNewline();
        }
      } else {
        if (rawName === "pre") {
          inPre = false;
          pushNewline();
        } else if (rawName === "td" || rawName === "th") {
          inCell = false;
        } else if (BLOCK_TAGS.has(rawName)) {
          if (!inCell) pushNewline();
        }
      }
    }

    if (strippedScripts) {
      warnings.push("Script tags stripped (never executed).");
    }
    if (strippedStyles) {
      warnings.push("Style blocks stripped.");
    }
    if (strippedMedia) {
      warnings.push("Images and embedded media ignored (no remote resources loaded).");
    }

    const lines = out
      .split("\n")
      .map((l) => l.replace(/[ ]+/g, " ").trim())
      .filter((l, idx, arr) => l.length > 0 || (idx > 0 && arr[idx - 1].length > 0));
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

    const text = clampExtractedText(lines.join("\n"), warnings);
    const blocks: ExtractedBlock[] = lines
      .filter((l) => l.length > 0)
      .map((line) => ({ kind: "paragraph" as const, text: line }));

    return {
      text,
      warnings,
      metadata: {
        format: "html",
        sourceEncoding: decoded.encoding,
      },
      blocks,
    };
  },
};

export default htmlExtractorImpl;
