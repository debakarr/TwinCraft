import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { mergeFiles, writeTextFile } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";
import type { MergeResult, MergeLine, MergeChangeType } from "@/types";
import {
  ChevronUp,
  ChevronDown,
  ArrowLeft,
  ArrowRight,
  Save,
  Check,
  GitBranch,
} from "lucide-react";
import { clsx } from "clsx";

export function TextMergeView() {
  const { activeParams, fontSize } = useAppStore();
  const [leftPath, setLeftPath] = useState(activeParams?.left ?? "");
  const [rightPath, setRightPath] = useState(activeParams?.right ?? "");
  const [basePath, setBasePath] = useState(activeParams?.base ?? "");
  const [result, setResult] = useState<MergeResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [currentConflict, setCurrentConflict] = useState(-1);
  const leftRef = useRef<HTMLDivElement>(null);

  const runMerge = useCallback(async () => {
    if (!leftPath || !rightPath) return;
    setLoading(true);
    setError(null);
    try {
      const r = await mergeFiles(leftPath, rightPath, basePath || undefined);
      setResult(r);
      const firstConflict = r.lines.findIndex((l) => l.change_type === "conflict");
      setCurrentConflict(firstConflict);
    } catch (e) {
      setError(String(e));
      setResult(null);
    } finally {
      setLoading(false);
    }
  }, [leftPath, rightPath, basePath]);

  useEffect(() => {
    if (leftPath && rightPath) runMerge();
  }, [runMerge]);

  const conflictIndices = useMemo(() => {
    if (!result) return [];
    return result.lines.map((l, i) => (l.change_type === "conflict" ? i : -1)).filter((i) => i >= 0);
  }, [result]);

  const goToConflict = useCallback(
    (dir: "next" | "prev") => {
      if (conflictIndices.length === 0) return;
      if (dir === "next") {
        const next = conflictIndices.find((i) => i > currentConflict);
        setCurrentConflict(next ?? conflictIndices[0]);
      } else {
        const prev = [...conflictIndices].reverse().find((i) => i < currentConflict);
        setCurrentConflict(prev ?? conflictIndices[conflictIndices.length - 1]);
      }
    },
    [conflictIndices, currentConflict]
  );

  useEffect(() => {
    if (currentConflict >= 0 && leftRef.current) {
      const lineHeight = fontSize * 1.5;
      leftRef.current.scrollTop =
        currentConflict * lineHeight - leftRef.current.clientHeight / 3;
    }
  }, [currentConflict, fontSize]);

  const resolveLine = useCallback((index: number, choice: "left" | "right" | "both" | "base") => {
    setResult((prev) => {
      if (!prev) return prev;
      const lines = [...prev.lines];
      const line = lines[index];
      let output = "";
      if (choice === "left") output = line.left_content ?? "";
      else if (choice === "right") output = line.right_content ?? "";
      else if (choice === "base") output = line.base_content ?? "";
      else if (choice === "both") {
        output = (line.left_content ?? "") + "\n" + (line.right_content ?? "");
      }
      lines[index] = { ...line, output, change_type: "stable", resolved: true };
      return {
        ...prev,
        lines,
        conflict_count: lines.filter((l) => !l.resolved && l.change_type === "conflict").length,
        resolved_count: lines.filter((l) => l.resolved).length,
      };
    });
  }, []);

  const resolveAll = useCallback((choice: "left" | "right") => {
    setResult((prev) => {
      if (!prev) return prev;
      const lines = prev.lines.map((l) => {
        if (l.change_type === "conflict") {
          const output = choice === "left" ? (l.left_content ?? "") : (l.right_content ?? "");
          return { ...l, output, change_type: "stable" as MergeChangeType, resolved: true };
        }
        return l;
      });
      return {
        ...prev,
        lines,
        conflict_count: 0,
        resolved_count: lines.length,
      };
    });
  }, []);

  const handleSaveOutput = useCallback(async () => {
    if (!result) return;
    const content = result.lines.map((l) => l.output).join("\n");
    const path = rightPath.replace(/(\.[^.]+)?$/, "_merged$1");
    await writeTextFile(path, content);
  }, [result, rightPath]);

  return (
    <ComparisonShell
      type="merge"
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={setLeftPath}
      onRightPathChange={setRightPath}
      onRefresh={runMerge}
      loading={loading}
      basePath={basePath}
      onBasePathChange={setBasePath}
      toolbar={
        <>
          <ToolButton title="Previous conflict" onClick={() => goToConflict("prev")}>
            <ChevronUp size={16} />
          </ToolButton>
          <ToolButton title="Next conflict" onClick={() => goToConflict("next")}>
            <ChevronDown size={16} />
          </ToolButton>
          <span className="text-xs text-bc-text-muted px-1">
            {conflictIndices.length > 0 ? `${conflictIndices.length} conflicts` : "No conflicts"}
          </span>
          <ToolSeparator />
          <ToolButton title="Resolve all with left" onClick={() => resolveAll("left")}>
            <ArrowLeft size={16} /> All L
          </ToolButton>
          <ToolButton title="Resolve all with right" onClick={() => resolveAll("right")}>
            All R <ArrowRight size={16} />
          </ToolButton>
          <ToolSeparator />
          <ToolButton title="Save merged output" onClick={handleSaveOutput}>
            <Save size={16} /> Save Output
          </ToolButton>
        </>
      }
      footer={
        <div className="flex items-center gap-4">
          {result && (
            <>
              <span>Lines: {result.total_lines}</span>
              <span className="text-bc-diff">Conflicts: {conflictIndices.length}</span>
              <span className="text-bc-equal">Resolved: {result.resolved_count}</span>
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
          {loading ? "Merging..." : "Select files to merge"}
        </div>
      ) : (
        <div ref={leftRef} className="h-full overflow-auto bg-bc-bg">
          <div style={{ fontFamily: "var(--font-mono)" }}>
            {result.lines.map((line, i) => (
              <MergeLineRow
                key={i}
                line={line}
                index={i}
                fontSize={fontSize}
                isCurrent={i === currentConflict}
                onResolve={resolveLine}
              />
            ))}
          </div>
        </div>
      )}
    </ComparisonShell>
  );
}

interface MergeLineRowProps {
  line: MergeLine;
  index: number;
  fontSize: number;
  isCurrent: boolean;
  onResolve: (index: number, choice: "left" | "right" | "both" | "base") => void;
}

function MergeLineRow({ line, index, fontSize, isCurrent, onResolve }: MergeLineRowProps) {
  const lineHeight = fontSize * 1.5;
  const isConflict = line.change_type === "conflict";
  const isLeftOnly = line.change_type === "left_only";
  const isRightOnly = line.change_type === "right_only";
  const isModified = line.change_type === "base_modified";

  let bgClass = "";
  if (isConflict) bgClass = "conflict-line";
  else if (isLeftOnly) bgClass = "diff-deleted-left";
  else if (isRightOnly) bgClass = "diff-added-right";
  else if (isModified) bgClass = "diff-modified-left";

  return (
    <div
      className={clsx(
        "flex items-start border-b border-bc-border/10",
        bgClass,
        isCurrent && "ring-1 ring-inset ring-bc-diff/60"
      )}
      style={{ minHeight: lineHeight }}
    >
      <div
        className="shrink-0 text-right pr-2 text-bc-text-muted/60 select-none border-r border-bc-border/50"
        style={{ width: 40, fontSize: fontSize * 0.75, lineHeight: `${lineHeight}px` }}
      >
        {line.left_number ?? ""}
      </div>
      <div
        className="shrink-0 text-right pr-2 text-bc-text-muted/40 select-none border-r border-bc-border/30"
        style={{ width: 36, fontSize: fontSize * 0.75, lineHeight: `${lineHeight}px` }}
      >
        {line.base_number ?? ""}
      </div>
      <div
        className="shrink-0 text-right pr-2 text-bc-text-muted/60 select-none border-r border-bc-border/50"
        style={{ width: 40, fontSize: fontSize * 0.75, lineHeight: `${lineHeight}px` }}
      >
        {line.right_number ?? ""}
      </div>
      <div
        className="flex-1 px-2 whitespace-pre-wrap break-all"
        style={{ fontSize, lineHeight: `${lineHeight}px` }}
      >
        {line.output || "\u00a0"}
      </div>
      {isConflict && (
        <div className="flex items-center gap-0.5 px-1 shrink-0" style={{ minHeight: lineHeight }}>
          <button
            onClick={() => onResolve(index, "left")}
            className="toolbar-btn rounded p-1 text-bc-left"
            title="Take left"
          >
            <ArrowLeft size={14} />
          </button>
          <button
            onClick={() => onResolve(index, "right")}
            className="toolbar-btn rounded p-1 text-bc-right"
            title="Take right"
          >
            <ArrowRight size={14} />
          </button>
          <button
            onClick={() => onResolve(index, "both")}
            className="toolbar-btn rounded p-1 text-bc-newer"
            title="Take both"
          >
            <GitBranch size={14} />
          </button>
          <button
            onClick={() => onResolve(index, "base")}
            className="toolbar-btn rounded p-1 text-bc-text-muted"
            title="Take base"
          >
            <Check size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
