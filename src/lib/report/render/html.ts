/**
 * Self-contained HTML report renderer with streaming Blob/chunk support (#25).
 *
 * Security invariants:
 * - Zero `<script>`, zero inline event handlers, zero external CSS/fonts/images.
 * - Every user-controlled string is HTML-escaped via `escapeHtml`.
 * - Image data URLs are validated with `sanitizeImageDataUrl` (PNG/JPEG/WebP only).
 * - Print-friendly `@media print` styles with repeated `<thead>` and page-break rules.
 */
import {
  escapeHtml,
  makeTruncationNotice,
  sanitizeImageDataUrl,
} from "../escape";
import {
  resolveReportOptions,
  type ReportBlock,
  type ReportDocument,
  type ReportOptions,
  type ReportSection,
  type ReportStreamDocument,
} from "../types";

const HTML_CHUNK_BATCH_SIZE = 500;

function buildHtmlCss(color: boolean): string {
  const addedBg = color ? "#ecfdf5" : "#f5f5f5";
  const addedFg = color ? "#065f46" : "#111827";
  const removedBg = color ? "#fef2f2" : "#f5f5f5";
  const removedFg = color ? "#991b1b" : "#111827";
  const modBg = color ? "#fffbeb" : "#f5f5f5";
  const modFg = color ? "#92400e" : "#111827";
  const conflictBg = color ? "#fef2f2" : "#eeeeee";
  const conflictBorder = color ? "#ef4444" : "#374151";
  const hunkBg = color ? "#eff6ff" : "#f3f4f6";
  const hunkFg = color ? "#1d4ed8" : "#111827";

  return `
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      margin: 24px;
      color: #111827;
      background: #ffffff;
      line-height: 1.45;
      font-size: 13px;
    }
    header.report-header {
      border-bottom: 2px solid #e5e7eb;
      padding-bottom: 14px;
      margin-bottom: 18px;
    }
    h1 { margin: 0 0 8px 0; font-size: 20px; font-weight: 700; }
    h2 { margin: 0; font-size: 15px; font-weight: 600; }
    .meta-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 6px 16px;
      font-size: 12px;
      color: #374151;
    }
    .meta-item strong { color: #111827; }
    .meta-path { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-all; }
    .rules-list { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
    .rule-pill {
      display: inline-block;
      border: 1px solid #d1d5db;
      background: #f9fafb;
      border-radius: 999px;
      padding: 2px 9px;
      font-size: 11px;
      color: #374151;
    }
    .summary-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      margin: 0 0 18px 0;
    }
    .stat-card {
      border: 1px solid #e5e7eb;
      border-radius: 8px;
      padding: 8px 12px;
      min-width: 100px;
      background: #f9fafb;
    }
    .stat-card.risk { border-color: ${conflictBorder}; background: ${conflictBg}; }
    .stat-label { font-size: 11px; color: #6b7280; text-transform: uppercase; letter-spacing: 0.03em; }
    .stat-val { font-size: 16px; font-weight: 700; font-variant-numeric: tabular-nums; }
    details.report-section {
      border: 1px solid #e5e7eb;
      border-radius: 8px;
      margin-bottom: 16px;
      background: #ffffff;
    }
    details.report-section.risk-high { border-color: ${conflictBorder}; }
    details.report-section.risk-warning { border-color: #f59e0b; }
    summary.section-summary {
      cursor: pointer;
      padding: 10px 14px;
      background: #f9fafb;
      border-bottom: 1px solid #e5e7eb;
      font-weight: 600;
      font-size: 14px;
      list-style: none;
    }
    .section-body { padding: 12px 14px; }
    .section-desc { margin: 0 0 10px 0; color: #4b5563; font-size: 12px; }
    .table-wrap { overflow-x: auto; }
    table { border-collapse: collapse; width: 100%; font-size: 12px; }
    thead { display: table-header-group; }
    th, td {
      border: 1px solid #e5e7eb;
      padding: 5px 8px;
      vertical-align: top;
      text-align: left;
      word-break: break-word;
    }
    th { background: #f3f4f6; font-weight: 600; color: #111827; }
    .align-right { text-align: right; font-variant-numeric: tabular-nums; }
    .align-center { text-align: center; }
    tr.status-added, tr.status-right_only, tr.status-folder_right_only { background: ${addedBg}; color: ${addedFg}; }
    tr.status-removed, tr.status-left_only, tr.status-folder_left_only { background: ${removedBg}; color: ${removedFg}; }
    tr.status-modified, tr.status-different, tr.status-folder_different, tr.status-left_newer, tr.status-right_newer { background: ${modBg}; color: ${modFg}; }
    tr.status-conflict, tr.status-error, tr.status-folder_error { background: ${conflictBg}; }
    pre.diff-block {
      margin: 0 0 12px 0;
      padding: 8px 0;
      border: 1px solid #e5e7eb;
      border-radius: 6px;
      background: #fafafa;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      overflow-x: auto;
      white-space: pre;
    }
    .diff-line { display: block; padding: 1px 10px; }
    .diff-lno { display: inline-block; min-width: 44px; color: #6b7280; user-select: none; padding-right: 8px; text-align: right; }
    .diff-marker { display: inline-block; width: 16px; font-weight: 700; }
    .diff-line.line-added { background: ${addedBg}; color: ${addedFg}; }
    .diff-line.line-removed { background: ${removedBg}; color: ${removedFg}; }
    .diff-line.line-modified { background: ${modBg}; color: ${modFg}; }
    .diff-line.line-conflict { background: ${conflictBg}; }
    .diff-line.line-hunk { background: ${hunkBg}; color: ${hunkFg}; font-weight: 600; }
    .diff-line.line-unimportant { color: #6b7280; }
    .notice-box {
      border: 1px solid #f59e0b;
      background: #fffbeb;
      color: #92400e;
      border-radius: 6px;
      padding: 8px 12px;
      margin-bottom: 10px;
      white-space: pre-wrap;
    }
    .truncation-notice {
      margin-top: 10px;
      padding: 7px 10px;
      border-radius: 6px;
      border: 1px solid #f59e0b;
      background: #fffbeb;
      color: #92400e;
      font-size: 12px;
    }
    .diff-image-wrap img { max-width: 100%; height: auto; border: 1px solid #e5e7eb; border-radius: 6px; }
    @media print {
      body { margin: 8mm; font-size: 11px; }
      details.report-section { break-inside: auto; border-color: #d1d5db; }
      details.report-section:not([open]) > .section-body { display: block; }
      tr, .notice-box, .stat-card { break-inside: avoid; }
      thead { display: table-header-group; }
      pre.diff-block { white-space: pre-wrap; word-break: break-all; }
    }
  `;
}

function renderHtmlHeader(doc: Pick<ReportDocument, "meta" | "summary">, opts: ReportOptions): string {
  const { meta, summary } = doc;
  const metaItems: string[] = [
    `<div class="meta-item"><strong>View:</strong> ${escapeHtml(meta.view)}</div>`,
    `<div class="meta-item"><strong>Generated:</strong> ${escapeHtml(meta.generatedAt)}</div>`,
    `<div class="meta-item"><strong>App Version:</strong> TwinCraft ${escapeHtml(meta.appVersion)}</div>`,
  ];
  if (meta.sessionName) {
    metaItems.push(`<div class="meta-item"><strong>Session:</strong> ${escapeHtml(meta.sessionName)}</div>`);
  }
  if (meta.base) {
    metaItems.push(`<div class="meta-item"><strong>Base:</strong> <span class="meta-path">${escapeHtml(meta.base)}</span></div>`);
  }
  if (meta.left) {
    metaItems.push(`<div class="meta-item"><strong>Left:</strong> <span class="meta-path">${escapeHtml(meta.left)}</span></div>`);
  }
  if (meta.right) {
    metaItems.push(`<div class="meta-item"><strong>Right:</strong> <span class="meta-path">${escapeHtml(meta.right)}</span></div>`);
  }
  if (meta.output) {
    metaItems.push(`<div class="meta-item"><strong>Output:</strong> <span class="meta-path">${escapeHtml(meta.output)}</span></div>`);
  }

  const rulesHtml =
    meta.rulesSummary.length > 0
      ? `<div class="rules-list">${meta.rulesSummary.map((r) => `<span class="rule-pill">${escapeHtml(r)}</span>`).join("")}</div>`
      : "";

  const cards: Array<{ label: string; value: number | string; risk?: boolean }> = [
    { label: "Equal", value: summary.equal },
    { label: "Different", value: summary.different },
    { label: "Added", value: summary.added },
    { label: "Removed", value: summary.removed },
    { label: "Modified", value: summary.modified },
    { label: "Errors", value: summary.errors, risk: summary.errors > 0 },
  ];
  if (summary.conflicts !== undefined) {
    cards.push({ label: "Conflicts", value: summary.conflicts, risk: summary.conflicts > 0 });
  }
  if (summary.unimportant !== undefined && summary.unimportant > 0) {
    cards.push({ label: "Unimportant", value: summary.unimportant });
  }

  const summaryHtml = cards
    .map(
      (c) =>
        `<div class="stat-card${c.risk ? " risk" : ""}"><div class="stat-label">${escapeHtml(c.label)}</div><div class="stat-val">${escapeHtml(c.value)}</div></div>`
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;" />
<title>${escapeHtml(meta.title)}</title>
<style>${buildHtmlCss(opts.color)}</style>
</head>
<body>
<header class="report-header">
  <h1>${escapeHtml(meta.title)}</h1>
  <div class="meta-grid">${metaItems.join("")}</div>
  ${rulesHtml}
</header>
<section class="summary-bar" aria-label="Summary">${summaryHtml}</section>
<main>
`;
}

function renderBlockHtml(block: ReportBlock, opts: ReportOptions): string {
  if (block.kind === "notice") {
    return `<div class="notice-box">${escapeHtml(block.text ?? "")}</div>`;
  }
  if (block.kind === "image") {
    const safeUrl = sanitizeImageDataUrl(block.dataUrl);
    if (!safeUrl) return "";
    return `<figure class="diff-image-wrap"><img src="${safeUrl}" alt="${escapeHtml(block.alt ?? "Difference image")}" />${
      block.alt ? `<figcaption>${escapeHtml(block.alt)}</figcaption>` : ""
    }</figure>`;
  }
  if (block.kind === "pre") {
    return `<pre class="diff-block">${escapeHtml(block.text ?? "")}</pre>`;
  }
  if (block.kind === "text-side-by-side" && block.lines) {
    const rows = block.lines
      .map((l) => {
        const cls = l.status ? `status-${escapeHtml(l.status)}` : "";
        return `<tr class="${cls}">${
          opts.includeLineNumbers
            ? `<td class="align-right">${l.leftNum ?? ""}</td>`
            : ""
        }<td><code>${escapeHtml(l.leftText ?? "")}</code></td><td class="align-center">${escapeHtml(l.marker)}</td>${
          opts.includeLineNumbers
            ? `<td class="align-right">${l.rightNum ?? ""}</td>`
            : ""
        }<td><code>${escapeHtml(l.rightText ?? "")}</code></td></tr>`;
      })
      .join("\n");
    return `<div class="table-wrap"><table><thead><tr>${
      opts.includeLineNumbers ? '<th class="align-right">L#</th>' : ""
    }<th>Left</th><th class="align-center">Δ</th>${
      opts.includeLineNumbers ? '<th class="align-right">R#</th>' : ""
    }<th>Right</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }
  if (block.lines) {
    const linesHtml = block.lines
      .map((l) => {
        const cls = l.status ? ` line-${escapeHtml(l.status)}` : "";
        const lno = opts.includeLineNumbers
          ? `<span class="diff-lno">${l.leftNum ?? ""}</span><span class="diff-lno">${l.rightNum ?? ""}</span>`
          : "";
        return `<span class="diff-line${cls}">${lno}<span class="diff-marker">${escapeHtml(l.marker)}</span>${escapeHtml(l.text ?? "")}</span>`;
      })
      .join("\n");
    return `<pre class="diff-block">${linesHtml}</pre>`;
  }
  return "";
}

function* yieldSectionHtml(section: ReportSection, opts: ReportOptions): Generator<string> {
  const riskClass = section.riskLevel ? ` risk-${escapeHtml(section.riskLevel)}` : "";
  yield `<details class="report-section${riskClass}" open>\n<summary class="section-summary">${escapeHtml(section.title)}</summary>\n<div class="section-body">\n`;
  if (section.description) {
    yield `<p class="section-desc">${escapeHtml(section.description)}</p>\n`;
  }

  if (section.blocks) {
    for (const block of section.blocks) {
      yield renderBlockHtml(block, opts);
      yield "\n";
    }
  }

  if (section.columns && section.rows) {
    yield `<div class="table-wrap"><table>\n<thead><tr>${section.columns
      .map(
        (col) =>
          `<th class="${col.align ? `align-${escapeHtml(col.align)}` : ""}">${escapeHtml(col.label)}</th>`
      )
      .join("")}</tr></thead>\n<tbody>\n`;

    for (let i = 0; i < section.rows.length; i += HTML_CHUNK_BATCH_SIZE) {
      const batch = section.rows.slice(i, i + HTML_CHUNK_BATCH_SIZE);
      const chunk = batch
        .map((row) => {
          const rowCls = row.status ? ` class="status-${escapeHtml(row.status)}"` : "";
          const tds = section
            .columns!.map((col) => {
              const alignCls = col.align ? ` class="align-${escapeHtml(col.align)}"` : "";
              const val = row.cells[col.id];
              const str = typeof val === "boolean" ? (val ? "Yes" : "No") : val ?? "";
              return `<td${alignCls}>${escapeHtml(str)}</td>`;
            })
            .join("");
          return `<tr${rowCls}>${tds}</tr>`;
        })
        .join("\n");
      yield chunk + "\n";
    }

    yield `</tbody>\n</table></div>\n`;
  }

  const notice = makeTruncationNotice(section);
  if (notice) {
    yield `<div class="truncation-notice">${escapeHtml(notice)}</div>\n`;
  }
  yield `</div>\n</details>\n`;
}

/** Stream self-contained HTML chunks so large reports never concatenate a single huge string. */
export async function* streamHtmlChunks(
  doc: ReportDocument | ReportStreamDocument,
  optsInput?: Partial<ReportOptions>
): AsyncGenerator<string> {
  const opts = resolveReportOptions(optsInput);
  yield renderHtmlHeader(doc, opts);
  for await (const section of doc.sections) {
    for (const chunk of yieldSectionHtml(section, opts)) {
      yield chunk;
    }
  }
  yield `</main>\n</body>\n</html>\n`;
}

/** Stream HTML directly into a `Blob` via chunk parts (avoids single giant string concatenation). */
export async function renderHtmlToBlob(
  doc: ReportDocument | ReportStreamDocument,
  optsInput?: Partial<ReportOptions>
): Promise<Blob> {
  const parts: BlobPart[] = [];
  for await (const chunk of streamHtmlChunks(doc, optsInput)) {
    parts.push(chunk);
  }
  return new Blob(parts, { type: "text/html;charset=utf-8" });
}

/** Stream HTML directly into a Web `WritableStream<Uint8Array>`. */
export async function writeHtmlToStream(
  doc: ReportDocument | ReportStreamDocument,
  writable: WritableStream<Uint8Array>,
  optsInput?: Partial<ReportOptions>
): Promise<void> {
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  try {
    for await (const chunk of streamHtmlChunks(doc, optsInput)) {
      await writer.write(encoder.encode(chunk));
    }
    await writer.close();
  } catch (err) {
    await writer.abort(err).catch(() => {});
    throw err;
  }
}

/** Synchronous HTML string renderer for materialized `ReportDocument`s. */
export function renderHtml(
  doc: ReportDocument,
  optsInput?: Partial<ReportOptions>
): string {
  const opts = resolveReportOptions(optsInput);
  const parts: string[] = [renderHtmlHeader(doc, opts)];
  for (const section of doc.sections) {
    for (const chunk of yieldSectionHtml(section, opts)) {
      parts.push(chunk);
    }
  }
  parts.push("</main>\n</body>\n</html>\n");
  return parts.join("");
}
