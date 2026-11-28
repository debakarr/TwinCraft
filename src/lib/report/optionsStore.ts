/**
 * Per-view persisted report options and active view report-source registry (#25).
 */
import { getRawStorage } from "@/lib/sessions/persistence";
import {
  DEFAULT_REPORT_OPTIONS,
  resolveReportOptions,
  type ReportFormat,
  type ReportOptions,
  type ReportViewKind,
} from "./types";
import type { ReportJobSource } from "@/lib/jobs/protocol";

const REPORT_PREFS_STORAGE_KEY = "twincraft.report.options.v1";

export interface PersistedReportPrefs {
  format: ReportFormat;
  options: ReportOptions;
}

const VALID_FORMATS = new Set<ReportFormat>(["html", "markdown", "text", "csv", "json", "xml"]);
const VALID_INCLUDES = new Set<ReportOptions["include"]>(["all", "differences", "same"]);

function sanitizePrefs(raw: unknown): PersistedReportPrefs {
  const base: PersistedReportPrefs = {
    format: "html",
    options: resolveReportOptions(DEFAULT_REPORT_OPTIONS),
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.format === "string" && VALID_FORMATS.has(rec.format as ReportFormat)) {
    base.format = rec.format as ReportFormat;
  }
  const rawOpts = rec.options;
  if (rawOpts && typeof rawOpts === "object" && !Array.isArray(rawOpts)) {
    const o = rawOpts as Record<string, unknown>;
    base.options = resolveReportOptions({
      include: VALID_INCLUDES.has(o.include as ReportOptions["include"])
        ? (o.include as ReportOptions["include"])
        : base.options.include,
      includeUnimportant:
        typeof o.includeUnimportant === "boolean"
          ? o.includeUnimportant
          : base.options.includeUnimportant,
      includeLineNumbers:
        typeof o.includeLineNumbers === "boolean"
          ? o.includeLineNumbers
          : base.options.includeLineNumbers,
      contextLines:
        typeof o.contextLines === "number" ? o.contextLines : base.options.contextLines,
      color: typeof o.color === "boolean" ? o.color : base.options.color,
      layout:
        o.layout === "side-by-side" || o.layout === "unified"
          ? o.layout
          : base.options.layout,
      maxRowsPerSection:
        typeof o.maxRowsPerSection === "number"
          ? o.maxRowsPerSection
          : base.options.maxRowsPerSection,
      includePictureDiffImage:
        typeof o.includePictureDiffImage === "boolean"
          ? o.includePictureDiffImage
          : base.options.includePictureDiffImage,
    });
  }
  return base;
}

function readAllPrefs(): Record<string, PersistedReportPrefs> {
  try {
    const raw = getRawStorage().getItem(REPORT_PREFS_STORAGE_KEY);
    if (typeof raw !== "string" || !raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, PersistedReportPrefs> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      out[k] = sanitizePrefs(v);
    }
    return out;
  } catch {
    return {};
  }
}

export function loadReportPrefsForView(view: ReportViewKind): PersistedReportPrefs {
  const all = readAllPrefs();
  return all[view] ? sanitizePrefs(all[view]) : sanitizePrefs(undefined);
}

export function saveReportPrefsForView(
  view: ReportViewKind,
  prefs: PersistedReportPrefs
): void {
  try {
    const all = readAllPrefs();
    all[view] = sanitizePrefs(prefs);
    getRawStorage().setItem(REPORT_PREFS_STORAGE_KEY, JSON.stringify(all));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

/* ---------------- Active Report Source Registry ---------------- */

export type ReportSourceProvider = () => Promise<ReportJobSource | null> | ReportJobSource | null;

const sourceProviders = new Map<string, ReportSourceProvider>();
const dialogListeners = new Set<(req: { mode?: "export" | "print"; source?: ReportJobSource }) => void>();

export function registerReportSourceProvider(
  sessionId: string,
  provider: ReportSourceProvider
): () => void {
  sourceProviders.set(sessionId, provider);
  return () => {
    if (sourceProviders.get(sessionId) === provider) {
      sourceProviders.delete(sessionId);
    }
  };
}

export async function resolveReportSourceForSession(
  sessionId: string | undefined
): Promise<ReportJobSource | null> {
  if (!sessionId) return null;
  const provider = sourceProviders.get(sessionId);
  if (!provider) return null;
  return provider();
}

export function hasReportSourceForSession(sessionId: string | undefined): boolean {
  if (!sessionId) return false;
  return sourceProviders.has(sessionId);
}

export function requestOpenReportDialog(req: {
  mode?: "export" | "print";
  source?: ReportJobSource;
} = {}): void {
  for (const cb of dialogListeners) cb(req);
}

export function subscribeOpenReportDialog(
  cb: (req: { mode?: "export" | "print"; source?: ReportJobSource }) => void
): () => void {
  dialogListeners.add(cb);
  return () => {
    dialogListeners.delete(cb);
  };
}
