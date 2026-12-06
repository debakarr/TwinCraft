#!/usr/bin/env node
/**
 * Builds the public documentation site from `docs/` into `site-dist/`.
 *
 *   node scripts/build-docs.mjs [--app]    --app also copies `dist/` to `site-dist/app/`
 *
 * No framework: Markdown is rendered with `marked`, pages use one template, and
 * every internal link and anchor is checked at the end. A broken link fails the
 * build. All links are relative, so the site works at any base path.
 */
import fs from "node:fs";
import path from "node:path";
import { Marked } from "marked";

const ROOT = process.cwd();
const OUT = path.join(ROOT, "site-dist");
const REPO = "https://github.com/debakarr/TwinCraft";

const GUIDES = [
  "help/getting-started",
  "help/what-is-compared",
  "help/copy-and-save",
  "help/three-way-merge",
  "help/folder-statuses",
  "help/why-equal",
  "help/structure-compare",
  "help/read-only-sessions",
  "help/keyboard-shortcuts",
  "help/storage-and-privacy",
  "help/whats-new",
];
const REFERENCE = ["automation", "OS-INTEGRATION", "i18n", "ACCESSIBILITY"];

const REFERENCE_TITLES = {
  automation: "Automation and the CLI",
  "OS-INTEGRATION": "Opening from your OS",
  i18n: "Localization",
  ACCESSIBILITY: "Accessibility",
};

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const slugify = (s) =>
  s
    .toLowerCase()
    .replace(/<[^>]+>/g, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");

function parseFrontMatter(raw) {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n/);
  if (!m) return { meta: {}, body: raw };
  const meta = {};
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^(\w+):\s*(.*)$/);
    if (!kv) continue;
    const v = kv[2].trim();
    meta[kv[1]] = v.startsWith("[") ? v.slice(1, -1).split(",").map((x) => x.trim()).filter(Boolean) : v;
  }
  return { meta, body: raw.slice(m[0].length) };
}

/** Pages in navigation order. `out` is relative to site-dist. */
function loadPages() {
  const pages = [];
  for (const id of GUIDES) {
    const src = `docs/${id}.md`;
    const { meta, body } = parseFrontMatter(fs.readFileSync(path.join(ROOT, src), "utf8"));
    const slug = id.split("/")[1];
    pages.push({ src, out: `guides/${slug}.html`, section: "Guides", topicId: meta.id ?? slug, title: meta.title, related: meta.related ?? [], body });
  }
  for (const id of REFERENCE) {
    const src = `docs/${id}.md`;
    const { body } = parseFrontMatter(fs.readFileSync(path.join(ROOT, src), "utf8"));
    pages.push({ src, out: `reference/${id.toLowerCase()}.html`, section: "Reference", topicId: id, title: REFERENCE_TITLES[id], related: [], body });
  }
  return pages;
}

const relPrefix = (out) => "../".repeat(out.split("/").length - 1);

function makeMarked(page, bySrc) {
  const marked = new Marked({ gfm: true });
  const used = new Set();
  marked.use({
    renderer: {
      heading({ tokens, depth, text }) {
        const inner = this.parser.parseInline(tokens);
        let id = slugify(text) || "section";
        const base = id;
        for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
        used.add(id);
        return depth === 1
          ? `<h1 id="${id}">${inner}</h1>\n`
          : `<h${depth} id="${id}"><a class="anchor" href="#${id}" aria-label="Link to this section">#</a>${inner}</h${depth}>\n`;
      },
      link({ href, title, tokens }) {
        const text = this.parser.parseInline(tokens);
        return `<a href="${esc(resolveHref(href, page, bySrc))}"${title ? ` title="${esc(title)}"` : ""}>${text}</a>`;
      },
      blockquote({ tokens }) {
        const html = this.parser.parse(tokens);
        const m = html.match(/^<p>\[!(NOTE|TIP|WARNING|IMPORTANT|CAUTION)\]\s*/i);
        if (!m) return `<blockquote>${html}</blockquote>\n`;
        const kind = m[1].toLowerCase();
        const label = kind[0].toUpperCase() + kind.slice(1);
        return `<aside class="callout callout-${kind}"><p class="callout-title">${label}</p>${html.replace(m[0], "<p>")}</aside>\n`;
      },
    },
  });
  return marked;
}

/** Maps a Markdown link to its site URL, or to the repository for non-doc files. */
function resolveHref(href, page, bySrc) {
  if (/^(https?:|mailto:|#)/.test(href)) return href;
  const [target, hash] = href.split("#");
  const abs = path.posix.normalize(path.posix.join(path.posix.dirname(page.src), target));
  const hit = bySrc.get(abs);
  const prefix = relPrefix(page.out);
  if (hit) return `${prefix}${hit.out}${hash ? `#${hash}` : ""}`;
  if (fs.existsSync(path.join(ROOT, abs))) return `${REPO}/blob/main/${abs}${hash ? `#${hash}` : ""}`;
  throw new Error(`${page.src}: link target not found: ${href}`);
}

function navHtml(pages, current) {
  const prefix = relPrefix(current.out);
  const group = (name) =>
    `<div class="nav-group"><p class="nav-title">${name}</p><ul>${pages
      .filter((p) => p.section === name)
      .map((p) => `<li><a href="${prefix}${p.out}"${p === current ? ' aria-current="page"' : ""}>${esc(p.title)}</a></li>`)
      .join("")}</ul></div>`;
  return group("Guides") + group("Reference");
}

const LOGO = (prefix) => `<img src="${prefix}assets/twincraft.svg" alt="" width="28" height="28">`;

function header(prefix, active) {
  return `<header class="site-header">
  <a class="skip" href="#main">Skip to content</a>
  <a class="brand" href="${prefix}index.html">${LOGO(prefix)}<span>TwinCraft</span></a>
  <nav aria-label="Site">
    <a href="${prefix}guides/getting-started.html"${active === "Guides" ? ' aria-current="true"' : ""}>Guides</a>
    <a href="${prefix}reference/automation.html"${active === "Reference" ? ' aria-current="true"' : ""}>Reference</a>
    <a href="${prefix}app/index.html">Web app</a>
    <a href="${REPO}">GitHub</a>
  </nav>
</header>`;
}

function shell({ title, description, prefix, body, active, bodyClass }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta name="color-scheme" content="light dark">
<link rel="icon" type="image/svg+xml" href="${prefix}assets/twincraft.svg">
<link rel="stylesheet" href="${prefix}assets/style.css">
</head>
<body class="${bodyClass}">
${header(prefix, active)}
${body}
<footer class="site-footer"><p>TwinCraft is open source under the <a href="${REPO}/blob/main/LICENSE">MIT license</a>. Everything runs on your machine; nothing is uploaded.</p></footer>
</body>
</html>
`;
}

function docPage(page, pages, bySrc, byTopic) {
  const prefix = relPrefix(page.out);
  const html = makeMarked(page, bySrc).parse(page.body);
  const i = pages.indexOf(page);
  const prev = pages[i - 1];
  const next = pages[i + 1];
  const related = page.related.map((id) => byTopic.get(id)).filter(Boolean);
  const body = `<div class="doc-layout">
  <details class="side-toggle"><summary>Contents</summary><nav class="side" aria-label="Documentation">${navHtml(pages, page)}</nav></details>
  <nav class="side side-wide" aria-label="Documentation">${navHtml(pages, page)}</nav>
  <main id="main" class="prose">
${html}
${related.length ? `<section class="related"><h2>Related</h2><ul>${related.map((r) => `<li><a href="${prefix}${r.out}">${esc(r.title)}</a></li>`).join("")}</ul></section>` : ""}
<nav class="pager" aria-label="Previous and next">
${prev ? `<a rel="prev" href="${prefix}${prev.out}"><small>Previous</small>${esc(prev.title)}</a>` : "<span></span>"}
${next ? `<a rel="next" href="${prefix}${next.out}"><small>Next</small>${esc(next.title)}</a>` : "<span></span>"}
</nav>
<p class="edit"><a href="${REPO}/edit/main/${page.src}">Edit this page on GitHub</a></p>
  </main>
</div>`;
  return shell({
    title: `${page.title} · TwinCraft`,
    description: `${page.title}: TwinCraft documentation.`,
    prefix,
    body,
    active: page.section,
    bodyClass: "doc",
  });
}

function landing() {
  const prefix = "";
  const body = `<main id="main">
<section class="hero">
  <div class="hero-inner">
    <h1>Put two versions side by side. Craft the merge.</h1>
    <p class="lede">TwinCraft compares and merges files, folders, tables, pictures and archives. It runs in your browser or as a desktop app, and the same engine powers a command-line tool for scripts and CI.</p>
    <p class="actions">
      <a class="btn primary" href="${prefix}app/index.html">Open the web app</a>
      <a class="btn" href="${prefix}guides/getting-started.html">Read the guide</a>
    </p>
  </div>
</section>

<section class="shot">
  <picture>
    <source srcset="${prefix}assets/text-compare-dark.png" media="(prefers-color-scheme: dark)">
    <img src="${prefix}assets/text-compare-light.png" alt="TwinCraft comparing two text files side by side, with changed words highlighted" width="1440" height="900">
  </picture>
</section>

<section class="wrap">
  <h2>What it compares</h2>
  <dl class="plain">
    <dt>Text</dt><dd>Aligned panes with word-level highlights, per-line copy arrows, synchronized scrolling, and rules for whitespace, case and blank lines.</dd>
    <dt>Folders</dt><dd>Byte, CRC-32 or rules-based comparison with rolled-up statuses and filters. The tree is virtualized, so large trees stay fast. Sync and merge folders, or snapshot one to verify later.</dd>
    <dt>Three-way merge</dt><dd>Real diff3 with a review queue. One-sided edits resolve themselves, conflicts are listed, and the output pane is editable as you decide.</dd>
    <dt>Everything else</dt><dd>Hex, tables (CSV, TSV, XLSX), pictures, patches and archives, each opened in the right view from the file format.</dd>
  </dl>
  <p>See <a href="${prefix}guides/what-is-compared.html">what is compared</a> and <a href="${prefix}guides/why-equal.html">why two files count as equal</a>.</p>
</section>

<section class="wrap split">
  <div>
    <h2>Built for scripts</h2>
    <p>The CLI shares the engine with the app, so the same inputs always give the same verdict. Exit codes say what happened; <code>--json</code> gives a stable envelope.</p>
    <p>Chain commands in a script file, run recipes, or wire TwinCraft into <code>git difftool</code> and <code>git mergetool</code>.</p>
    <p><a href="${prefix}reference/automation.html">Automation and the CLI</a> · <a href="${prefix}reference/os-integration.html">Opening from your OS</a></p>
  </div>
  <pre class="term" aria-label="Example commands"><code>twincraft compare left/ right/ --fail-on=different
twincraft merge mine.txt base.txt theirs.txt \\
  --output merged.txt
twincraft sync left/ right/ --mode mirror-right --dry-run
twincraft report left/ right/ --output report.html
twincraft @nightly.txt left/ right/</code></pre>
</section>

<section class="wrap">
  <h2>Careful by default</h2>
  <p>TwinCraft never claims a comparison or an operation happened when it did not. It shows the method, the error and what was skipped. There are no silent overwrites, no deletes without confirmation, and sync never copies an older file over a newer one.</p>
  <p>Everything runs locally. The desktop app uses context isolation, a sandbox and a strict content security policy. Every core workflow works from the keyboard; see <a href="${prefix}reference/accessibility.html">accessibility</a> and <a href="${prefix}guides/storage-and-privacy.html">storage and privacy</a>.</p>
</section>

<section class="wrap">
  <h2>Get it</h2>
  <p><a href="${prefix}app/index.html">Use it in the browser</a> with nothing to install. Folder picking works in every modern browser; writing back to disk needs Chromium or the desktop app.</p>
  <p>Linux packages (AppImage and deb) are attached to each <a href="${REPO}/releases">release</a>. To build for macOS, Linux or Windows from source, follow the <a href="${REPO}#get-started">instructions in the README</a>.</p>
</section>
</main>`;
  return shell({
    title: "TwinCraft: compare and merge files, folders, tables and pictures",
    description: "Compare and merge files, folders, tables and pictures in the browser or as a desktop app, with a headless CLI.",
    prefix,
    body,
    active: "",
    bodyClass: "home",
  });
}

function write(rel, content) {
  const file = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** Verifies every relative href/src exists in the output and every `#anchor` resolves. */
export function checkLinks(dir) {
  const errors = [];
  const htmlFiles = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === "app") continue; // the app bundle is not our content
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith(".html")) htmlFiles.push(p);
    }
  };
  walk(dir);
  const idsOf = new Map();
  const ids = (file) => {
    if (!idsOf.has(file)) idsOf.set(file, new Set([...fs.readFileSync(file, "utf8").matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])));
    return idsOf.get(file);
  };
  for (const file of htmlFiles) {
    const html = fs.readFileSync(file, "utf8");
    for (const m of html.matchAll(/(?:href|src|srcset)="([^"]+)"/g)) {
      const ref = m[1];
      if (/^(https?:|mailto:)/.test(ref)) continue;
      const [target, hash] = ref.split("#");
      const resolved = target ? path.resolve(path.dirname(file), target) : file;
      const isAppEntry = resolved.startsWith(path.join(dir, "app"));
      if (isAppEntry) continue;
      if (!fs.existsSync(resolved)) {
        errors.push(`${path.relative(dir, file)}: missing ${ref}`);
        continue;
      }
      if (hash && resolved.endsWith(".html") && !ids(resolved).has(hash)) {
        errors.push(`${path.relative(dir, file)}: no anchor #${hash} in ${path.relative(dir, resolved)}`);
      }
    }
  }
  return errors;
}

function main() {
  fs.rmSync(OUT, { recursive: true, force: true });
  const pages = loadPages();
  const bySrc = new Map(pages.map((p) => [p.src, p]));
  const byTopic = new Map(pages.map((p) => [p.topicId, p]));

  for (const p of pages) write(p.out, docPage(p, pages, bySrc, byTopic));
  write("index.html", landing());
  write("404.html", shell({ title: "Page not found · TwinCraft", description: "Page not found.", prefix: "", body: `<main id="main" class="wrap"><h1>Page not found</h1><p>Try the <a href="index.html">home page</a> or the <a href="guides/getting-started.html">guide</a>.</p></main>`, active: "", bodyClass: "doc" }));

  fs.mkdirSync(path.join(OUT, "assets"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "site/style.css"), path.join(OUT, "assets/style.css"));
  fs.copyFileSync(path.join(ROOT, "public/twincraft.svg"), path.join(OUT, "assets/twincraft.svg"));
  for (const f of ["text-compare-light.png", "text-compare-dark.png"]) {
    fs.copyFileSync(path.join(ROOT, "docs/images", f), path.join(OUT, "assets", f));
  }
  fs.writeFileSync(path.join(OUT, ".nojekyll"), "");

  if (process.argv.includes("--app")) {
    const dist = path.join(ROOT, "dist");
    if (!fs.existsSync(path.join(dist, "index.html"))) throw new Error("--app needs `vite build` first (dist/index.html missing).");
    fs.cpSync(dist, path.join(OUT, "app"), { recursive: true });
  } else {
    // Without the app bundle the "Web app" links would dangle in a local preview.
    write("app/index.html", `<!doctype html><meta charset="utf-8"><title>Web app</title><p>Build with --app to include the web app.</p>`);
  }

  const errors = checkLinks(OUT);
  if (errors.length) {
    console.error(errors.join("\n"));
    console.error(`\nbuild-docs: ${errors.length} broken link(s).`);
    process.exit(1);
  }
  console.log(`build-docs: ${pages.length} pages + home written to site-dist/`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
