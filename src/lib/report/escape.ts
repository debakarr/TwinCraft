/**
 * Pure escaping, sanitization, and formatting utilities for TwinCraft reports (#25).
 */
import type { ComparisonRules } from "@/lib/compare/rules";
import {
  DEFAULT_APP_VERSION,
  MAX_PICTURE_DATA_URL_CHARS,
  type ReportBlock,
  type ReportCellValue,
  type ReportFormat,
  type ReportRow,
  type ReportSection,
} from "./types";

/** Escape HTML special characters so no user-controlled string can inject tags or attributes. */
export function escapeHtml(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Escape a Markdown table cell (pipes, backticks/HTML-unsafe characters, and line breaks). */
export function escapeMarkdownCell(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  return s
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r?\n/g, " ");
}

/** Escape Markdown inline heading/text so raw HTML tags or scripts cannot pass through. */
export function escapeMarkdownText(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  return s.replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Choose a fence string longer than any run of backticks inside `content`. */
export function safeFenceFor(content: string): string {
  let maxRun = 2;
  const re = /`+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  return "`".repeat(maxRun + 1);
}

/** RFC 4180 CSV cell quoting with spreadsheet formula-injection neutralization. */
export function escapeCsvCell(value: ReportCellValue): string {
  if (value === null || value === undefined) return "";
  const raw = String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

/** Strip ANSI escape sequences and C0 control characters (preserving tab/newline when asked). */
export function sanitizePlainText(value: unknown, preserveNewlines = false): string {
  const raw = value === null || value === undefined ? "" : String(value);
  // Strip ANSI CSI/OSC sequences first
  const noAnsi = raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  if (preserveNewlines) {
    return noAnsi.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  }
  return noAnsi.replace(/[\x00-\x1f\x7f]/g, " ");
}

/**
 * Validate a local raster image data URL (PNG, JPEG, or WebP base64 only).
 * Rejects SVG (which can embed scripts), remote URLs, and oversized payloads.
 */
export function sanitizeImageDataUrl(url: string | undefined): string | undefined {
  if (!url || typeof url !== "string") return undefined;
  if (url.length > MAX_PICTURE_DATA_URL_CHARS) return undefined;
  if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(url)) {
    return undefined;
  }
  return url;
}

const FORMAT_EXTENSIONS: Readonly<Record<ReportFormat, string>> = {
  html: "html",
  markdown: "md",
  text: "txt",
  csv: "csv",
  json: "json",
  xml: "xml",
};

const FORMAT_MIMES: Readonly<Record<ReportFormat, string>> = {
  html: "text/html;charset=utf-8",
  markdown: "text/markdown;charset=utf-8",
  text: "text/plain;charset=utf-8",
  csv: "text/csv;charset=utf-8",
  json: "application/json;charset=utf-8",
  xml: "application/xml;charset=utf-8",
};

export function extensionForReportFormat(format: ReportFormat): string {
  return FORMAT_EXTENSIONS[format];
}

export function mimeForReportFormat(format: ReportFormat): string {
  return FORMAT_MIMES[format];
}

/**
 * Sanitize a user-supplied or session-derived filename for Content-Disposition / download.
 * Strips directory components, `..`, control bytes, and reserved characters.
 */
export function sanitizeReportFilename(rawName: string, format: ReportFormat): string {
  const ext = extensionForReportFormat(format);
  const base = rawName
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[/\\]+/g, "-")
    .replace(/\.\.+/g, ".")
    .replace(/[<>:"|?*]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 120);

  const stem = base
    ? base.replace(new RegExp(`\\.(?:${Object.values(FORMAT_EXTENSIONS).join("|")})$`, "i"), "")
    : "twincraft-report";

  const finalStem = stem || "twincraft-report";
  // Avoid Windows reserved device names
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(finalStem)) {
    return `twincraft-${finalStem}.${ext}`;
  }
  return `${finalStem}.${ext}`;
}

/** Format a cell value as a human-readable string. */
export function formatCellValue(value: ReportCellValue): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return String(value);
}

/** Build a concise human-readable list of active comparison rules. */
export function summarizeComparisonRules(rules?: Partial<ComparisonRules>): string[] {
  if (!rules) return ["default rules"];
  const items: string[] = [];
  if (rules.whitespace && rules.whitespace !== "exact") {
    items.push(`whitespace: ${rules.whitespace}`);
  } else if (rules.whitespace === "exact") {
    items.push("whitespace: exact");
  }
  if (rules.case) items.push(`case: ${rules.case}`);
  if (rules.lineEndings) items.push(`line endings: ${rules.lineEndings}`);
  if (rules.blankLines) items.push(`blank lines: ${rules.blankLines}`);
  if (rules.comments) items.push(`comments: ${rules.comments}`);
  if (rules.replacements && rules.replacements.length > 0) {
    items.push(`replacements: ${rules.replacements.length}`);
  }
  if (rules.lineFilters && rules.lineFilters.length > 0) {
    items.push(`line filters: ${rules.lineFilters.length}`);
  }
  return items.length > 0 ? items : ["default rules"];
}

/** Apply `maxRowsPerSection` cap cleanly without mutating the source array. */
export function capSectionRows(
  rows: ReportRow[],
  maxRows: number
): { rows: ReportRow[]; truncated: boolean; totalRowsBeforeCap: number } {
  if (rows.length <= maxRows) {
    return { rows, truncated: false, totalRowsBeforeCap: rows.length };
  }
  return {
    rows: rows.slice(0, maxRows),
    truncated: true,
    totalRowsBeforeCap: rows.length,
  };
}

/** Apply `maxRowsPerSection` cap to text lines inside a ReportBlock. */
export function capSectionBlocks(
  blocks: ReportBlock[],
  maxLines: number
): { blocks: ReportBlock[]; truncated: boolean; totalLinesBeforeCap: number } {
  let remaining = maxLines;
  let total = 0;
  let truncated = false;
  const out: ReportBlock[] = [];

  for (const b of blocks) {
    if (!b.lines) {
      out.push(b);
      continue;
    }
    total += b.lines.length;
    if (remaining <= 0) {
      truncated = true;
      continue;
    }
    if (b.lines.length <= remaining) {
      out.push(b);
      remaining -= b.lines.length;
    } else {
      out.push({
        ...b,
        lines: b.lines.slice(0, remaining),
      });
      remaining = 0;
      truncated = true;
    }
  }

  return { blocks: out, truncated, totalLinesBeforeCap: total };
}

export function makeTruncationNotice(section: ReportSection): string | null {
  if (!section.truncated) return null;
  const shown =
    section.rows?.length ??
    section.blocks?.reduce((acc, b) => acc + (b.lines?.length ?? 0), 0) ??
    0;
  const total = section.totalRowsBeforeCap;
  return total !== undefined
    ? `Output truncated after ${shown.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} items (maxRowsPerSection limit).`
    : `Output truncated after ${shown.toLocaleString("en-US")} items (maxRowsPerSection limit).`;
}

export function resolveTimestamp(iso?: string): string {
  return iso && iso.trim() ? iso : new Date().toISOString();
}

export function resolveAppVersion(v?: string): string {
  return v && v.trim() ? v : DEFAULT_APP_VERSION;
}
