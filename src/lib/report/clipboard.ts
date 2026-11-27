/**
 * Clipboard export helpers for plain text and sanitized rich HTML (#25).
 */
import { renderHtml } from "./render/html";
import { renderPlainText } from "./render/text";
import { renderReport } from "./render";
import type { ReportDocument, ReportFormat, ReportOptions } from "./types";

/**
 * Strip any dangerous elements/attributes from HTML before placing it onto the
 * system clipboard (`<script>`, `<iframe>`, `on*=` attributes, `javascript:` URLs).
 * Our own `renderHtml` already emits none of these, so this acts as defense-in-depth.
 */
export function sanitizeClipboardHtml(html: string): string {
  return html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "")
    .replace(/<iframe\b[^<]*(?:(?!<\/iframe>)<[^<]*)*<\/iframe>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, '$1="#"');
}

export interface ClipboardReportResult {
  ok: boolean;
  richHtml: boolean;
}

export async function copyReportToClipboard(
  doc: ReportDocument,
  format: ReportFormat,
  opts?: Partial<ReportOptions>
): Promise<ClipboardReportResult> {
  if (typeof navigator === "undefined" || !navigator.clipboard) {
    return { ok: false, richHtml: false };
  }

  const plain =
    format === "html" ? renderPlainText(doc, opts) : renderReport(doc, format, opts);

  if (format === "html" && typeof ClipboardItem !== "undefined" && navigator.clipboard.write) {
    const safeHtml = sanitizeClipboardHtml(renderHtml(doc, opts));
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/html": new Blob([safeHtml], { type: "text/html" }),
          "text/plain": new Blob([plain], { type: "text/plain" }),
        }),
      ]);
      return { ok: true, richHtml: true };
    } catch {
      // Fall back to plain text writeText below.
    }
  }

  if (navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(plain);
      return { ok: true, richHtml: false };
    } catch {
      return { ok: false, richHtml: false };
    }
  }

  return { ok: false, richHtml: false };
}
