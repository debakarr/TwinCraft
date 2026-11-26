/**
 * Pure, worker-safe, XXE-proof XML event parser for OOXML and ODF documents (issue #17).
 *
 * Security invariants:
 * - Rejects `<!DOCTYPE` / `<!ENTITY` declarations so XXE and billion-laughs
 *   entity expansion attacks fail safely and immediately.
 * - Decodes only the 5 standard XML entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`,
 *   `&apos;`) and numeric character references (`&#...;`, `&#x...;`).
 * - Zero DOM APIs (`DOMParser`, `document`), zero network calls, zero eval.
 */
import { ConversionError } from "./types";

export interface XmlEventHandlers {
  onOpenTag?(tag: string, attrs: Record<string, string>, selfClosing: boolean): void;
  onCloseTag?(tag: string): void;
  onText?(text: string): void;
}

const STANDARD_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/** Decode standard XML built-in entities and numeric character references only. */
export function decodeXmlEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (full, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const cp = parseInt(body.slice(2), 16);
      if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
        return String.fromCodePoint(cp);
      }
      return full;
    }
    if (body.startsWith("#")) {
      const cp = parseInt(body.slice(1), 10);
      if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
        return String.fromCodePoint(cp);
      }
      return full;
    }
    return STANDARD_ENTITIES[body] ?? full;
  });
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(raw)) !== null) {
    attrs[m[1]] = decodeXmlEntities(m[2] ?? m[3] ?? "");
  }
  return attrs;
}

/**
 * Scan XML text sequentially and invoke event handlers.
 * Throws `ConversionError("CORRUPT", ...)` on DTD/ENTITY declarations (XXE defense)
 * or severely malformed markup.
 */
export function parseXmlSafe(xml: string, handlers: XmlEventHandlers, path?: string): void {
  // Reject DTD / ENTITY declarations immediately (prevents XXE & billion laughs).
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw new ConversionError(
      "CORRUPT",
      "XML document contains disallowed DTD or ENTITY declarations (blocked for XXE safety).",
      { path }
    );
  }

  const len = xml.length;
  let pos = 0;
  let depth = 0;
  const MAX_DEPTH = 512;

  while (pos < len) {
    const lt = xml.indexOf("<", pos);
    if (lt < 0) {
      if (pos < len && handlers.onText) {
        handlers.onText(decodeXmlEntities(xml.slice(pos)));
      }
      break;
    }

    if (lt > pos && handlers.onText) {
      handlers.onText(decodeXmlEntities(xml.slice(pos, lt)));
    }

    // Comment <!-- ... -->
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      if (end < 0) {
        throw new ConversionError("CORRUPT", "Unterminated XML comment.", { path });
      }
      pos = end + 3;
      continue;
    }

    // CDATA <![CDATA[ ... ]]>
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      if (end < 0) {
        throw new ConversionError("CORRUPT", "Unterminated XML CDATA section.", { path });
      }
      if (handlers.onText) {
        handlers.onText(xml.slice(lt + 9, end));
      }
      pos = end + 3;
      continue;
    }

    // Processing instruction <? ... ?>
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      if (end < 0) {
        throw new ConversionError("CORRUPT", "Unterminated XML processing instruction.", { path });
      }
      pos = end + 2;
      continue;
    }

    // Find closing `>` respecting quoted attribute values
    let gt = -1;
    let quote: string | null = null;
    for (let i = lt + 1; i < len; i++) {
      const ch = xml[i];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        gt = i;
        break;
      }
    }
    if (gt < 0) {
      throw new ConversionError("CORRUPT", "Unterminated XML tag.", { path });
    }

    const inside = xml.slice(lt + 1, gt).trim();
    pos = gt + 1;

    if (!inside) continue;

    if (inside.startsWith("/")) {
      const tagName = inside.slice(1).trim();
      depth = Math.max(0, depth - 1);
      handlers.onCloseTag?.(tagName);
      continue;
    }

    const selfClosing = inside.endsWith("/");
    const body = selfClosing ? inside.slice(0, -1).trim() : inside;
    const spaceIdx = body.search(/\s/);
    const tagName = spaceIdx < 0 ? body : body.slice(0, spaceIdx);
    const attrStr = spaceIdx < 0 ? "" : body.slice(spaceIdx + 1);
    const attrs = attrStr ? parseAttributes(attrStr) : {};

    if (!selfClosing) {
      depth++;
      if (depth > MAX_DEPTH) {
        throw new ConversionError("CORRUPT", "XML nesting depth exceeded safety limit.", { path });
      }
    }

    handlers.onOpenTag?.(tagName, attrs, selfClosing);
    if (selfClosing) {
      handlers.onCloseTag?.(tagName);
    }
  }
}

/** Return the local name of a possibly namespace-prefixed XML tag (`w:p` -> `p`). */
export function xmlLocalName(tag: string): string {
  const colon = tag.indexOf(":");
  return colon >= 0 ? tag.slice(colon + 1) : tag;
}
