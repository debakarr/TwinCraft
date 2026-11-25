import { describe, it, expect } from "vitest";
import {
  PREVIEW_CSP_REMOTE,
  PREVIEW_CSP_STRICT,
  buildPreviewSrcDoc,
  isPreviewableGrammar,
  renderMarkdownToHtml,
  sanitizeCssText,
  sanitizeHtmlForPreview,
  sanitizePreviewUrl,
} from "../markupPreview";

describe("markupPreview security", () => {
  it("detects previewable grammars only for markup and markdown", () => {
    expect(isPreviewableGrammar("markup")).toBe(true);
    expect(isPreviewableGrammar("markdown")).toBe(true);
    expect(isPreviewableGrammar("c-family")).toBe(false);
    expect(isPreviewableGrammar("none")).toBe(false);
    expect(isPreviewableGrammar(undefined)).toBe(false);
  });

  it("strips scripts, iframes, objects, embeds, links, inline handlers, and javascript URLs", () => {
    const hostile = [
      '<script>window.__pwned = true;</script>',
      '<iframe src="https://evil.example/frame"></iframe>',
      '<object data="https://evil.example/obj"></object>',
      '<embed src="https://evil.example/emb" />',
      '<link rel="stylesheet" href="https://evil.example/a.css" />',
      '<img src="https://evil.example/tracker.png" onerror="window.__pwned=1" onload="alert(1)" />',
      '<a href="javascript:alert(1)" onclick="alert(2)">click</a>',
      '<a href="&#x6a;avascript:alert(3)">encoded</a>',
      '<div style="background:url(https://evil.example/bg.png)">styled</div>',
      '<style>@import url("https://evil.example/x.css"); body { background: url(https://evil.example/b.png); }</style>',
      "<p>Safe content</p>",
    ].join("\n");

    const clean = sanitizeHtmlForPreview(hostile, { allowRemoteResources: false });
    expect(clean).not.toMatch(/<script/i);
    expect(clean).not.toMatch(/<iframe/i);
    expect(clean).not.toMatch(/<object/i);
    expect(clean).not.toMatch(/<embed/i);
    expect(clean).not.toMatch(/<link/i);
    expect(clean).not.toMatch(/\bonerror\s*=/i);
    expect(clean).not.toMatch(/\bonload\s*=/i);
    expect(clean).not.toMatch(/\bonclick\s*=/i);
    expect(clean).not.toMatch(/javascript:/i);
    expect(clean).not.toMatch(/evil\.example/i);
    expect(clean).toContain("<p>Safe content</p>");
  });

  it("blocks remote images and CSS url() by default, and allows them only with explicit opt-in", () => {
    expect(sanitizePreviewUrl("https://cdn.example.com/pic.png", "src", false)).toBeNull();
    expect(sanitizePreviewUrl("https://cdn.example.com/pic.png", "src", true)).toBe(
      "https://cdn.example.com/pic.png"
    );
    // Executable schemes stay blocked even when remote resources are allowed
    expect(sanitizePreviewUrl("javascript:alert(1)", "href", true)).toBeNull();
    expect(sanitizePreviewUrl("data:text/html,<script>alert(1)</script>", "src", true)).toBeNull();
    expect(sanitizePreviewUrl("data:image/png;base64,iVBORw0KGgo=", "src", false)).toBe(
      "data:image/png;base64,iVBORw0KGgo="
    );

    expect(sanitizeCssText("background: url(https://evil.example/a.png);", false)).not.toContain(
      "evil.example"
    );
    expect(sanitizeCssText("background: url(https://cdn.example/a.png);", true)).toContain(
      "https://cdn.example/a.png"
    );
  });

  it("escapes raw HTML in Markdown by default and blocks remote markdown images", () => {
    const md = [
      "# Heading",
      "",
      '<script>alert("xss")</script>',
      '<img src="x" onerror="alert(1)">',
      "",
      "[evil](javascript:alert(1))",
      "![tracker](https://evil.example/pixel.gif)",
      "",
      "**bold** and `code`",
    ].join("\n");

    const html = renderMarkdownToHtml(md, { allowRemoteResources: false });
    expect(html).toContain("<h1>Heading</h1>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<code>code</code>");
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toMatch(/<img\b/i);
    expect(html).not.toMatch(/javascript:/i);
    expect(html).toContain("<span>evil</span>");
    expect(html).not.toContain('<img src="https://evil.example');
    expect(html).toContain("data-blocked-resource");
  });

  it("embeds strict CSP by default and switches CSP when remote resources are opted in", () => {
    const strictDoc = buildPreviewSrcDoc("<h1>Hi</h1>", "markup");
    expect(strictDoc).toContain(PREVIEW_CSP_STRICT);
    const remoteDoc = buildPreviewSrcDoc("<h1>Hi</h1>", "markup", { allowRemoteResources: true });
    expect(remoteDoc).toContain(PREVIEW_CSP_REMOTE);
  });
});
