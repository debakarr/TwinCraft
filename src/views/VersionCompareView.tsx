import { useState, useEffect, useCallback } from "react";
import { ComparisonShell } from "@/components/ComparisonShell";
import { compareVersions } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";
import type { VersionCompareResult } from "@/types";
import { clsx } from "clsx";
import { Box } from "lucide-react";

export function VersionCompareView() {
  const { activeParams } = useAppStore();
  const [leftPath, setLeftPath] = useState(activeParams?.left ?? "");
  const [rightPath, setRightPath] = useState(activeParams?.right ?? "");
  const [result, setResult] = useState<VersionCompareResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const runCompare = useCallback(async () => {
    if (!leftPath || !rightPath) return;
    setLoading(true);
    setError(null);
    try {
      const r = await compareVersions(leftPath, rightPath);
      setResult(r);
    } catch (e) {
      setError(String(e));
      setResult(null);
    } finally {
      setLoading(false);
    }
  }, [leftPath, rightPath]);

  useEffect(() => {
    if (leftPath && rightPath) runCompare();
  }, [runCompare]);

  return (
    <ComparisonShell
      type="version"
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={setLeftPath}
      onRightPathChange={setRightPath}
      onRefresh={runCompare}
      loading={loading}
      footer={
        <div className="flex items-center gap-4">
          {result && <span className="text-bc-diff">Differences: {result.diff_count}</span>}
          {error && <span className="text-bc-diff">Error: {error}</span>}
        </div>
      }
    >
      {error ? (
        <div className="flex items-center justify-center h-full text-bc-diff p-4 text-center">
          {error}
        </div>
      ) : !result ? (
        <div className="flex items-center justify-center h-full text-bc-text-muted">
          {loading ? "Comparing..." : "Select executable files to compare"}
        </div>
      ) : (
        <div className="h-full overflow-auto p-4">
          <div className="max-w-3xl mx-auto">
            <div className="flex items-center gap-4 mb-6">
              <div className="flex-1 rounded-lg border border-bc-border p-4 text-center">
                <Box size={32} className="mx-auto mb-2 text-bc-blue" />
                <div className="text-xs text-bc-text-muted truncate">{leftPath}</div>
              </div>
              <div className="text-2xl text-bc-text-muted">vs</div>
              <div className="flex-1 rounded-lg border border-bc-border p-4 text-center">
                <Box size={32} className="mx-auto mb-2 text-bc-blue" />
                <div className="text-xs text-bc-text-muted truncate">{rightPath}</div>
              </div>
            </div>
            <table className="w-full text-sm border-collapse">
              <thead>
                <tr className="border-b border-bc-border">
                  <th className="text-left px-3 py-2 font-medium">Field</th>
                  <th className="text-left px-3 py-2 font-medium">Left</th>
                  <th className="text-left px-3 py-2 font-medium">Right</th>
                </tr>
              </thead>
              <tbody>
                {result.fields.map((field, i) => (
                  <tr
                    key={i}
                    className={clsx(
                      "border-b border-bc-border/30",
                      field.different && "bg-bc-diff-bg/50 dark:bg-bc-diff-bg-dark/20"
                    )}
                  >
                    <td className="px-3 py-2 font-medium">{field.key}</td>
                    <td className={clsx("px-3 py-2", field.different ? "text-bc-left" : "text-bc-text")}>
                      {field.left_value ?? <span className="text-bc-text-muted italic">—</span>}
                    </td>
                    <td className={clsx("px-3 py-2", field.different ? "text-bc-right" : "text-bc-text")}>
                      {field.right_value ?? <span className="text-bc-text-muted italic">—</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </ComparisonShell>
  );
}
