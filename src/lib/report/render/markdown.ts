/**
 * Markdown report renderer (#25). Escapes pipes and HTML-unsafe sequences in cells.
 */
import {
  escapeMarkdownCell,
  escapeMarkdownText,
  formatCellValue,
  makeTruncationNotice,
  safeFenceFor,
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

const MD_BATCH_SIZE = 500;

function renderHeaderMarkdown(doc: Pick<ReportDocument, "meta" | "summary">): string {
  const { meta, summary } = doc;
  const out: string[] = [];
  out.push(`# ${escapeMarkdownText(meta.title)}`);
  out.push("");
  out.push(`- **View**: ${escapeMarkdownText(meta.view)}`);
  out.push(`- **Generated**: ${escapeMarkdownText(meta.generatedAt)}`);
  out.push(`- **App Version**: TwinCraft ${escapeMarkdownText(meta.appVersion)}`);
  if (meta.sessionName) out.push(`- **Session**: ${escapeMarkdownText(meta.sessionName)}`);
  if (meta.base) out.push(`- **Base**: \`${escapeMarkdownText(meta.base)}\``);
  if (meta.left) out.push(`- **Left**: \`${escapeMarkdownText(meta.left)}\``);
  if (meta.right) out.push(`- **Right**: \`${escapeMarkdownText(meta.right)}\``);
  if (meta.output) out.push(`- **Output**: \`${escapeMarkdownText(meta.output)}\``);
  if (meta.rulesSummary.length > 0) {
    out.push(`- **Rules**: ${meta.rulesSummary.map(escapeMarkdownText).join("; ")}`);
  }
  out.push("");
  out.push("## Summary");
  out.push("");
  out.push("| Metric | Count |");
  out.push("| --- | ---: |");
  out.push(`| Equal | ${summary.equal} |`);
  out.push(`| Different | ${summary.different} |`);
  out.push(`| Added | ${summary.added} |`);
  out.push(`| Removed | ${summary.removed} |`);
  out.push(`| Modified | ${summary.modified} |`);
  out.push(`| Errors | ${summary.errors} |`);
  if (summary.conflicts !== undefined) {
    out.push(`| Conflicts | ${summary.conflicts} |`);
  }
  if (summary.unimportant !== undefined && summary.unimportant > 0) {
    out.push(`| Unimportant | ${summary.unimportant} |`);
  }
  out.push("");
  return out.join("\n");
}

function renderBlockMarkdown(block: ReportBlock, opts: ReportOptions): string {
  if (block.kind === "notice") {
    return `> ${escapeMarkdownText(block.text ?? "").replace(/\n/g, "\n> ")}\n\n`;
  }
  if (block.kind === "image") {
    const safeUrl = sanitizeImageDataUrl(block.dataUrl);
    if (!safeUrl) return "";
    const alt = escapeMarkdownText(block.alt ?? "Difference image");
    return `![${alt}](${safeUrl})\n\n`;
  }
  if (block.kind === "pre") {
    const body = block.text ?? "";
    const fence = safeFenceFor(body);
    return `${fence}\n${body}\n${fence}\n\n`;
  }
  if (block.kind === "text-side-by-side" && block.lines) {
    const out: string[] = [];
    if (opts.includeLineNumbers) {
      out.push("| L# | Left | Δ | R# | Right |");
      out.push("| ---: | --- | :---: | ---: | --- |");
    } else {
      out.push("| Left | Δ | Right |");
      out.push("| --- | :---: | --- |");
    }
    for (const l of block.lines) {
      const leftTxt = escapeMarkdownCell(l.leftText ?? "");
      const rightTxt = escapeMarkdownCell(l.rightText ?? "");
      const marker = escapeMarkdownCell(l.marker);
      if (opts.includeLineNumbers) {
        out.push(`| ${l.leftNum ?? ""} | ${leftTxt} | ${marker} | ${l.rightNum ?? ""} | ${rightTxt} |`);
      } else {
        out.push(`| ${leftTxt} | ${marker} | ${rightTxt} |`);
      }
    }
    out.push("");
    return out.join("\n") + "\n";
  }
  if (block.lines) {
    const lines = block.lines.map((l) => {
      if (l.status === "hunk") return l.text ?? "";
      const numPrefix = opts.includeLineNumbers
        ? `${String(l.leftNum ?? "").padStart(4)} ${String(l.rightNum ?? "").padStart(4)} `
        : "";
      return `${numPrefix}${l.marker} ${l.text ?? ""}`;
    });
    const body = lines.join("\n");
    const fence = safeFenceFor(body);
    return `${fence}diff\n${body}\n${fence}\n\n`;
  }
  return "";
}

function* yieldSectionMarkdown(section: ReportSection, opts: ReportOptions): Generator<string> {
  yield `## ${escapeMarkdownText(section.title)}\n\n`;
  if (section.description) {
    yield `${escapeMarkdownText(section.description)}\n\n`;
  }
  if (section.blocks) {
    for (const b of section.blocks) {
      const rendered = renderBlockMarkdown(b, opts);
      if (rendered) yield rendered;
    }
  }
  if (section.columns && section.rows) {
    const header = `| ${section.columns.map((c) => escapeMarkdownCell(c.label)).join(" | ")} |`;
    const sep = `| ${section.columns
      .map((c) => (c.align === "right" ? "---:" : c.align === "center" ? ":---:" : "---"))
      .join(" | ")} |`;
    yield `${header}\n${sep}\n`;

    for (let i = 0; i < section.rows.length; i += MD_BATCH_SIZE) {
      const batch = section.rows.slice(i, i + MD_BATCH_SIZE);
      const lines = batch.map(
        (row) =>
          `| ${section.columns!.map((c) => escapeMarkdownCell(formatCellValue(row.cells[c.id]))).join(" | ")} |`
      );
      yield lines.join("\n") + "\n";
    }
    yield "\n";
  }
  const notice = makeTruncationNotice(section);
  if (notice) {
    yield `> **Note:** ${notice}\n\n`;
  }
}

export async function* streamMarkdownChunks(
  doc: ReportDocument | ReportStreamDocument,
  optsInput?: Partial<ReportOptions>
): AsyncGenerator<string> {
  const opts = resolveReportOptions(optsInput);
  yield renderHeaderMarkdown(doc);
  for await (const section of doc.sections) {
    for (const chunk of yieldSectionMarkdown(section, opts)) {
      yield chunk;
    }
  }
}

export function renderMarkdown(
  doc: ReportDocument,
  optsInput?: Partial<ReportOptions>
): string {
  const opts = resolveReportOptions(optsInput);
  const parts: string[] = [renderHeaderMarkdown(doc)];
  for (const section of doc.sections) {
    for (const chunk of yieldSectionMarkdown(section, opts)) {
      parts.push(chunk);
    }
  }
  return parts.join("");
}
