/**
 * Pure, browser/worker-safe report formatting helpers shared by automation
 * recipes and the headless CLI.
 */
import type { CompareResult, DiffLine } from "@/types";
import type { TableDiffResult } from "@/lib/table/types";
import type { PictureDiffResult } from "@/lib/picture/types";
import type { diffImageMetadata } from "@/lib/picture/metadata";

export type ReportFormat = "html" | "md" | "txt" | "csv" | "json";
export type ReportInclude = "all" | "differences";

export const VALID_REPORT_FORMATS: ReadonlySet<ReportFormat> = new Set([
  "html",
  "md",
  "txt",
  "csv",
  "json",
]);

export function isReportFormat(value: unknown): value is ReportFormat {
  return typeof value === "string" && VALID_REPORT_FORMATS.has(value as ReportFormat);
}

export function inferReportFormatFromPath(outputPath?: string): ReportFormat {
  if (!outputPath) return "txt";
  const lastDot = outputPath.lastIndexOf(".");
  const lastSlash = Math.max(outputPath.lastIndexOf("/"), outputPath.lastIndexOf("\\"));
  if (lastDot <= lastSlash) return "txt";
  const ext = outputPath.slice(lastDot).toLowerCase();
  if (ext === ".html" || ext === ".htm") return "html";
  if (ext === ".md" || ext === ".markdown") return "md";
  if (ext === ".csv") return "csv";
  if (ext === ".json") return "json";
  return "txt";
}

export interface ReportableCompareData {
  mode: "folder" | "text" | "hex" | "table" | "picture";
  summary: {
    equal: number;
    different: number;
    added: number;
    removed: number;
    errors: number;
  };
  truncated: boolean;
  folderRecords?: ReadonlyArray<{
    relativePath: string;
    isDirectory: boolean;
    status: string;
    leftSize: number | null;
    rightSize: number | null;
    leftModified: number | null;
    rightModified: number | null;
    method?: string;
    error?: string;
  }>;
  textResult?: CompareResult;
  hexResult?: {
    differences: Array<{ offset: number; length: number }>;
  };
  tableResult?: TableDiffResult;
  pictureResult?: {
    metadataDiffs: ReturnType<typeof diffImageMetadata>;
    pixelDiff?: Omit<PictureDiffResult, "mask" | "heatmap">;
  };
}

export interface ReportPayload {
  mode: ReportableCompareData["mode"];
  left: string;
  right: string;
  include: ReportInclude;
  context: number;
  summary: ReportableCompareData["summary"];
  entries: Array<Record<string, unknown>>;
  truncated: boolean;
}

function boundItems<T>(items: readonly T[], maxEntries: number): { items: T[]; truncated: boolean } {
  const limit = Math.max(0, Math.floor(maxEntries));
  if (items.length <= limit) return { items: [...items], truncated: false };
  return { items: items.slice(0, limit), truncated: true };
}

function csvCell(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function selectTextLinesWithContext(
  lines: readonly DiffLine[],
  include: ReportInclude,
  context: number
): DiffLine[] {
  if (include === "all") return [...lines];
  const keep = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].change_type !== "equal") {
      const start = Math.max(0, i - context);
      const end = Math.min(lines.length - 1, i + context);
      for (let k = start; k <= end; k++) keep.add(k);
    }
  }
  return lines.filter((_, idx) => keep.has(idx));
}

export function buildComparisonReportPayload(
  data: ReportableCompareData,
  opts: { left: string; right: string },
  include: ReportInclude,
  context: number,
  maxEntries: number
): ReportPayload {
  let rawEntries: Array<Record<string, unknown>> = [];

  if (data.mode === "folder" && data.folderRecords) {
    const filtered = data.folderRecords.filter((r) =>
      include === "all" ? true : !r.isDirectory && r.status !== "equal"
    );
    rawEntries = filtered.map((r) => ({
      path: r.relativePath,
      kind: r.isDirectory ? "dir" : "file",
      status: r.status,
      leftSize: r.leftSize,
      rightSize: r.rightSize,
      method: r.method ?? "",
      error: r.error ?? "",
    }));
  } else if (data.mode === "text" && data.textResult) {
    const filtered = selectTextLinesWithContext(data.textResult.lines, include, context);
    rawEntries = filtered.map((l) => ({
      leftLine: l.line_number_left,
      rightLine: l.line_number_right,
      changeType: l.change_type,
      left: l.left_content ?? "",
      right: l.right_content ?? "",
    }));
  } else if (data.mode === "table" && data.tableResult) {
    const filtered = data.tableResult.rows.filter((r) =>
      include === "all" ? true : r.kind !== "equal"
    );
    rawEntries = filtered.map((r, idx) => ({
      rowIndex: idx + 1,
      status: r.kind,
      leftLine: r.left?.sourceLine ?? null,
      rightLine: r.right?.sourceLine ?? null,
      cells: r.cells
        .map((c, ci) => `${r.left?.cells[ci] ?? ""} -> ${r.right?.cells[ci] ?? ""} (${c})`)
        .join(" | "),
    }));
  } else if (data.mode === "hex" && data.hexResult) {
    rawEntries = data.hexResult.differences.map((d) => ({
      offset: `0x${d.offset.toString(16)}`,
      length: d.length,
    }));
  } else if (data.mode === "picture" && data.pictureResult) {
    const filtered = data.pictureResult.metadataDiffs.filter((m) =>
      include === "all" ? true : m.differs
    );
    rawEntries = filtered.map((m) => ({
      field: m.label,
      left: m.leftValue,
      right: m.rightValue,
      differs: m.differs,
    }));
  }

  const bounded = boundItems(rawEntries, maxEntries);
  return {
    mode: data.mode,
    left: opts.left,
    right: opts.right,
    include,
    context,
    summary: data.summary,
    entries: bounded.items,
    truncated: bounded.truncated || data.truncated,
  };
}

function renderTextReport(payload: ReportPayload): string {
  const lines: string[] = [
    `TwinCraft Comparison Report (${payload.mode})`,
    `Left:  ${payload.left}`,
    `Right: ${payload.right}`,
    `Summary: equal=${payload.summary.equal} different=${payload.summary.different} added=${payload.summary.added} removed=${payload.summary.removed} errors=${payload.summary.errors}`,
    "",
  ];
  for (const e of payload.entries) {
    if (payload.mode === "text") {
      const marker =
        e.changeType === "inserted"
          ? "+"
          : e.changeType === "deleted"
            ? "-"
            : e.changeType === "modified"
              ? "~"
              : " ";
      const text = e.changeType === "deleted" ? e.left : e.right || e.left;
      lines.push(`${marker} [L${e.leftLine ?? "-"}/R${e.rightLine ?? "-"}] ${text}`);
    } else if (payload.mode === "folder") {
      lines.push(`[${e.status}] ${e.path} (L=${e.leftSize ?? "-"}, R=${e.rightSize ?? "-"})`);
    } else {
      lines.push(JSON.stringify(e));
    }
  }
  if (payload.truncated) {
    lines.push("", "(Output truncated by --max-entries)");
  }
  return `${lines.join("\n")}\n`;
}

function renderMarkdownReport(payload: ReportPayload): string {
  const out: string[] = [
    `# TwinCraft Comparison Report (${payload.mode})`,
    "",
    `- **Left:** \`${payload.left}\``,
    `- **Right:** \`${payload.right}\``,
    `- **Summary:** equal=${payload.summary.equal}, different=${payload.summary.different}, added=${payload.summary.added}, removed=${payload.summary.removed}, errors=${payload.summary.errors}`,
    "",
  ];
  if (payload.entries.length === 0) {
    out.push("_No matching entries._");
    return `${out.join("\n")}\n`;
  }
  const cols = Object.keys(payload.entries[0]);
  out.push(`| ${cols.join(" | ")} |`);
  out.push(`| ${cols.map(() => "---").join(" | ")} |`);
  for (const row of payload.entries) {
    out.push(
      `| ${cols.map((c) => String(row[c] ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ")).join(" | ")} |`
    );
  }
  if (payload.truncated) {
    out.push("", "> Output truncated by `--max-entries`.");
  }
  return `${out.join("\n")}\n`;
}

function renderCsvReport(payload: ReportPayload): string {
  if (payload.entries.length === 0) {
    return "status,equal,different,added,removed,errors\n";
  }
  const cols = Object.keys(payload.entries[0]);
  const rows = [cols.map(csvCell).join(",")];
  for (const entry of payload.entries) {
    rows.push(cols.map((c) => csvCell(entry[c])).join(","));
  }
  return `${rows.join("\n")}\n`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderHtmlReport(payload: ReportPayload): string {
  const cols = payload.entries.length > 0 ? Object.keys(payload.entries[0]) : [];
  const headerCells = cols.map((c) => `<th>${escapeHtml(c)}</th>`).join("");
  const bodyRows = payload.entries
    .map(
      (row) =>
        `<tr>${cols.map((c) => `<td>${escapeHtml(String(row[c] ?? ""))}</td>`).join("")}</tr>`
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>TwinCraft Report (${escapeHtml(payload.mode)})</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; margin: 24px; color: #1f2937; }
  h1 { font-size: 1.25rem; margin-bottom: 8px; }
  .meta { font-size: 0.9rem; color: #4b5563; margin-bottom: 16px; }
  table { border-collapse: collapse; width: 100%; font-size: 0.85rem; }
  th, td { border: 1px solid #d1d5db; padding: 6px 8px; text-align: left; font-family: ui-monospace, monospace; }
  th { background: #f3f4f6; }
</style>
</head>
<body>
  <h1>TwinCraft Comparison Report (${escapeHtml(payload.mode)})</h1>
  <div class="meta">
    <div><strong>Left:</strong> ${escapeHtml(payload.left)}</div>
    <div><strong>Right:</strong> ${escapeHtml(payload.right)}</div>
    <div><strong>Summary:</strong> equal=${payload.summary.equal}, different=${payload.summary.different}, added=${payload.summary.added}, removed=${payload.summary.removed}, errors=${payload.summary.errors}</div>
  </div>
  <table>
    <thead><tr>${headerCells}</tr></thead>
    <tbody>${bodyRows}</tbody>
  </table>
</body>
</html>
`;
}

export function renderComparisonReportText(
  format: ReportFormat,
  payload: ReportPayload
): string {
  switch (format) {
    case "html":
      return renderHtmlReport(payload);
    case "md":
      return renderMarkdownReport(payload);
    case "csv":
      return renderCsvReport(payload);
    case "json":
      return `${JSON.stringify(payload, null, 2)}\n`;
    case "txt":
      return renderTextReport(payload);
  }
}
