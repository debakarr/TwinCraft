import path from "node:path";
import type { ComparisonRules } from "@/lib/compare/rules";
import type { DiffLine } from "@/types";
import type { CliRuntime } from "../context";
import { CliError, ExitCode, resolveFailOnExitCode, type ExitCodeValue } from "../exit";
import { boundArray } from "../output";
import {
  runCompareEngine,
  type CompareExecutionData,
  type CompareViewOption,
  type ContentOption,
  type QuickOption,
} from "./compare";

import { escapeXml } from "@/lib/report/render/xml";
import type { ArrayMatchMode } from "@/lib/structure";
export type ReportFormat = "html" | "md" | "txt" | "csv" | "json" | "xml";
export type ReportInclude = "all" | "differences";

export const VALID_REPORT_FORMATS: ReadonlySet<ReportFormat> = new Set([
  "html",
  "md",
  "txt",
  "csv",
  "json",
  "xml",
]);

export function isReportFormat(value: unknown): value is ReportFormat {
  return typeof value === "string" && VALID_REPORT_FORMATS.has(value as ReportFormat);
}

export interface ReportCommandOptions {
  left: string;
  right: string;
  format?: ReportFormat;
  include?: ReportInclude;
  context?: number;
  output?: string;
  view?: CompareViewOption;
  compareFormatId?: string;
  rulesFile?: string;
  baseRules?: ComparisonRules;
  ignore?: string[];
  exclude?: string[];
  quick?: QuickOption;
  content?: ContentOption;
  ignoreWhitespace?: boolean;
  ignoreCase?: boolean;
  ignoreBlankLines?: boolean;
  ignoreComments?: boolean;
  recursive?: boolean;
  arrayMatch?: ArrayMatchMode;
  arrayKey?: string;
  ignoreKeys?: string[];
  tolerance?: number;
}

export interface ReportCommandResult {
  exitCode: ExitCodeValue;
  summary: Record<string, number | string | boolean>;
  result: Record<string, unknown>;
  warnings: string[];
  truncated?: boolean;
  rawStdout?: string;
}

function inferReportFormat(outputPath?: string): ReportFormat {
  if (!outputPath) return "txt";
  const ext = path.extname(outputPath).toLowerCase();
  if (ext === ".html" || ext === ".htm") return "html";
  if (ext === ".md" || ext === ".markdown") return "md";
  if (ext === ".csv") return "csv";
  if (ext === ".json") return "json";
  if (ext === ".xml") return "xml";
  return "txt";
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

function buildReportPayload(
  data: CompareExecutionData,
  opts: ReportCommandOptions,
  include: ReportInclude,
  context: number,
  maxEntries: number
): {
  mode: CompareExecutionData["mode"];
  left: string;
  right: string;
  include: ReportInclude;
  context: number;
  summary: CompareExecutionData["summary"];
  entries: Array<Record<string, unknown>>;
  truncated: boolean;
} {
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
  } else if (data.mode === "structure" && data.structureResult) {
    // Structure reports list only changes; "all" has nothing more to add.
    rawEntries = data.structureResult.changes.map((c) => ({
      change: c.kind,
      path: c.pathText,
      left: c.leftPreview ?? "",
      right: c.rightPreview ?? "",
      leftLine: c.leftLine ?? null,
      rightLine: c.rightLine ?? null,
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

  const bounded = boundArray(rawEntries, maxEntries);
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

function renderTextReport(payload: ReturnType<typeof buildReportPayload>): string {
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
    } else if (payload.mode === "structure") {
      const sign = e.change === "added" ? "+" : e.change === "removed" ? "-" : e.change === "type" ? "!" : "~";
      const value =
        e.change === "added" ? `= ${e.right}` : e.change === "removed" ? `= ${e.left}` : `${e.left} -> ${e.right}`;
      lines.push(`${sign} ${e.path} ${value}`);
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

function renderMarkdownReport(payload: ReturnType<typeof buildReportPayload>): string {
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

function renderCsvReport(payload: ReturnType<typeof buildReportPayload>): string {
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

function renderXmlReport(payload: ReturnType<typeof buildReportPayload>): string {
  const s = payload.summary;
  const entries = payload.entries
    .map((e) => {
      const attrs = Object.entries(e)
        .filter(([, v]) => v !== undefined && v !== null && v !== "")
        .map(([k, v]) => ` ${k.replace(/[^A-Za-z0-9_]/g, "_")}="${escapeXml(v)}"`)
        .join("");
      return `    <entry${attrs}/>\n`;
    })
    .join("");
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<report mode="${escapeXml(payload.mode)}" left="${escapeXml(payload.left)}" right="${escapeXml(payload.right)}" include="${payload.include}"${payload.truncated ? ' truncated="true"' : ""}>\n` +
    `  <summary equal="${s.equal}" different="${s.different}" added="${s.added}" removed="${s.removed}" errors="${s.errors}"/>\n` +
    `  <entries>\n${entries}  </entries>\n</report>\n`
  );
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderHtmlReport(payload: ReturnType<typeof buildReportPayload>): string {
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

export function renderComparisonReport(
  format: ReportFormat,
  payload: ReturnType<typeof buildReportPayload>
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
    case "xml":
      return renderXmlReport(payload);
    case "txt":
      return renderTextReport(payload);
  }
}

export async function runReportCommand(
  opts: ReportCommandOptions,
  runtime: CliRuntime
): Promise<ReportCommandResult> {
  const format = opts.format ?? inferReportFormat(opts.output);
  if (!isReportFormat(format)) {
    throw new CliError(
      ExitCode.USAGE,
      "ERR_USAGE",
      `Unsupported report format "${String(format)}". Expected html, md, txt, csv, json, or xml.`
    );
  }
  const include: ReportInclude = opts.include ?? "all";
  if (include !== "all" && include !== "differences") {
    throw new CliError(
      ExitCode.USAGE,
      "ERR_USAGE",
      `Invalid --include value "${String(include)}". Expected "all" or "differences".`
    );
  }
  const context = opts.context ?? 3;
  if (!Number.isInteger(context) || context < 0) {
    throw new CliError(
      ExitCode.USAGE,
      "ERR_USAGE",
      `Invalid --context value "${String(opts.context)}". Expected a non-negative integer.`
    );
  }

  const data = await runCompareEngine(
    {
      left: opts.left,
      right: opts.right,
      view: opts.view,
      formatId: opts.compareFormatId,
      rulesFile: opts.rulesFile,
      baseRules: opts.baseRules,
      ignore: opts.ignore,
      exclude: opts.exclude,
      quick: opts.quick,
      content: opts.content,
      ignoreWhitespace: opts.ignoreWhitespace,
      ignoreCase: opts.ignoreCase,
      ignoreBlankLines: opts.ignoreBlankLines,
      ignoreComments: opts.ignoreComments,
      recursive: opts.recursive,
      arrayMatch: opts.arrayMatch,
      arrayKey: opts.arrayKey,
      ignoreKeys: opts.ignoreKeys,
      tolerance: opts.tolerance,
    },
    runtime
  );

  const payload = buildReportPayload(data, opts, include, context, runtime.maxEntries);
  const rendered = renderComparisonReport(format, payload);

  if (opts.output) {
    const outReg = await runtime.nodeProvider.registerOutputTarget(opts.output);
    await runtime.nodeProvider.write(
      outReg.targetFsPath,
      new TextEncoder().encode(rendered),
      { signal: runtime.signal }
    );
    if (!runtime.json && !runtime.quiet) {
      runtime.output.info(
        `${runtime.output.color.green("REPORT WRITTEN")}: ${opts.output} (${format})`
      );
    }
  }

  const hasDiff = data.summary.different + data.summary.added + data.summary.removed > 0;
  const exitCode = runtime.failOn
    ? resolveFailOnExitCode({
        failOn: runtime.failOn,
        hasDifferences: hasDiff,
        hasErrors: data.summary.errors > 0,
      })
    : ExitCode.OK;

  return {
    exitCode,
    summary: data.summary,
    result: {
      mode: "report",
      format,
      include,
      context,
      outputPath: opts.output ?? null,
      report: payload,
    },
    warnings: data.warnings,
    ...(payload.truncated ? { truncated: true } : {}),
    ...(!opts.output && !runtime.json ? { rawStdout: rendered } : {}),
  };
}
