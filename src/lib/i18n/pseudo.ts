/**
 * Deterministic ICU-aware pseudo-localizers for layout expansion (`en-XA`)
 * and right-to-left (`ar-XB`) verification.
 *
 * Preserves ICU MessageFormat syntax (`{count, plural, ...}`), placeholder names,
 * `#` tokens, and controlled rich-text wrapper tags (`<accent>...</accent>`).
 */

import { parseIcuMessage, type IcuNode } from "./icu";

const ACCENT_MAP: Readonly<Record<string, string>> = {
  a: "á",
  b: "ƀ",
  c: "ç",
  d: "đ",
  e: "é",
  f: "ƒ",
  g: "ĝ",
  h: "ĥ",
  i: "î",
  j: "ĵ",
  k: "ķ",
  l: "ĺ",
  m: "ɱ",
  n: "ñ",
  o: "ö",
  p: "þ",
  q: "ǫ",
  r: "ŕ",
  s: "š",
  t: "ţ",
  u: "û",
  v: "ṽ",
  w: "ŵ",
  x: "ẋ",
  y: "ý",
  z: "ž",
  A: "Á",
  B: "Ɓ",
  C: "Ç",
  D: "Đ",
  E: "É",
  F: "Ƒ",
  G: "Ĝ",
  H: "Ĥ",
  I: "Î",
  J: "Ĵ",
  K: "Ķ",
  L: "Ĺ",
  M: "Ɱ",
  N: "Ñ",
  O: "Ö",
  P: "Þ",
  Q: "Ǫ",
  R: "Ŕ",
  S: "Š",
  T: "Ţ",
  U: "Û",
  V: "Ṽ",
  W: "Ŵ",
  X: "Ẋ",
  Y: "Ý",
  Z: "Ž",
};

const RLM = "\u200F";

function transformPlainSegment(
  segment: string,
  mode: "expanded" | "rtl"
): string {
  // Split around rich-text wrapper tags so tag names are never mangled.
  const parts = segment.split(/(<\/?[a-zA-Z][a-zA-Z0-9_-]*>)/g);
  return parts
    .map((part) => {
      if (part.startsWith("<") && part.endsWith(">")) return part;
      if (!part) return part;
      let accented = "";
      for (let i = 0; i < part.length; i++) {
        const ch = part[i];
        accented += ACCENT_MAP[ch] ?? ch;
      }
      if (mode === "expanded") {
        const letterCount = (part.match(/[a-zA-Z]/g) ?? []).length;
        if (letterCount === 0) return accented;
        // Target ~35-40% text expansion to stress-test toolbars, buttons, and labels.
        const padLen = Math.max(2, Math.ceil(letterCount * 0.35));
        const pad = "~".repeat(Math.min(padLen, 16));
        return `${accented} ${pad}`;
      }
      // RTL pseudo: wrap text segments with Right-to-Left Mark so directionality is exercised
      // while keeping text readable for engineers during manual/automated RTL audits.
      return `${RLM}${accented}${RLM}`;
    })
    .join("");
}

function serializeNodes(
  nodes: readonly IcuNode[],
  mode: "expanded" | "rtl",
  wrapTopLevel: boolean
): string {
  let out = "";
  for (const node of nodes) {
    switch (node.type) {
      case "literal":
        out += transformPlainSegment(node.value, mode);
        break;
      case "pound":
        out += "#";
        break;
      case "arg":
        if (node.kind === "simple") {
          out += `{${node.name}}`;
        } else if (node.style) {
          out += `{${node.name}, ${node.kind}, ${node.style}}`;
        } else {
          out += `{${node.name}, ${node.kind}}`;
        }
        break;
      case "plural": {
        const kind = node.ordinal ? "selectordinal" : "plural";
        const offsetPart = node.offset > 0 ? `offset:${node.offset} ` : "";
        const branches = Array.from(node.options.entries())
          .map(([k, v]) => `${k} {${serializeNodes(v, mode, false)}}`)
          .join(" ");
        out += `{${node.name}, ${kind}, ${offsetPart}${branches}}`;
        break;
      }
      case "select": {
        const branches = Array.from(node.options.entries())
          .map(([k, v]) => `${k} {${serializeNodes(v, mode, false)}}`)
          .join(" ");
        out += `{${node.name}, select, ${branches}}`;
        break;
      }
    }
  }
  if (!wrapTopLevel) return out;
  return mode === "expanded" ? `[${out}]` : `${RLM}«${out}»${RLM}`;
}

export function pseudoLocalizeMessage(
  message: string,
  mode: "expanded" | "rtl"
): string {
  try {
    const ast = parseIcuMessage(message);
    return serializeNodes(ast, mode, true);
  } catch {
    return mode === "expanded" ? `[${message}]` : `${RLM}«${message}»${RLM}`;
  }
}

export function pseudoLocalizeCatalog(
  englishCatalog: Readonly<Record<string, string>>,
  mode: "expanded" | "rtl"
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, msg] of Object.entries(englishCatalog)) {
    out[key] = pseudoLocalizeMessage(msg, mode);
  }
  return out;
}
