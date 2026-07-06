import { useState, useEffect, useCallback } from "react";
import { ComparisonShell } from "@/components/ComparisonShell";
import { compareRegistry } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";
import type { RegistryCompareResult } from "@/types";
import { clsx } from "clsx";
import { Database } from "lucide-react";

export function RegistryCompareView() {
  const { activeParams } = useAppStore();
  const [leftPath, setLeftPath] = useState(activeParams?.left ?? "");
  const [rightPath, setRightPath] = useState(activeParams?.right ?? "");
  const [result, setResult] = useState<RegistryCompareResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const runCompare = useCallback(async () => {
    if (!leftPath || !rightPath) return;
    setLoading(true);
    setError(null);
    try {
      const r = await compareRegistry(leftPath, rightPath);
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
      type="registry"
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={setLeftPath}
      onRightPathChange={setRightPath}
      onRefresh={runCompare}
      loading={loading}
      footer={
        <div className="flex items-center gap-4">
          {result && (
            <>
              <span className="text-bc-diff">Different: {result.diff_count}</span>
              <span className="text-bc-left">Left only: {result.left_only_count}</span>
              <span className="text-bc-right">Right only: {result.right_only_count}</span>
            </>
          )}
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
          {loading ? "Comparing..." : "Select .reg files to compare"}
        </div>
      ) : (
        <div className="h-full overflow-auto p-4">
          <div className="max-w-4xl mx-auto">
            <div className="flex items-center gap-4 mb-4">
              <Database size={24} className="text-bc-blue" />
              <span className="text-sm font-medium">Registry File Comparison</span>
            </div>
            <table className="w-full text-sm border-collapse">
              <thead>
                <tr className="border-b border-bc-border bg-bc-panel">
                  <th className="text-left px-3 py-2 font-medium">Key Path</th>
                  <th className="text-left px-3 py-2 font-medium">Value Name</th>
                  <th className="text-left px-3 py-2 font-medium">Left Value</th>
                  <th className="text-left px-3 py-2 font-medium">Right Value</th>
                </tr>
              </thead>
              <tbody>
                {result.entries.map((entry, i) => (
                  <tr
                    key={i}
                    className={clsx(
                      "border-b border-bc-border/30",
                      entry.different && "bg-bc-diff-bg/50 dark:bg-bc-diff-bg-dark/20",
                      entry.left_only && "bg-bc-del-bg/50 dark:bg-bc-del-bg-dark/20",
                      entry.right_only && "bg-bc-add-bg/50 dark:bg-bc-add-bg-dark/20"
                    )}
                  >
                    <td className="px-3 py-1.5 text-xs text-bc-text-muted font-mono truncate max-w-xs">
                      {entry.key_path}
                    </td>
                    <td className="px-3 py-1.5 text-xs font-mono truncate max-w-xs">
                      {entry.value_name}
                    </td>
                    <td className={clsx("px-3 py-1.5 text-xs font-mono", entry.different && "text-bc-left")}>
                      {entry.left_value ?? <span className="text-bc-text-muted italic">—</span>}
                    </td>
                    <td className={clsx("px-3 py-1.5 text-xs font-mono", entry.different && "text-bc-right")}>
                      {entry.right_value ?? <span className="text-bc-text-muted italic">—</span>}
                    </td>
                  </tr>
                ))}
                {result.entries.length === 0 && (
                  <tr>
                    <td colSpan={4} className="text-center text-bc-text-muted py-8">
                      No registry entries found
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </ComparisonShell>
  );
}
