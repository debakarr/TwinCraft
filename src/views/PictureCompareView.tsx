import { useState, useEffect, useCallback, useRef } from "react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { compareImages } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";
import type { ImageCompareResult } from "@/types";
import { ZoomIn, ZoomOut, Maximize2, Crosshair } from "lucide-react";

export function PictureCompareView() {
  const { activeParams } = useAppStore();
  const [leftPath, setLeftPath] = useState(activeParams?.left ?? "");
  const [rightPath, setRightPath] = useState(activeParams?.right ?? "");
  const [result, setResult] = useState<ImageCompareResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [showDiff, setShowDiff] = useState(false);
  const [tolerance, setTolerance] = useState(10);
  const containerRef = useRef<HTMLDivElement>(null);

  const runCompare = useCallback(async () => {
    if (!leftPath || !rightPath) return;
    setLoading(true);
    setError(null);
    try {
      const r = await compareImages(leftPath, rightPath, tolerance);
      setResult(r);
    } catch (e) {
      setError(String(e));
      setResult(null);
    } finally {
      setLoading(false);
    }
  }, [leftPath, rightPath, tolerance]);

  useEffect(() => {
    if (leftPath && rightPath) runCompare();
  }, [runCompare]);

  return (
    <ComparisonShell
      type="picture"
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={setLeftPath}
      onRightPathChange={setRightPath}
      onRefresh={runCompare}
      loading={loading}
      toolbar={
        <>
          <ToolButton title="Zoom in" onClick={() => setZoom((z) => Math.min(8, z * 1.25))}>
            <ZoomIn size={16} />
          </ToolButton>
          <ToolButton title="Zoom out" onClick={() => setZoom((z) => Math.max(0.1, z / 1.25))}>
            <ZoomOut size={16} />
          </ToolButton>
          <ToolButton title="Fit to screen" onClick={() => setZoom(1)}>
            <Maximize2 size={16} /> Fit
          </ToolButton>
          <ToolSeparator />
          <ToolButton title="Toggle diff overlay" active={showDiff} onClick={() => setShowDiff(!showDiff)}>
            <Crosshair size={16} /> Diff
          </ToolButton>
          <ToolSeparator />
          <div className="flex items-center gap-2 text-xs text-bc-text-muted">
            <span>Tolerance:</span>
            <input
              type="range"
              min={0}
              max={100}
              value={tolerance}
              onChange={(e) => setTolerance(Number(e.target.value))}
              className="w-24"
            />
            <span className="w-8 tabular-nums">{tolerance}</span>
          </div>
        </>
      }
      footer={
        <div className="flex items-center gap-4">
          {result && (
            <>
              <span>Left: {result.left_width}×{result.left_height}</span>
              <span>Right: {result.right_width}×{result.right_height}</span>
              <span className="text-bc-diff">Diff: {result.diff_percent.toFixed(2)}% ({result.diff_pixel_count} px)</span>
              <span>Zoom: {(zoom * 100).toFixed(0)}%</span>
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
          {loading ? "Comparing images..." : "Select image files to compare"}
        </div>
      ) : (
        <div ref={containerRef} className="flex h-full overflow-auto bg-bc-bg">
          <div className="flex-1 flex flex-col items-center justify-start p-4 overflow-auto">
            <div className="text-xs text-bc-text-muted mb-2">Left ({result.left_format})</div>
            <img
              src={result.left_data_url}
              alt="left"
              style={{ transform: `scale(${zoom})`, transformOrigin: "top left" }}
              className="max-w-none"
            />
          </div>
          <div className="w-px bg-bc-border" />
          <div className="flex-1 flex flex-col items-center justify-start p-4 overflow-auto">
            <div className="text-xs text-bc-text-muted mb-2">
              Right ({result.right_format})
            </div>
            <img
              src={showDiff ? result.diff_data_url : result.right_data_url}
              alt={showDiff ? "diff" : "right"}
              style={{ transform: `scale(${zoom})`, transformOrigin: "top left" }}
              className="max-w-none"
            />
          </div>
        </div>
      )}
    </ComparisonShell>
  );
}
