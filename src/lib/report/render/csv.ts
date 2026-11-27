/**
 * CSV report renderer (#25) with RFC 4180 escaping, formula-injection guard,
 * and mixed-report section selection enforcement.
 */
import { escapeCsvCell } from "../escape";
import {
  ReportExportError,
  type ReportDocument,
  type ReportOptions,
  type ReportSection,
  type ReportStreamDocument,
} from "../types";

const CSV_BATCH_SIZE = 1000;

export function listCsvExportableSections(doc: ReportDocument): ReportSection[] {
  return doc.sections.filter((s) => Array.isArray(s.columns) && Array.isArray(s.rows));
}

function selectCsvSection(doc: ReportDocument, csvSectionId?: string): ReportSection {
  const tabular = listCsvExportableSections(doc);
  if (tabular.length === 0) {
    throw new ReportExportError(
      "NO_TABULAR_DATA_FOR_CSV",
      "This report has no tabular sections suitable for CSV export."
    );
  }
  if (csvSectionId) {
    const found = tabular.find((s) => s.id === csvSectionId);
    if (!found) {
      throw new ReportExportError(
        "INVALID_CSV_SECTION",
        `Section "${csvSectionId}" is not a tabular section in this report.`,
        tabular.map((s) => ({ id: s.id, title: s.title }))
      );
    }
    return found;
  }
  if (tabular.length > 1) {
    throw new ReportExportError(
      "MIXED_REPORT_CSV_REQUIRES_SECTION",
      "Report contains multiple tabular sections. Pick a section to export as CSV.",
      tabular.map((s) => ({ id: s.id, title: s.title }))
    );
  }
  return tabular[0];
}

function* yieldSectionCsvChunks(section: ReportSection): Generator<string> {
  const cols = section.columns ?? [];
  const rows = section.rows ?? [];
  yield cols.map((c) => escapeCsvCell(c.label)).join(",") + "\n";

  for (let i = 0; i < rows.length; i += CSV_BATCH_SIZE) {
    const batch = rows.slice(i, i + CSV_BATCH_SIZE);
    const lines = batch.map((row) =>
      cols.map((c) => escapeCsvCell(row.cells[c.id])).join(",")
    );
    yield lines.join("\n") + "\n";
  }
}

export async function* streamCsvChunks(
  doc: ReportDocument | ReportStreamDocument,
  opts?: Partial<ReportOptions>
): AsyncGenerator<string> {
  const collected: ReportSection[] = [];
  for await (const s of doc.sections) {
    if (Array.isArray(s.columns) && Array.isArray(s.rows)) {
      collected.push(s);
    }
  }
  const tempDoc: ReportDocument = {
    reportVersion: doc.reportVersion,
    meta: doc.meta,
    summary: doc.summary,
    sections: collected,
  };
  const selected = selectCsvSection(tempDoc, opts?.csvSectionId);
  for (const chunk of yieldSectionCsvChunks(selected)) {
    yield chunk;
  }
}

export function renderCsv(
  doc: ReportDocument,
  opts?: Partial<ReportOptions>
): string {
  const selected = selectCsvSection(doc, opts?.csvSectionId);
  const parts: string[] = [];
  for (const chunk of yieldSectionCsvChunks(selected)) {
    parts.push(chunk);
  }
  return parts.join("");
}
