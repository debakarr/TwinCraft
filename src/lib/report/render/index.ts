import { renderCsv, streamCsvChunks } from "./csv";
import { renderHtml, streamHtmlChunks } from "./html";
import { renderJson, streamJsonChunks } from "./json";
import { renderMarkdown, streamMarkdownChunks } from "./markdown";
import { renderPlainText, streamPlainTextChunks } from "./text";
import { renderXml, streamXmlChunks } from "./xml";
import type {
  ReportDocument,
  ReportFormat,
  ReportOptions,
  ReportStreamDocument,
} from "../types";

export * from "./html";
export * from "./markdown";
export * from "./text";
export * from "./csv";
export * from "./json";
export * from "./xml";

export function renderReport(
  doc: ReportDocument,
  format: ReportFormat,
  opts?: Partial<ReportOptions>
): string {
  switch (format) {
    case "html":
      return renderHtml(doc, opts);
    case "markdown":
      return renderMarkdown(doc, opts);
    case "text":
      return renderPlainText(doc, opts);
    case "csv":
      return renderCsv(doc, opts);
    case "json":
      return renderJson(doc);
    case "xml":
      return renderXml(doc);
  }
}

export function streamReportChunks(
  doc: ReportDocument | ReportStreamDocument,
  format: ReportFormat,
  opts?: Partial<ReportOptions>
): AsyncGenerator<string> {
  switch (format) {
    case "html":
      return streamHtmlChunks(doc, opts);
    case "markdown":
      return streamMarkdownChunks(doc, opts);
    case "text":
      return streamPlainTextChunks(doc, opts);
    case "csv":
      return streamCsvChunks(doc, opts);
    case "json":
      return streamJsonChunks(doc);
    case "xml":
      return streamXmlChunks(doc);
  }
}

export async function renderReportToBlob(
  doc: ReportDocument | ReportStreamDocument,
  format: ReportFormat,
  opts?: Partial<ReportOptions>,
  mime = "text/plain;charset=utf-8"
): Promise<Blob> {
  const parts: BlobPart[] = [];
  for await (const chunk of streamReportChunks(doc, format, opts)) {
    parts.push(chunk);
  }
  return new Blob(parts, { type: mime });
}
