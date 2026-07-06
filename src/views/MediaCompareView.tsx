import { useState, useEffect, useCallback } from "react";
import { ComparisonShell } from "@/components/ComparisonShell";
import { compareMedia } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";
import type { MediaCompareResult } from "@/types";
import { clsx } from "clsx";
import { Music } from "lucide-react";

export function MediaCompareView() {
  const { activeParams } = useAppStore();
  const [leftPath, setLeftPath] = useState(activeParams?.left ?? "");
  const [rightPath, setRightPath] = useState(activeParams?.right ?? "");
  const [result, setResult] = useState<MediaCompareResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const runCompare = useCallback(async () => {
    if (!leftPath || !rightPath) return;
    setLoading(true);
    setError(null);
    try {
      const r = await compareMedia(leftPath, rightPath);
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
      type="media"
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
              <span>Left: {result.left_format}</span>
              <span>Right: {result.right_format}</span>
              <span className="text-bc-diff">Tag differences: {result.tag_diff_count}</span>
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
          {loading ? "Comparing media..." : "Select media files to compare"}
        </div>
      ) : (
        <div className="h-full overflow-auto p-4">
          <div className="max-w-3xl mx-auto">
            <div className="flex items-center gap-4 mb-6">
              <div className="flex-1 rounded-lg border border-bc-border p-4 text-center">
                <Music size={32} className="mx-auto mb-2 text-bc-blue" />
                <div className="text-sm font-medium">{result.left_format}</div>
                <div className="text-xs text-bc-text-muted truncate">{leftPath}</div>
              </div>
              <div className="text-2xl text-bc-text-muted">vs</div>
              <div className="flex-1 rounded-lg border border-bc-border p-4 text-center">
                <Music size={32} className="mx-auto mb-2 text-bc-blue" />
                <div className="text-sm font-medium">{result.right_format}</div>
                <div className="text-xs text-bc-text-muted truncate">{rightPath}</div>
              </div>
            </div>
            <table className="w-full text-sm border-collapse">
              <thead>
                <tr className="border-b border-bc-border">
                  <th className="text-left px-3 py-2 font-medium">Tag</th>
                  <th className="text-left px-3 py-2 font-medium">Left Value</th>
                  <th className="text-left px-3 py-2 font-medium">Right Value</th>
                </tr>
              </thead>
              <tbody>
                {result.tags.map((tag, i) => (
                  <tr
                    key={i}
                    className={clsx(
                      "border-b border-bc-border/30",
                      tag.different && "bg-bc-diff-bg/50 dark:bg-bc-diff-bg-dark/20"
                    )}
                  >
                    <td className="px-3 py-2 font-medium">{tag.key}</td>
                    <td className={clsx("px-3 py-2", tag.different ? "text-bc-left" : "text-bc-text")}>
                      {tag.left_value ?? <span className="text-bc-text-muted italic">—</span>}
                    </td>
                    <td className={clsx("px-3 py-2", tag.different ? "text-bc-right" : "text-bc-text")}>
                      {tag.right_value ?? <span className="text-bc-text-muted italic">—</span>}
                    </td>
                  </tr>
                ))}
                {result.tags.length === 0 && (
                  <tr>
                    <td colSpan={3} className="text-center text-bc-text-muted py-8">
                      No metadata tags found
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
