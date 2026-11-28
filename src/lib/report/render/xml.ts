/**
 * XML report renderer: a plain, well-formed mirror of the report model for
 * tools that prefer XML over JSON. Like the JSON renderer it never embeds image
 * data URLs, and it streams sections so large reports stay bounded.
 */
import {
  REPORT_VERSION,
  type ReportBlock,
  type ReportDocument,
  type ReportSection,
  type ReportStreamDocument,
} from "../types";

// Characters XML 1.0 forbids (control codes except tab, LF, CR) are dropped.
const INVALID_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g;

export function escapeXml(value: unknown): string {
  return String(value ?? "")
    .replace(INVALID_XML, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Attribute list from the defined entries of `attrs`. */
function attrs(values: Record<string, unknown>): string {
  return Object.entries(values)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => ` ${k}="${escapeXml(v)}"`)
    .join("");
}

function blockXml(block: ReportBlock): string {
  const head = `      <block${attrs({ id: block.id, kind: block.kind, title: block.title })}`;
  if (block.kind === "image") return `${head}${attrs({ alt: block.alt, width: block.width, height: block.height })}/>\n`;
  const inner: string[] = [];
  if (block.text !== undefined) inner.push(`        <text>${escapeXml(block.text)}</text>\n`);
  for (const l of block.lines ?? []) {
    inner.push(
      `        <line${attrs({ marker: l.marker, status: l.status, leftNum: l.leftNum, rightNum: l.rightNum })}>` +
        (l.text !== undefined ? `<text>${escapeXml(l.text)}</text>` : "") +
        (l.leftText != null ? `<left>${escapeXml(l.leftText)}</left>` : "") +
        (l.rightText != null ? `<right>${escapeXml(l.rightText)}</right>` : "") +
        `</line>\n`
    );
  }
  return `${head}>\n${inner.join("")}      </block>\n`;
}

export function sectionXml(section: ReportSection): string {
  const out: string[] = [
    `    <section${attrs({
      id: section.id,
      title: section.title,
      truncated: section.truncated,
      totalRowsBeforeCap: section.totalRowsBeforeCap,
      riskLevel: section.riskLevel,
    })}>\n`,
  ];
  if (section.description) out.push(`      <description>${escapeXml(section.description)}</description>\n`);
  const cols = section.columns ?? [];
  if (cols.length > 0) {
    out.push(
      `      <columns>${cols.map((c) => `<column${attrs({ id: c.id, label: c.label, align: c.align })}/>`).join("")}</columns>\n`
    );
  }
  if (section.rows) {
    out.push("      <rows>\n");
    for (const row of section.rows) {
      const cells = cols
        .map((c) => `<cell column="${escapeXml(c.id)}">${escapeXml(row.cells[c.id])}</cell>`)
        .join("");
      out.push(`        <row${attrs({ id: row.id, status: row.status })}>${cells}</row>\n`);
    }
    out.push("      </rows>\n");
  }
  for (const block of section.blocks ?? []) out.push(blockXml(block));
  out.push("    </section>\n");
  return out.join("");
}

function headerXml(doc: ReportDocument | ReportStreamDocument): string {
  const m = doc.meta;
  const s = doc.summary;
  const extras = Object.entries(s.extras ?? {})
    .map(([k, v]) => `<extra name="${escapeXml(k)}">${escapeXml(v)}</extra>`)
    .join("");
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<report${attrs({ reportVersion: REPORT_VERSION })}>\n` +
    `  <meta${attrs({
      title: m.title,
      generatedAt: m.generatedAt,
      appVersion: m.appVersion,
      view: m.view,
      sessionName: m.sessionName,
      left: m.left,
      right: m.right,
      base: m.base,
      output: m.output,
    })}>${m.rulesSummary.map((r) => `<rule>${escapeXml(r)}</rule>`).join("")}</meta>\n` +
    `  <summary${attrs({
      equal: s.equal,
      different: s.different,
      added: s.added,
      removed: s.removed,
      modified: s.modified,
      errors: s.errors,
      conflicts: s.conflicts,
      unimportant: s.unimportant,
      totalBytesLeft: s.totalBytesLeft,
      totalBytesRight: s.totalBytesRight,
    })}>${extras}</summary>\n` +
    `  <sections>\n`
  );
}

const FOOTER = "  </sections>\n</report>\n";

export async function* streamXmlChunks(doc: ReportDocument | ReportStreamDocument): AsyncGenerator<string> {
  yield headerXml(doc);
  for await (const section of doc.sections) yield sectionXml(section);
  yield FOOTER;
}

export function renderXml(doc: ReportDocument): string {
  return headerXml(doc) + doc.sections.map(sectionXml).join("") + FOOTER;
}
