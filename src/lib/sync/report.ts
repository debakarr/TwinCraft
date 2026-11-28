/**
 * Sync report builder and exporters (HTML, Text, JSON) for issue #22.
 * Structured as a pure data contract (`SyncReportData`) + thin format renderers
 * so the shared report engine (#25) can consume it directly.
 *
 * Worker-safe: zero React, DOM, or Node-only imports.
 */
import type {
  SyncAction,
  SyncExecutionResult,
  SyncItem,
  SyncPlan,
  SyncPreset,
} from "./types";

export type SyncReportFormat = "html" | "text" | "json";

export interface SyncReportItem {
  path: string;
  kind: SyncItem["kind"];
  status: string;
  action: SyncAction;
  defaultAction: SyncAction;
  overridden: boolean;
  conflict: boolean;
  reason: string;
  bytes?: number;
  outcome?: "done" | "skipped" | "failed" | "cancelled";
  error?: string;
}

export interface SyncReportData {
  kind: "sync-report";
  generatedAt: string;
  preset: SyncPreset;
  dryRun: boolean;
  cancelled: boolean;
  leftPath: string;
  rightPath: string;
  durationMs: number;
  bytesTransferred: number;
  counts: Record<SyncAction, number>;
  executed?: SyncExecutionResult["executed"];
  unresolvedConflicts: number;
  errors: Array<{ path: string; code?: string; message: string }>;
  verification?: SyncExecutionResult["verification"];
  items: SyncReportItem[];
}

export function buildSyncReportData(params: {
  plan: SyncPlan;
  result?: SyncExecutionResult | null;
  leftPath: string;
  rightPath: string;
}): SyncReportData {
  const { plan, result, leftPath, rightPath } = params;
  const resultByPath = new Map(
    (result?.itemResults ?? []).map((r) => [r.item.path, r])
  );

  const items: SyncReportItem[] = plan.items.map((item) => {
    const exec = resultByPath.get(item.path);
    return {
      path: item.path,
      kind: item.kind,
      status: item.status,
      action: item.action,
      defaultAction: item.defaultAction,
      overridden: item.overridden,
      conflict: item.conflict,
      reason: item.reason,
      ...(item.bytes !== undefined ? { bytes: item.bytes } : {}),
      ...(exec ? { outcome: exec.outcome } : {}),
      ...(exec?.error ? { error: `${exec.error.code}: ${exec.error.message}` } : {}),
    };
  });

  return {
    kind: "sync-report",
    generatedAt: new Date().toISOString(),
    preset: plan.preset,
    dryRun: result?.dryRun ?? true,
    cancelled: result?.cancelled ?? false,
    leftPath,
    rightPath,
    durationMs: result?.elapsedMs ?? 0,
    bytesTransferred: result?.bytesTransferred ?? 0,
    counts: { ...plan.counts },
    ...(result ? { executed: { ...result.executed } } : {}),
    unresolvedConflicts: plan.conflicts,
    errors: (result?.failedItems ?? []).map((f) => ({
      path: f.item.path,
      code: f.error?.code,
      message: f.error?.message ?? "Unknown error",
    })),
    ...(result?.verification ? { verification: result.verification } : {}),
    items,
  };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderSyncReport(data: SyncReportData, format: SyncReportFormat): string {
  if (format === "json") {
    return JSON.stringify(data, null, 2);
  }

  if (format === "text") {
    const lines: string[] = [];
    lines.push("TwinCraft Sync Report");
    lines.push(`Generated: ${data.generatedAt}`);
    lines.push(`Preset: ${data.preset}${data.dryRun ? " (Dry Run)" : ""}${data.cancelled ? " [CANCELLED]" : ""}`);
    lines.push(`Left: ${data.leftPath}`);
    lines.push(`Right: ${data.rightPath}`);
    lines.push(`Duration: ${data.durationMs} ms`);
    lines.push(`Bytes transferred: ${data.bytesTransferred}`);
    lines.push(
      `Plan counts: copy-lr=${data.counts["copy-lr"]}, copy-rl=${data.counts["copy-rl"]}, delete-left=${data.counts["delete-left"]}, delete-right=${data.counts["delete-right"]}, mkdir-left=${data.counts["mkdir-left"]}, mkdir-right=${data.counts["mkdir-right"]}, leave=${data.counts.leave}`
    );
    if (data.executed) {
      lines.push(
        `Executed: copied=${data.executed.copied}, deleted=${data.executed.deleted}, mkdir=${data.executed.mkdir}, skipped=${data.executed.skipped}, failed=${data.executed.failed}, cancelled=${data.executed.cancelled}`
      );
    }
    lines.push(`Unresolved conflicts: ${data.unresolvedConflicts}`);
    if (data.verification) {
      lines.push(
        `Verification: checked=${data.verification.checked}, matched=${data.verification.matched}, remainingDifferences=${data.verification.remainingDifferences.length}`
      );
      for (const diff of data.verification.remainingDifferences) {
        lines.push(`  [VERIFY] ${diff.path}: ${diff.actualStatus} (${diff.reason})`);
      }
    }
    if (data.errors.length > 0) {
      lines.push("Errors:");
      for (const err of data.errors) {
        lines.push(`  [ERROR] ${err.path}: ${err.code ? `${err.code} ` : ""}${err.message}`);
      }
    }
    lines.push("Items:");
    for (const item of data.items) {
      const flags = [
        item.overridden ? "overridden" : "",
        item.conflict ? "conflict" : "",
        item.outcome ?? "",
      ]
        .filter(Boolean)
        .join(",");
      lines.push(
        `  ${item.action} [${item.status}] ${item.path}${flags ? ` (${flags})` : ""} — ${item.reason}${item.error ? ` | ERROR: ${item.error}` : ""}`
      );
    }
    return lines.join("\n") + "\n";
  }

  const rowsHtml = data.items
    .map(
      (item) => `<tr>
  <td><code>${escapeHtml(item.path)}</code></td>
  <td>${escapeHtml(item.kind)}</td>
  <td>${escapeHtml(item.status)}</td>
  <td><code>${escapeHtml(item.action)}</code>${item.overridden ? " <em>(override)</em>" : ""}</td>
  <td>${item.conflict ? "Conflict" : escapeHtml(item.outcome ?? "planned")}</td>
  <td>${item.bytes !== undefined ? item.bytes : "—"}</td>
  <td>${escapeHtml(item.error ?? item.reason)}</td>
</tr>`
    )
    .join("\n");

  const errorsHtml =
    data.errors.length > 0
      ? `<h2>Errors (${data.errors.length})</h2><ul>${data.errors
          .map((e) => `<li><code>${escapeHtml(e.path)}</code>: ${escapeHtml(e.message)}</li>`)
          .join("")}</ul>`
      : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>TwinCraft Sync Report</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; margin: 24px; color: #1f2937; }
  table { border-collapse: collapse; width: 100%; margin: 16px 0; font-size: 13px; }
  th, td { border: 1px solid #d1d5db; padding: 6px 8px; text-align: left; vertical-align: top; }
  th { background: #f3f4f6; }
</style>
</head>
<body>
<h1>TwinCraft Sync Report</h1>
<p><strong>Generated:</strong> ${escapeHtml(data.generatedAt)} · <strong>Preset:</strong> ${escapeHtml(data.preset)}${data.dryRun ? " (Dry Run)" : ""}${data.cancelled ? " · <strong>CANCELLED</strong>" : ""}</p>
<p><strong>Left:</strong> <code>${escapeHtml(data.leftPath)}</code><br/><strong>Right:</strong> <code>${escapeHtml(data.rightPath)}</code></p>
<ul>
  <li>Duration: ${data.durationMs} ms · Bytes transferred: ${data.bytesTransferred}</li>
  <li>Counts: Copy L→R ${data.counts["copy-lr"]}, Copy R→L ${data.counts["copy-rl"]}, Delete L ${data.counts["delete-left"]}, Delete R ${data.counts["delete-right"]}, Mkdir L ${data.counts["mkdir-left"]}, Mkdir R ${data.counts["mkdir-right"]}, Leave ${data.counts.leave}</li>
  <li>Unresolved conflicts: ${data.unresolvedConflicts}</li>
  ${data.verification ? `<li>Verification: ${data.verification.matched}/${data.verification.checked} matched, ${data.verification.remainingDifferences.length} remaining differences</li>` : ""}
</ul>
${errorsHtml}
<h2>Items (${data.items.length})</h2>
<table>
<thead><tr><th>Path</th><th>Kind</th><th>Status</th><th>Action</th><th>State</th><th>Bytes</th><th>Reason / Error</th></tr></thead>
<tbody>
${rowsHtml}
</tbody>
</table>
</body>
</html>
`;
}
