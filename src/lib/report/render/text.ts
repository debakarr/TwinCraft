/**
 * Plain-text report renderer (#25). Fixed-width summary, 100-column line wrapping,
 * and zero ANSI escape sequences by default.
 */
import {
  formatCellValue,
  makeTruncationNotice,
  sanitizePlainText,
} from "../escape";
import {
  resolveReportOptions,
  type ReportBlock,
  type ReportDocument,
  type ReportOptions,
  type ReportSection,
  type ReportStreamDocument,
} from "../types";

export const PLAIN_TEXT_WRAP_WIDTH = 100;

export function wrapLineToWidth(line: string, width = PLAIN_TEXT_WRAP_WIDTH): string[] {
  const clean = sanitizePlainText(line, false);
  if (clean.length <= width) return [clean];
  const out: string[] = [];
  let pos = 0;
  while (pos < clean.length) {
    if (clean.length - pos <= width) {
      out.push(clean.slice(pos));
      break;
    }
    let splitAt = clean.lastIndexOf(" ", pos + width);
    if (splitAt <= pos) splitAt = pos + width;
    out.push(clean.slice(pos, splitAt).trimEnd());
    pos = clean[splitAt] === " " ? splitAt + 1 : splitAt;
  }
  return out;
}

function wrapParagraph(text: string, width = PLAIN_TEXT_WRAP_WIDTH): string[] {
  const normalized = sanitizePlainText(text, true);
  const out: string[] = [];
  for (const rawLine of normalized.split(/\r?\n/)) {
    out.push(...wrapLineToWidth(rawLine, width));
  }
  return out;
}

function renderHeaderPlainText(doc: Pick<ReportDocument, "meta" | "summary">): string {
  const { meta, summary } = doc;
  const out: string[] = [];
  const title = sanitizePlainText(meta.title);
  out.push(title);
  out.push("=".repeat(Math.min(PLAIN_TEXT_WRAP_WIDTH, Math.max(12, title.length))));
  out.push(`View        : ${sanitizePlainText(meta.view)}`);
  out.push(`Generated   : ${sanitizePlainText(meta.generatedAt)}`);
  out.push(`App Version : TwinCraft ${sanitizePlainText(meta.appVersion)}`);
  if (meta.sessionName) out.push(`Session     : ${sanitizePlainText(meta.sessionName)}`);
  if (meta.base) out.push(...wrapLineToWidth(`Base        : ${meta.base}`));
  if (meta.left) out.push(...wrapLineToWidth(`Left        : ${meta.left}`));
  if (meta.right) out.push(...wrapLineToWidth(`Right       : ${meta.right}`));
  if (meta.output) out.push(...wrapLineToWidth(`Output      : ${meta.output}`));
  if (meta.rulesSummary.length > 0) {
    out.push(...wrapLineToWidth(`Rules       : ${meta.rulesSummary.join("; ")}`));
  }
  out.push("");
  out.push("Summary");
  out.push("-------");
  out.push(
    `Equal: ${String(summary.equal).padEnd(8)} Different: ${String(summary.different).padEnd(8)} Added: ${String(summary.added).padEnd(8)} Removed: ${String(summary.removed).padEnd(8)}`
  );
  const row2 = [
    `Modified: ${String(summary.modified).padEnd(8)}`,
    `Errors: ${String(summary.errors).padEnd(8)}`,
  ];
  if (summary.conflicts !== undefined) row2.push(`Conflicts: ${String(summary.conflicts).padEnd(8)}`);
  if (summary.unimportant !== undefined && summary.unimportant > 0) {
    row2.push(`Unimportant: ${summary.unimportant}`);
  }
  out.push(row2.join(" "));
  out.push("");
  return out.join("\n") + "\n";
}

function renderBlockPlainText(block: ReportBlock, opts: ReportOptions): string {
  const out: string[] = [];
  if (block.kind === "notice") {
    for (const line of wrapParagraph(block.text ?? "")) {
      out.push(`[!] ${line}`);
    }
    out.push("");
    return out.join("\n") + "\n";
  }
  if (block.kind === "image") {
    out.push(...wrapLineToWidth(`[Image: ${block.alt ?? "Difference visualization"} (${block.width ?? 0}x${block.height ?? 0})]`));
    out.push("");
    return out.join("\n") + "\n";
  }
  if (block.kind === "pre") {
    for (const line of wrapParagraph(block.text ?? "")) {
      out.push(line);
    }
    out.push("");
    return out.join("\n") + "\n";
  }
  if (block.kind === "text-side-by-side" && block.lines) {
    for (const l of block.lines) {
      const leftStr = `${opts.includeLineNumbers ? `${String(l.leftNum ?? "").padStart(4)} ` : ""}${sanitizePlainText(l.leftText ?? "")}`;
      const rightStr = `${opts.includeLineNumbers ? `${String(l.rightNum ?? "").padStart(4)} ` : ""}${sanitizePlainText(l.rightText ?? "")}`;
      const combined = `${leftStr.slice(0, 46).padEnd(46)} | ${l.marker} | ${rightStr}`;
      out.push(...wrapLineToWidth(combined));
    }
    out.push("");
    return out.join("\n") + "\n";
  }
  if (block.lines) {
    for (const l of block.lines) {
      if (l.status === "hunk") {
        out.push(...wrapLineToWidth(l.text ?? ""));
        continue;
      }
      const numPrefix = opts.includeLineNumbers
        ? `${String(l.leftNum ?? "").padStart(4)} ${String(l.rightNum ?? "").padStart(4)} `
        : "";
      out.push(...wrapLineToWidth(`${numPrefix}${l.marker} ${l.text ?? ""}`));
    }
    out.push("");
    return out.join("\n") + "\n";
  }
  return "";
}

function* yieldSectionPlainText(section: ReportSection, opts: ReportOptions): Generator<string> {
  const title = sanitizePlainText(section.title);
  yield `${title}\n${"-".repeat(Math.min(PLAIN_TEXT_WRAP_WIDTH, Math.max(8, title.length)))}\n`;
  if (section.description) {
    yield wrapParagraph(section.description).join("\n") + "\n\n";
  }
  if (section.blocks) {
    for (const b of section.blocks) {
      const rendered = renderBlockPlainText(b, opts);
      if (rendered) yield rendered;
    }
  }
  if (section.columns && section.rows) {
    const cols = section.columns;
    // Compute compact fixed widths bounded to fit 100 columns when feasible
    const sampleCount = Math.min(section.rows.length, 200);
    const widths = cols.map((col) => {
      let maxW = sanitizePlainText(col.label).length;
      for (let i = 0; i < sampleCount; i++) {
        const len = sanitizePlainText(formatCellValue(section.rows![i].cells[col.id])).length;
        if (len > maxW) maxW = len;
      }
      return Math.min(36, Math.max(4, maxW));
    });

    const formatRow = (vals: string[]) =>
      wrapLineToWidth(
        vals
          .map((v, idx) => {
            const clean = sanitizePlainText(v);
            const w = widths[idx];
            return cols[idx].align === "right" ? clean.padStart(w) : clean.padEnd(w);
          })
          .join(" | ")
      ).join("\n");

    yield formatRow(cols.map((c) => c.label)) + "\n";
    yield wrapLineToWidth(widths.map((w) => "-".repeat(w)).join("-+-")).join("\n") + "\n";
    for (const row of section.rows) {
      yield formatRow(cols.map((c) => formatCellValue(row.cells[c.id]))) + "\n";
    }
    yield "\n";
  }
  const notice = makeTruncationNotice(section);
  if (notice) {
    yield wrapLineToWidth(`[Notice] ${notice}`).join("\n") + "\n\n";
  }
}

export async function* streamPlainTextChunks(
  doc: ReportDocument | ReportStreamDocument,
  optsInput?: Partial<ReportOptions>
): AsyncGenerator<string> {
  const opts = resolveReportOptions(optsInput);
  yield renderHeaderPlainText(doc);
  for await (const section of doc.sections) {
    for (const chunk of yieldSectionPlainText(section, opts)) {
      yield chunk;
    }
  }
}

export function renderPlainText(
  doc: ReportDocument,
  optsInput?: Partial<ReportOptions>
): string {
  const opts = resolveReportOptions(optsInput);
  const parts: string[] = [renderHeaderPlainText(doc)];
  for (const section of doc.sections) {
    for (const chunk of yieldSectionPlainText(section, opts)) {
      parts.push(chunk);
    }
  }
  return parts.join("");
}
