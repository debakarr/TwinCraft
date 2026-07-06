import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { compareTextFiles, writeTextFile } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";
import type { CompareResult, TextCompareOptions, DiffLine } from "@/types";
import {
  ChevronUp,
  ChevronDown,
  WrapText,
  Save,
  ArrowLeft,
  ArrowRight,
  CaseSensitive,
  Space,
} from "lucide-react";
import { clsx } from "clsx";

export function TextCompareView() {
  const { activeParams, fontSize } = useAppStore();
  const [leftPath, setLeftPath] = useState(activeParams?.left ?? "");
  const [rightPath, setRightPath] = useState(activeParams?.right ?? "");
  const [result, setResult] = useState<CompareResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [currentDiff, setCurrentDiff] = useState(-1);
  const [options, setOptions] = useState<TextCompareOptions>({
    ignore_whitespace: false,
    ignore_case: false,
    ignore_blank_lines: false,
    word_wrap: false,
    tab_size: 4,
  });

  const leftScrollRef = useRef<HTMLDivElement>(null);
  const rightScrollRef = useRef<HTMLDivElement>(null);
  const syncing = useRef(false);

  const runCompare = useCallback(async () => {
    if (!leftPath || !rightPath) return;
    setLoading(true);
    setError(null);
    try {
      const r = await compareTextFiles(leftPath, rightPath, options);
      setResult(r);
      setCurrentDiff(-1);
    } catch (e) {
      setError(String(e));
      setResult(null);
    } finally {
      setLoading(false);
    }
  }, [leftPath, rightPath, options]);

  useEffect(() => {
    if (leftPath && rightPath) runCompare();
  }, [runCompare]);

  const diffIndices = useMemo(() => {
    if (!result) return [];
    return result.lines
      .map((l, i) => (l.change_type !== "equal" ? i : -1))
      .filter((i) => i >= 0);
  }, [result]);

  const diffGroups = useMemo(() => {
    if (diffIndices.length === 0) return [];
    const groups: number[][] = [];
    let current: number[] = [diffIndices[0]];
    for (let i = 1; i < diffIndices.length; i++) {
      if (diffIndices[i] === diffIndices[i - 1] + 1) {
        current.push(diffIndices[i]);
      } else {
        groups.push(current);
        current = [diffIndices[i]];
      }
    }
    groups.push(current);
    return groups;
  }, [diffIndices]);

  const goToDiff = useCallback(
    (dir: "next" | "prev") => {
      if (!result || diffGroups.length === 0) return;
      if (dir === "next") {
        const next = diffGroups.findIndex((g) => g[0] > currentDiff);
        const idx = next >= 0 ? diffGroups[next][0] : diffGroups[0][0];
        setCurrentDiff(idx);
      } else {
        const prev = [...diffGroups].reverse().find((g) => g[0] < currentDiff);
        const idx = prev ? prev[0] : diffGroups[diffGroups.length - 1][0];
        setCurrentDiff(idx);
      }
    },
    [result, diffGroups, currentDiff]
  );

  useEffect(() => {
    if (currentDiff >= 0 && leftScrollRef.current) {
      const lineHeight = fontSize * 1.5;
      leftScrollRef.current.scrollTop = currentDiff * lineHeight - leftScrollRef.current.clientHeight / 3;
    }
  }, [currentDiff, fontSize]);

  const handleSyncScroll = useCallback((side: "left" | "right") => {
    if (syncing.current) return;
    syncing.current = true;
    const src = side === "left" ? leftScrollRef.current : rightScrollRef.current;
    const dst = side === "left" ? rightScrollRef.current : leftScrollRef.current;
    if (src && dst) {
      dst.scrollTop = src.scrollTop;
      dst.scrollLeft = src.scrollLeft;
    }
    requestAnimationFrame(() => {
      syncing.current = false;
    });
  }, []);

  const handleSave = useCallback(async (side: "left" | "right") => {
    if (!result) return;
    const path = side === "left" ? leftPath : rightPath;
    if (!path) return;
    const lines = result.lines
      .map((l) => {
        if (side === "left") {
          if (l.change_type === "inserted") return null;
          return l.content;
        } else {
          if (l.change_type === "deleted") return null;
          return l.content;
        }
      })
      .filter((l): l is string => l !== null);
    const content = lines.join("\n");
    await writeTextFile(path, content);
  }, [result, leftPath, rightPath]);

  const handleCopyLine = useCallback(async (dir: "left-to-right" | "right-to-left") => {
    if (!result || currentDiff < 0) return;
    setResult((prev) => {
      if (!prev) return prev;
      const newLines = [...prev.lines];
      const target = newLines[currentDiff];
      if (dir === "left-to-right" && target.change_type !== "equal") {
        newLines[currentDiff] = {
          ...target,
          content: target.content,
          change_type: "equal",
          inline_diffs: [],
        };
      }
      return { ...prev, lines: newLines };
    });
  }, [result, currentDiff]);

  const stats = result?.stats;

  return (
    <ComparisonShell
      type="text"
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={setLeftPath}
      onRightPathChange={setRightPath}
      onRefresh={runCompare}
      loading={loading}
      toolbar={
        <>
          <ToolButton title="Previous difference" onClick={() => goToDiff("prev")}>
            <ChevronUp size={16} />
          </ToolButton>
          <ToolButton title="Next difference" onClick={() => goToDiff("next")}>
            <ChevronDown size={16} />
          </ToolButton>
          <span className="text-xs text-bc-text-muted px-1">
            {diffGroups.length > 0 ? `${diffGroups.length} differences` : "No differences"}
          </span>
          <ToolSeparator />
          <ToolButton
            title="Copy line left to right"
            onClick={() => handleCopyLine("left-to-right")}
            disabled={currentDiff < 0}
          >
            <ArrowRight size={16} />
          </ToolButton>
          <ToolButton
            title="Copy line right to left"
            onClick={() => handleCopyLine("right-to-left")}
            disabled={currentDiff < 0}
          >
            <ArrowLeft size={16} />
          </ToolButton>
          <ToolSeparator />
          <ToolButton
            title="Toggle word wrap"
            active={options.word_wrap}
            onClick={() => setOptions((o) => ({ ...o, word_wrap: !o.word_wrap }))}
          >
            <WrapText size={16} />
          </ToolButton>
          <ToolButton
            title="Ignore whitespace"
            active={options.ignore_whitespace}
            onClick={() => setOptions((o) => ({ ...o, ignore_whitespace: !o.ignore_whitespace }))}
          >
            <Space size={16} />
          </ToolButton>
          <ToolButton
            title="Ignore case"
            active={options.ignore_case}
            onClick={() => setOptions((o) => ({ ...o, ignore_case: !o.ignore_case }))}
          >
            <CaseSensitive size={16} />
          </ToolButton>
          <ToolSeparator />
          <ToolButton title="Save left" onClick={() => handleSave("left")}>
            <Save size={16} /> L
          </ToolButton>
          <ToolButton title="Save right" onClick={() => handleSave("right")}>
            <Save size={16} /> R
          </ToolButton>
        </>
      }
      footer={
        <div className="flex items-center gap-4">
          {stats && (
            <>
              <span>Equal: {stats.equal_lines}</span>
              <span className="text-bc-diff">Modified: {stats.modified_lines}</span>
              <span className="text-bc-equal">Added: {stats.inserted_lines}</span>
              <span className="text-bc-left">Deleted: {stats.deleted_lines}</span>
              <span>Lines: {stats.total_left} / {stats.total_right}</span>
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
          {loading ? "Comparing..." : "Select files to compare"}
        </div>
      ) : (
        <div className="flex h-full overflow-hidden">
          <DiffPane
            side="left"
            lines={result.lines}
            scrollRef={leftScrollRef}
            onScroll={() => handleSyncScroll("left")}
            fontSize={fontSize}
            wordWrap={options.word_wrap}
            currentDiff={currentDiff}
            diffGroups={diffGroups}
          />
          <div className="w-1 bg-bc-border shrink-0" />
          <DiffPane
            side="right"
            lines={result.lines}
            scrollRef={rightScrollRef}
            onScroll={() => handleSyncScroll("right")}
            fontSize={fontSize}
            wordWrap={options.word_wrap}
            currentDiff={currentDiff}
            diffGroups={diffGroups}
          />
        </div>
      )}
    </ComparisonShell>
  );
}

interface DiffPaneProps {
  side: "left" | "right";
  lines: DiffLine[];
  scrollRef: React.RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  fontSize: number;
  wordWrap: boolean;
  currentDiff: number;
  diffGroups: number[][];
}

function DiffPane({
  side,
  lines,
  scrollRef,
  onScroll,
  fontSize,
  wordWrap,
  currentDiff,
  diffGroups,
}: DiffPaneProps) {
  const lineHeight = fontSize * 1.5;
  const gutterWidth = 48;

  const renderContent = (line: DiffLine) => {
    if (side === "left") {
      if (line.change_type === "inserted") {
        return null;
      }
      if (line.change_type === "modified" && line.inline_diffs.length > 0) {
        return renderInlineDiff(line.content, line.inline_diffs, "left");
      }
      return line.content;
    } else {
      if (line.change_type === "deleted") {
        return null;
      }
      if (line.change_type === "modified" && line.inline_diffs.length > 0) {
        return renderInlineDiff(line.content, line.inline_diffs, "right");
      }
      return line.content;
    }
  };

  const isLineVisible = (line: DiffLine) => {
    if (side === "left") {
      return line.change_type !== "inserted";
    }
    return line.change_type !== "deleted";
  };

  return (
    <div
      ref={scrollRef}
      onScroll={onScroll}
      className="flex-1 overflow-auto bg-bc-bg"
      style={{ fontFamily: "var(--font-mono)" }}
    >
      <div style={{ minWidth: wordWrap ? "auto" : "max-content" }}>
        {lines.map((line, i) => {
          const visible = isLineVisible(line);
          const lineNo = side === "left" ? line.line_number_left : line.line_number_right;
          const isDiff = line.change_type !== "equal";
          const inCurrentDiff = diffGroups.some(
            (g) => i >= g[0] && i <= g[g.length - 1] && g.includes(currentDiff)
          );

          let bgClass = "";
          if (line.change_type === "modified") bgClass = "diff-modified-left";
          else if (side === "right" && line.change_type === "inserted") bgClass = "diff-added-right";
          else if (side === "left" && line.change_type === "deleted") bgClass = "diff-deleted-left";

          if (!visible) {
            return (
              <div
                key={i}
                className="flex items-center"
                style={{ height: lineHeight }}
              >
                <div
                  className="shrink-0 text-right pr-2 text-bc-text-muted/30 select-none border-r border-bc-border"
                  style={{ width: gutterWidth, fontSize: fontSize * 0.8 }}
                >
                  ~
                </div>
                <div
                  className="flex-1 px-2"
                  style={{ height: lineHeight, fontSize }}
                >
                  <span className="text-bc-text-muted/20">~</span>
                </div>
              </div>
            );
          }

          return (
            <div
              key={i}
              className={clsx(
                "flex items-start",
                bgClass,
                inCurrentDiff && "ring-1 ring-inset ring-bc-blue/40"
              )}
              style={{ minHeight: lineHeight }}
            >
              <div
                className="shrink-0 text-right pr-2 text-bc-text-muted select-none border-r border-bc-border sticky left-0 bg-inherit"
                style={{ width: gutterWidth, fontSize: fontSize * 0.8, lineHeight: `${lineHeight}px` }}
              >
                {lineNo ?? ""}
              </div>
              <div
                className={clsx("flex-1 px-2 whitespace-pre", wordWrap && "whitespace-pre-wrap break-all")}
                style={{ fontSize, lineHeight: `${lineHeight}px`, color: isDiff ? undefined : undefined }}
              >
                {renderContent(line) || "\u00a0"}
              </div>
            </div>
          );
        })}
        {lines.length === 0 && (
          <div className="p-4 text-bc-text-muted text-sm">Empty file</div>
        )}
      </div>
    </div>
  );
}

function renderInlineDiff(content: string, diffs: { left_start: number; left_end: number; right_start: number; right_end: number; left_text: string; right_text: string }[], side: "left" | "right") {
  const chars = Array.from(content);
  const ranges =
    side === "left"
      ? diffs.map((d) => ({ start: d.left_start, end: d.left_end }))
      : diffs.map((d) => ({ start: d.right_start, end: d.right_end }));

  if (ranges.length === 0) return content;

  const result: React.ReactNode[] = [];
  let pos = 0;
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  for (const r of sorted) {
    if (r.start > pos) {
      result.push(chars.slice(pos, r.start).join(""));
    }
    result.push(
      <span key={r.start} className="diff-inline-highlight">
        {chars.slice(r.start, r.end).join("")}
      </span>
    );
    pos = Math.max(pos, r.end);
  }
  if (pos < chars.length) {
    result.push(chars.slice(pos).join(""));
  }
  return <>{result}</>;
}
