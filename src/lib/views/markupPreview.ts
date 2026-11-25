/**
 * Security-hardened Markup / Markdown preview sanitizer and `srcdoc` builder.
 *
 * Security invariants:
 * - Always rendered inside `<iframe sandbox="" srcDoc={...}>` (zero script execution,
 *   opaque origin, no top navigation, no forms, no same-origin access).
 * - Strips `<script>`, `<iframe>`, `<object>`, `<embed>`, `<applet>`, `<link>`,
 *   `<base>`, `<meta>`, `<form>`, inline event handlers (`on*`), and `javascript:` /
 *   `vbscript:` / `data:text/html` URLs.
 * - Blocks remote images/CSS/fonts by default via BOTH HTML/CSS stripping AND strict CSP:
 *   `default-src 'none'; img-src data: blob:; style-src 'unsafe-inline';`
 * - Markdown renderer escapes raw HTML by default.
 */

export const PREVIEW_CSP_STRICT =
  "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline';";

export const PREVIEW_CSP_REMOTE =
  "default-src 'none'; img-src data: blob: https: http:; style-src 'unsafe-inline' https: http:; font-src https: http: data:;";

export interface PreviewSanitizeOptions {
  /** Off by default. When true, allows remote https/http images and CSS url(). */
  allowRemoteResources?: boolean;
  /** Apply dark-theme base stylesheet inside the preview iframe. */
  dark?: boolean;
}

export function isPreviewableGrammar(grammarId?: string): boolean {
  return grammarId === "markup" || grammarId === "markdown";
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function decodeHtmlEntitiesForSchemeCheck(raw: string): string {
  return raw
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);?/g, (_, dec: string) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&colon;/gi, ":")
    .replace(/&tab;/gi, "\t")
    .replace(/&newline;/gi, "\n");
}

/**
 * Validate a URL attribute (`href`, `src`, etc.) against security policy.
 * Returns a safe URL string or `null` if the URL must be stripped/neutralized.
 */
export function sanitizePreviewUrl(
  rawUrl: string,
  kind: "href" | "src",
  allowRemoteResources: boolean
): string | null {
  const decoded = decodeHtmlEntitiesForSchemeCheck(rawUrl)
    // Strip ASCII control chars and whitespace used in scheme-obfuscation attacks
    // (e.g. "java\tscript:alert(1)").
    .replace(/[\u0000-\u0020]+/g, "");

  if (decoded.length === 0) return null;
  const lower = decoded.toLowerCase();

  // Always block executable schemes regardless of remote setting.
  if (
    lower.startsWith("javascript:") ||
    lower.startsWith("vbscript:") ||
    lower.startsWith("file:") ||
    lower.startsWith("filesystem:")
  ) {
    return null;
  }

  // `data:` only allowed for safe raster images on `src`, never for HTML/SVG/scripts.
  if (lower.startsWith("data:")) {
    if (
      kind === "src" &&
      /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|avif);/i.test(lower)
    ) {
      return rawUrl.trim();
    }
    return null;
  }

  if (lower.startsWith("blob:")) {
    return kind === "src" ? rawUrl.trim() : null;
  }

  // Anchor fragments are always safe for href.
  if (kind === "href" && lower.startsWith("#")) {
    return rawUrl.trim();
  }

  const isRemote =
    lower.startsWith("http:") || lower.startsWith("https:") || lower.startsWith("//");

  if (kind === "src") {
    if (isRemote) {
      return allowRemoteResources ? rawUrl.trim() : null;
    }
    // Relative image paths cannot resolve meaningfully in srcdoc and could probe origin.
    return null;
  }

  // For links (`href`): allow safe http/https/mailto links (sandbox blocks top nav anyway,
  // and we force rel="noopener noreferrer").
  if (
    lower.startsWith("http://") ||
    lower.startsWith("https://") ||
    lower.startsWith("mailto:")
  ) {
    return rawUrl.trim();
  }
  return null;
}

/**
 * Neutralize `url(...)`, `@import`, `expression(...)`, and `-moz-binding` inside CSS text.
 */
export function sanitizeCssText(css: string, allowRemoteResources: boolean): string {
  // Strip CSS comments that could split `url` or `expression` tokens.
  let out = css.replace(/\/\*[\s\S]*?\*\//g, "");
  // Strip @import rules completely when remote resources are blocked.
  if (!allowRemoteResources) {
    out = out.replace(/@import\b[^;]*(?:;|$)/gi, "");
  } else {
    out = out.replace(/@import\s+(?:url\s*\()?\s*['"]?\s*(?:javascript|vbscript|data):[^;]*(?:;|$)/gi, "");
  }
  // Strip legacy IE expression() and behavior/binding
  out = out.replace(/expression\s*\([^)]*\)/gi, "none");
  out = out.replace(/(?:behavior|-moz-binding)\s*:[^;]*(?:;|$)/gi, "");
  // Sanitize url(...) values
  out = out.replace(/url\s*\(\s*(['"]?)([\s\S]*?)\1\s*\)/gi, (_, _q: string, inner: string) => {
    const safe = sanitizePreviewUrl(inner, "src", allowRemoteResources);
    return safe ? `url("${escapeHtml(safe)}")` : "none";
  });
  return out;
}

const STRIP_WITH_CONTENT_TAGS = [
  "script",
  "iframe",
  "object",
  "embed",
  "applet",
  "noscript",
  "template",
  "svg",
  "math",
  "form",
  "textarea",
  "title",
  "head",
];

const STRIP_VOID_OR_OPEN_TAGS = ["link", "meta", "base", "input", "button", "select"];

const URL_SRC_ATTRS = new Set(["src", "poster", "background", "xlink:href"]);
const URL_HREF_ATTRS = new Set(["href", "action", "formaction"]);

/**
 * Sanitize arbitrary HTML into safe markup for an isolated preview iframe.
 */
export function sanitizeHtmlForPreview(
  rawHtml: string,
  options?: PreviewSanitizeOptions
): string {
  const allowRemote = Boolean(options?.allowRemoteResources);
  let html = rawHtml;

  // Strip HTML comments (prevents IE conditional comments / parser confusion).
  html = html.replace(/<!--[\s\S]*?-->/g, "");
  html = html.replace(/<!DOCTYPE[^>]*>/gi, "");

  // Remove dangerous elements together with their inner contents.
  for (const tag of STRIP_WITH_CONTENT_TAGS) {
    const paired = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, "gi");
    html = html.replace(paired, "");
    const selfOrUnclosed = new RegExp(`<\\/?${tag}\\b[^>]*>`, "gi");
    html = html.replace(selfOrUnclosed, "");
  }

  // Sanitize <style> blocks instead of allowing remote CSS url() / @import.
  html = html.replace(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi, (_, cssBody: string) => {
    const cleanCss = sanitizeCssText(cssBody, allowRemote).trim();
    return cleanCss ? `<style>${cleanCss}</style>` : "";
  });

  // Remove disallowed void / control tags.
  for (const tag of STRIP_VOID_OR_OPEN_TAGS) {
    const re = new RegExp(`<\\/?${tag}\\b[^>]*>`, "gi");
    html = html.replace(re, "");
  }

  // Strip wrapper <html> and <body> tags so the result embeds cleanly in our srcdoc body.
  html = html.replace(/<\/?(?:html|body)\b[^>]*>/gi, "");

  // Sanitize attributes on remaining tags.
  html = html.replace(
    /<([a-zA-Z][a-zA-Z0-9:-]*)(\s[^<>]*?)?(\/?)>/g,
    (_, rawTag: string, rawAttrs: string | undefined, selfClose: string) => {
      const tag = rawTag.toLowerCase();
      if (!rawAttrs) return `<${tag}${selfClose}>`;

      const safeAttrs: string[] = [];
      const attrRe =
        /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let match: RegExpExecArray | null;
      while ((match = attrRe.exec(rawAttrs)) !== null) {
        const attrName = match[1].toLowerCase();
        const attrVal = match[2] ?? match[3] ?? match[4] ?? "";

        // Strip all inline event handlers (`onclick`, `onerror`, `onload`, etc.).
        if (attrName.startsWith("on")) continue;
        // Strip srcset/srcdoc/ping/formaction/autofocus
        if (
          attrName === "srcdoc" ||
          attrName === "srcset" ||
          attrName === "ping" ||
          attrName === "autofocus"
        ) {
          continue;
        }

        if (attrName === "style") {
          const cleanStyle = sanitizeCssText(attrVal, allowRemote).trim();
          if (cleanStyle) safeAttrs.push(`style="${escapeHtml(cleanStyle)}"`);
          continue;
        }

        if (URL_SRC_ATTRS.has(attrName)) {
          const safeUrl = sanitizePreviewUrl(attrVal, "src", allowRemote);
          if (safeUrl) {
            safeAttrs.push(`${attrName}="${escapeHtml(safeUrl)}"`);
          } else {
            safeAttrs.push('data-blocked-resource="true"');
          }
          continue;
        }

        if (URL_HREF_ATTRS.has(attrName)) {
          const safeUrl = sanitizePreviewUrl(attrVal, "href", allowRemote);
          if (safeUrl) {
            safeAttrs.push(`${attrName}="${escapeHtml(safeUrl)}"`);
          }
          continue;
        }

        // Preserve safe structural/presentation attributes.
        if (
          attrName === "id" ||
          attrName === "class" ||
          attrName === "title" ||
          attrName === "alt" ||
          attrName === "width" ||
          attrName === "height" ||
          attrName === "colspan" ||
          attrName === "rowspan" ||
          attrName === "align" ||
          attrName === "dir" ||
          attrName === "lang" ||
          attrName === "role" ||
          attrName.startsWith("aria-") ||
          attrName.startsWith("data-")
        ) {
          safeAttrs.push(`${attrName}="${escapeHtml(attrVal)}"`);
        }
      }

      if (tag === "a") {
        safeAttrs.push('rel="noopener noreferrer"');
      }

      const attrStr = safeAttrs.length > 0 ? ` ${safeAttrs.join(" ")}` : "";
      return `<${tag}${attrStr}${selfClose}>`;
    }
  );

  return html;
}

/* ---------------- Compact, zero-dependency Markdown renderer ---------------- */

function renderInlineMarkdown(raw: string, allowRemoteResources: boolean): string {
  // Escape ALL raw HTML first so raw HTML is disabled by default.
  let text = escapeHtml(raw);

  // Extract inline code spans first so formatting inside code is untouched.
  const codeSpans: string[] = [];
  text = text.replace(/`([^`]+)`/g, (_, code: string) => {
    const idx = codeSpans.push(`<code>${code}</code>`) - 1;
    return `\u0000CODE${idx}\u0000`;
  });

  // Images: ![alt](url)
  text = text.replace(
    /!\[([^\]]*)\]\(((?:[^()\s]+|\([^()\s]*\))+)(?:\s+&quot;([^&]*)&quot;)?\)/g,
    (_, alt: string, url: string) => {
      const safe = sanitizePreviewUrl(url, "src", allowRemoteResources);
      if (!safe) {
        return `<span class="md-blocked-img" data-blocked-resource="true">[Blocked image: ${alt || escapeHtml(url)}]</span>`;
      }
      return `<img src="${escapeHtml(safe)}" alt="${alt}" />`;
    }
  );

  // Links: [label](url)
  text = text.replace(
    /\[([^\]]+)\]\(((?:[^()\s]+|\([^()\s]*\))+)\)/g,
    (_, label: string, url: string) => {
      const safe = sanitizePreviewUrl(url, "href", allowRemoteResources);
      if (!safe) return `<span>${label}</span>`;
      return `<a href="${escapeHtml(safe)}" rel="noopener noreferrer">${label}</a>`;
    }
  );

  // Bold, italic, strikethrough
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/__([^_]+)__/g, "<strong>$1</strong>");
  text = text.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  text = text.replace(/(^|[\s(])_([^_]+)_(?=$|[\s.,!?:;)])/g, "$1<em>$2</em>");
  text = text.replace(/~~([^~]+)~~/g, "<del>$1</del>");

  // Restore inline code spans
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_, idx: string) => codeSpans[Number(idx)] ?? "");

  return text;
}

/**
 * Render Markdown to sanitized HTML (raw HTML escaped by default).
 */
export function renderMarkdownToHtml(
  markdown: string,
  options?: PreviewSanitizeOptions
): string {
  const allowRemote = Boolean(options?.allowRemoteResources);
  const lines = markdown.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const out: string[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    const fence = /^```([a-zA-Z0-9_-]*)\s*$/.exec(line);
    if (fence) {
      const lang = escapeHtml(fence[1] ?? "");
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(escapeHtml(lines[i]));
        i++;
      }
      if (i < lines.length) i++;
      out.push(
        `<pre><code${lang ? ` class="language-${lang}"` : ""}>${codeLines.join("\n")}</code></pre>`
      );
      continue;
    }

    // Blank line
    if (line.trim() === "") {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      out.push("<hr />");
      i++;
      continue;
    }

    // Heading (#..######)
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${renderInlineMarkdown(heading[2].trim(), allowRemote)}</h${level}>`);
      i++;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const qLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      out.push(
        `<blockquote>${qLines.map((l) => renderInlineMarkdown(l, allowRemote)).join("<br />")}</blockquote>`
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineMarkdown(lines[i].replace(/^\s*[-*+]\s+/, ""), allowRemote)}</li>`);
        i++;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineMarkdown(lines[i].replace(/^\s*\d+\.\s+/, ""), allowRemote)}</li>`);
        i++;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // Paragraph (coalesce contiguous plain lines)
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !/^```/.test(lines[i]) &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lines[i])
    ) {
      para.push(renderInlineMarkdown(lines[i], allowRemote));
      i++;
    }
    out.push(`<p>${para.join("<br />")}</p>`);
  }

  return out.join("\n");
}

/**
 * Build a complete, CSP-hardened HTML document string for `<iframe sandbox="" srcDoc={...}>`.
 */
export function buildPreviewSrcDoc(
  content: string,
  kind: "markup" | "markdown",
  options?: PreviewSanitizeOptions
): string {
  const allowRemote = Boolean(options?.allowRemoteResources);
  const dark = Boolean(options?.dark);
  const csp = allowRemote ? PREVIEW_CSP_REMOTE : PREVIEW_CSP_STRICT;

  const body =
    kind === "markdown"
      ? sanitizeHtmlForPreview(renderMarkdownToHtml(content, { allowRemoteResources: allowRemote }), {
          allowRemoteResources: allowRemote,
        })
      : sanitizeHtmlForPreview(content, { allowRemoteResources: allowRemote });

  const bg = dark ? "#0e1016" : "#ffffff";
  const fg = dark ? "#e5e7ef" : "#111827";
  const muted = dark ? "#94a3b8" : "#4b5563";
  const border = dark ? "#262d3f" : "#e4e8ef";
  const codeBg = dark ? "#151a26" : "#f3f4f6";
  const linkColor = dark ? "#60a5fa" : "#2563eb";

  return [
    "<!doctype html>",
    "<html>",
    "<head>",
    '<meta charset="utf-8" />',
    `<meta http-equiv="Content-Security-Policy" content="${csp}" />`,
    "<style>",
    `body{margin:0;padding:12px 16px;font-family:system-ui,-apple-system,sans-serif;font-size:13px;line-height:1.55;background:${bg};color:${fg};word-wrap:break-word;}`,
    `h1,h2,h3,h4,h5,h6{margin:0.8em 0 0.4em;line-height:1.25;}`,
    `h1{font-size:1.45em;border-bottom:1px solid ${border};padding-bottom:0.25em;}`,
    `h2{font-size:1.25em;border-bottom:1px solid ${border};padding-bottom:0.2em;}`,
    `p{margin:0.5em 0;}`,
    `a{color:${linkColor};}`,
    `code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:0.9em;background:${codeBg};padding:0.1em 0.35em;border-radius:4px;}`,
    `pre{background:${codeBg};border:1px solid ${border};border-radius:6px;padding:10px 12px;overflow:auto;}`,
    `pre code{background:transparent;padding:0;}`,
    `blockquote{margin:0.6em 0;padding:0.2em 0 0.2em 12px;border-left:3px solid ${border};color:${muted};}`,
    `hr{border:0;border-top:1px solid ${border};margin:12px 0;}`,
    `img{max-width:100%;height:auto;}`,
    `.md-blocked-img{display:inline-block;padding:2px 6px;border:1px dashed ${border};border-radius:4px;color:${muted};font-size:11px;}`,
    "</style>",
    "</head>",
    `<body>${body}</body>`,
    "</html>",
  ].join("");
}
