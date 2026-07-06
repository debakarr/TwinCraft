import { useState, useEffect, useCallback } from "react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { compareFolders, syncFolders } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";
import type { FolderCompareResult } from "@/types";
import { ArrowRight, ArrowLeft, ArrowLeftRight, RefreshCw, Check } from "lucide-react";
import { clsx } from "clsx";

export function FolderSyncView() {
  const { activeParams } = useAppStore();
  const [leftPath, setLeftPath] = useState(activeParams?.left ?? "");
  const [rightPath, setRightPath] = useState(activeParams?.right ?? "");
  const [result, setResult] = useState<FolderCompareResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [direction, setDirection] = useState<"left-to-right" | "right-to-left" | "mirror">("left-to-right");
  const [syncing, setSyncing] = useState(false);
  const [synced, setSynced] = useState(false);

  const runCompare = useCallback(async () => {
    if (!leftPath || !rightPath) return;
    setLoading(true);
    setError(null);
    setSynced(false);
    try {
      const r = await compareFolders(leftPath, rightPath, {
        compare_contents: false,
        include_hidden: true,
        include_subfolders: true,
        file_filter: null,
        exclude_filter: null,
        respect_case: false,
      });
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

  const handleSync = useCallback(async () => {
    if (!leftPath || !rightPath) return;
    setSyncing(true);
    setError(null);
    try {
      await syncFolders(leftPath, rightPath, direction);
      setSynced(true);
      await runCompare();
    } catch (e) {
      setError(String(e));
    } finally {
      setSyncing(false);
    }
  }, [leftPath, rightPath, direction, runCompare]);

  return (
    <ComparisonShell
      type="sync"
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={setLeftPath}
      onRightPathChange={setRightPath}
      onRefresh={runCompare}
      loading={loading}
      toolbar={
        <>
          <ToolButton
            title="Sync left to right"
            active={direction === "left-to-right"}
            onClick={() => setDirection("left-to-right")}
          >
            <ArrowRight size={16} /> Left → Right
          </ToolButton>
          <ToolButton
            title="Sync right to left"
            active={direction === "right-to-left"}
            onClick={() => setDirection("right-to-left")}
          >
            <ArrowLeft size={16} /> Right → Left
          </ToolButton>
          <ToolButton
            title="Mirror (right = left)"
            active={direction === "mirror"}
            onClick={() => setDirection("mirror")}
          >
            <ArrowLeftRight size={16} /> Mirror
          </ToolButton>
          <ToolSeparator />
          <button
            onClick={handleSync}
            disabled={syncing || !result}
            className="flex items-center gap-1.5 rounded-md bg-bc-blue px-3 py-1 text-sm font-medium text-white hover:bg-bc-blue-dark disabled:opacity-40"
          >
            {syncing ? <RefreshCw size={14} className="animate-spin" /> : synced ? <Check size={14} /> : <RefreshCw size={14} />}
            {syncing ? "Syncing..." : synced ? "Synced" : "Sync Now"}
          </button>
        </>
      }
      footer={
        <div className="flex items-center gap-4">
          {result && (
            <>
              <span>Equal: {result.stats.equal}</span>
              <span className="text-bc-diff">Different: {result.stats.different}</span>
              <span className="text-bc-left">Left only: {result.stats.left_only}</span>
              <span className="text-bc-right">Right only: {result.stats.right_only}</span>
            </>
          )}
          {error && <span className="text-bc-diff">Error: {error}</span>}
        </div>
      }
    >
      <div className="flex h-full">
        <div className="flex-1 overflow-auto p-4">
          <h3 className="text-sm font-semibold mb-3">Sync Preview ({direction})</h3>
          {error ? (
            <div className="text-bc-diff p-4">{error}</div>
          ) : !result ? (
            <div className="text-bc-text-muted">{loading ? "Comparing..." : "Select folders to sync"}</div>
          ) : (
            <div className="space-y-1">
              <SyncPreview entries={result.entries} direction={direction} />
            </div>
          )}
        </div>
        <div className="w-64 border-l border-bc-border bg-bc-panel p-4 overflow-auto">
          <h4 className="text-xs font-semibold text-bc-text-muted uppercase mb-2">Sync Actions</h4>
          {result && (
            <div className="space-y-1.5 text-xs">
              <div className="flex justify-between">
                <span className="text-bc-equal">Will copy (different):</span>
                <span className="font-mono">{result.stats.different}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-bc-left">{direction === "left-to-right" ? "Will copy (left-only):" : "Will delete:"}</span>
                <span className="font-mono">
                  {direction === "left-to-right" ? result.stats.left_only : direction === "mirror" ? result.stats.right_only : "—"}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-bc-right">{direction === "right-to-left" ? "Will copy (right-only):" : "Already equal:"}</span>
                <span className="font-mono">
                  {direction === "right-to-left" ? result.stats.right_only : result.stats.equal}
                </span>
              </div>
            </div>
          )}
        </div>
      </div>
    </ComparisonShell>
  );
}

function SyncPreview({
  entries,
  direction,
  depth = 0,
}: {
  entries: import("@/types").FolderEntry[];
  direction: string;
  depth?: number;
}) {
  return (
    <>
      {entries.map((e) => {
        let action = "";
        let color = "";
        if (e.status === "equal" || e.status === "folder_equal") {
          action = "Skip";
          color = "text-bc-text-muted";
        } else if (e.status === "left_only" || e.status === "folder_left_only") {
          if (direction === "left-to-right") {
            action = "Copy →";
            color = "text-bc-left";
          } else if (direction === "mirror") {
            action = "Copy →";
            color = "text-bc-left";
          } else {
            action = "Skip";
            color = "text-bc-text-muted";
          }
        } else if (e.status === "right_only" || e.status === "folder_right_only") {
          if (direction === "right-to-left") {
            action = "← Copy";
            color = "text-bc-right";
          } else if (direction === "mirror") {
            action = "Delete";
            color = "text-bc-diff";
          } else {
            action = "Skip";
            color = "text-bc-text-muted";
          }
        } else {
          action = direction === "left-to-right" ? "Copy →" : direction === "right-to-left" ? "← Copy" : "Copy →";
          color = "text-bc-newer";
        }
        return (
          <div key={e.relative_path}>
            <div
              className={clsx("flex items-center gap-2 rounded px-2 py-1 text-sm", color)}
              style={{ paddingLeft: depth * 16 + 8 }}
            >
              <span className="flex-1 truncate">{e.name}</span>
              <span className="text-xs font-medium">{action}</span>
            </div>
            {e.children.length > 0 && (
              <SyncPreview entries={e.children} direction={direction} depth={depth + 1} />
            )}
          </div>
        );
      })}
    </>
  );
}
