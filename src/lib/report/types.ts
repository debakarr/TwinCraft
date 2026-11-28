/**
 * Pure report model and options contract for TwinCraft (#25).
 *
 * Zero DOM, React, Zustand, or Electron imports so it runs identically in
 * browser, Web Worker, Vitest, and headless CLI (#26).
 */
import type { ViewKind } from "@/lib/formats/registry";

export const REPORT_VERSION = 1 as const;
export const DEFAULT_MAX_ROWS_PER_SECTION = 50_000;
export const MAX_PICTURE_DATA_URL_CHARS = 512 * 1024;
export const DEFAULT_APP_VERSION = "1.3.0";

export type ReportViewKind = ViewKind | "snapshot";
export type ReportFormat = "html" | "markdown" | "text" | "csv" | "json" | "xml";
export type ReportDestination = "save" | "download" | "clipboard" | "print";

export interface ReportMeta {
  title: string;
  generatedAt: string; // ISO 8601
  appVersion: string;
  sessionName?: string;
  view: ReportViewKind;
  left?: string;
  right?: string;
  base?: string;
  output?: string;
  rulesSummary: string[];
}

export interface ReportSummary {
  equal: number;
  different: number;
  added: number;
  removed: number;
  modified: number;
  errors: number;
  conflicts?: number;
  unimportant?: number;
  totalBytesLeft?: number;
  totalBytesRight?: number;
  extras?: Record<string, string | number | boolean>;
}

export interface ReportColumn {
  id: string;
  label: string;
  align?: "left" | "right" | "center";
}

export type ReportCellValue = string | number | boolean | null | undefined;

export interface ReportRow {
  id?: string;
  status?: string;
  cells: Record<string, ReportCellValue>;
}

export interface ReportTextLine {
  leftNum?: number | null;
  rightNum?: number | null;
  marker: "+" | "-" | "~" | " " | "!";
  leftText?: string | null;
  rightText?: string | null;
  text?: string;
  status?:
    | "equal"
    | "added"
    | "removed"
    | "modified"
    | "unimportant"
    | "context"
    | "hunk"
    | "conflict";
  moved?: boolean;
  unimportant?: boolean;
}

export interface ReportBlock {
  id?: string;
  title?: string;
  kind: "text-side-by-side" | "text-unified" | "pre" | "image" | "notice";
  lines?: ReportTextLine[];
  text?: string;
  /** Local data:image/(png|jpeg|webp);base64,... only; omitted in JSON. */
  dataUrl?: string;
  alt?: string;
  width?: number;
  height?: number;
}

export interface ReportSection {
  id: string;
  title: string;
  /** Optional intro paragraph. */
  description?: string;
  columns?: ReportColumn[];
  rows?: ReportRow[];
  /** For text/image/notice blocks. */
  blocks?: ReportBlock[];
  truncated?: boolean;
  totalRowsBeforeCap?: number;
  riskLevel?: "info" | "warning" | "high";
  collapsible?: boolean;
}

export interface ReportDocument {
  reportVersion: typeof REPORT_VERSION;
  meta: ReportMeta;
  summary: ReportSummary;
  sections: ReportSection[];
}

export interface ReportStreamDocument {
  reportVersion: typeof REPORT_VERSION;
  meta: ReportMeta;
  summary: ReportSummary;
  sections: AsyncIterable<ReportSection> | Iterable<ReportSection>;
}

export interface ReportOptions {
  include: "all" | "differences" | "same";
  includeUnimportant: boolean;
  includeLineNumbers: boolean;
  contextLines: number;
  color: boolean;
  layout?: "side-by-side" | "unified";
  maxRowsPerSection?: number;
  title?: string;
  csvSectionId?: string;
  appVersion?: string;
  generatedAt?: string;
  includePictureDiffImage?: boolean;
}

export const DEFAULT_REPORT_OPTIONS: Readonly<ReportOptions> = Object.freeze({
  include: "differences",
  includeUnimportant: false,
  includeLineNumbers: true,
  contextLines: 3,
  color: true,
  layout: "unified",
  maxRowsPerSection: DEFAULT_MAX_ROWS_PER_SECTION,
  includePictureDiffImage: true,
});

export interface ReportAdapter<T> {
  id: string;
  view: ReportViewKind;
  build(input: T, opts?: Partial<ReportOptions>): ReportDocument;
  buildStream?(input: T, opts?: Partial<ReportOptions>): ReportStreamDocument;
}

export type ReportErrorCode =
  | "MIXED_REPORT_CSV_REQUIRES_SECTION"
  | "NO_TABULAR_DATA_FOR_CSV"
  | "INVALID_CSV_SECTION"
  | "UNSUPPORTED_REPORT_SOURCE";

export class ReportExportError extends Error {
  readonly code: ReportErrorCode;
  readonly availableSections?: Array<{ id: string; title: string }>;

  constructor(
    code: ReportErrorCode,
    message: string,
    availableSections?: Array<{ id: string; title: string }>
  ) {
    super(message);
    this.name = "ReportExportError";
    this.code = code;
    this.availableSections = availableSections;
  }
}

export function resolveReportOptions(opts?: Partial<ReportOptions>): ReportOptions {
  const merged: ReportOptions = {
    ...DEFAULT_REPORT_OPTIONS,
    ...opts,
  };
  const cap = merged.maxRowsPerSection;
  merged.maxRowsPerSection =
    typeof cap === "number" && Number.isFinite(cap) && cap > 0
      ? Math.floor(cap)
      : DEFAULT_MAX_ROWS_PER_SECTION;
  merged.contextLines =
    typeof merged.contextLines === "number" && Number.isFinite(merged.contextLines)
      ? Math.max(0, Math.min(50, Math.floor(merged.contextLines)))
      : 3;
  return merged;
}
