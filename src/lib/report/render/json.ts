/**
 * Stable machine-readable JSON report renderer (reportVersion: 1) (#25).
 *
 * Invariants:
 * - Never embeds image data URLs (`dataUrl`) in JSON output.
 * - `streamJsonChunks` streams sections/rows incrementally to avoid building one
 *   giant serialized string for 100k-row reports.
 */
import {
  REPORT_VERSION,
  type ReportBlock,
  type ReportDocument,
  type ReportSection,
  type ReportStreamDocument,
} from "../types";

const JSON_ROW_BATCH = 500;

function sanitizeBlockForJson(block: ReportBlock): ReportBlock {
  if (block.kind === "image" || block.dataUrl !== undefined) {
    const rest = { ...block };
    delete rest.dataUrl;
    return rest;
  }
  return block;
}

export function sanitizeSectionForJson(section: ReportSection): ReportSection {
  if (!section.blocks) return section;
  return {
    ...section,
    blocks: section.blocks.map(sanitizeBlockForJson),
  };
}

export function toJsonReportObject(doc: ReportDocument): ReportDocument {
  return {
    reportVersion: REPORT_VERSION,
    meta: doc.meta,
    summary: doc.summary,
    sections: doc.sections.map(sanitizeSectionForJson),
  };
}

export async function* streamJsonChunks(
  doc: ReportDocument | ReportStreamDocument
): AsyncGenerator<string> {
  yield `{\n  "reportVersion": ${REPORT_VERSION},\n`;
  yield `  "meta": ${JSON.stringify(doc.meta)},\n`;
  yield `  "summary": ${JSON.stringify(doc.summary)},\n`;
  yield `  "sections": [\n`;

  let firstSection = true;
  for await (const rawSection of doc.sections) {
    const section = sanitizeSectionForJson(rawSection);
    if (!firstSection) yield ",\n";
    firstSection = false;

    const { rows, ...head } = section;
    if (!rows) {
      yield "    " + JSON.stringify(section);
      continue;
    }

    const headJson = JSON.stringify(head);
    yield "    " + headJson.slice(0, -1) + `, "rows": [`;
    for (let i = 0; i < rows.length; i += JSON_ROW_BATCH) {
      const batch = rows.slice(i, i + JSON_ROW_BATCH);
      const prefix = i === 0 ? "" : ",";
      yield prefix + batch.map((r) => JSON.stringify(r)).join(",");
    }
    yield "]}";
  }

  yield `\n  ]\n}\n`;
}

export function renderJson(doc: ReportDocument, pretty = true): string {
  const clean = toJsonReportObject(doc);
  return pretty ? JSON.stringify(clean, null, 2) + "\n" : JSON.stringify(clean);
}
