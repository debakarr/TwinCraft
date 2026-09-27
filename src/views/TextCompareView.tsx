import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { RestoreBanner } from "@/components/RestoreBanner";
import { readFileText, diffText, saveTextToFile, defaultTextOptions, reloadFromDisk } from "@/lib/api";
import { useUnsavedGuard } from "@/lib/useUnsavedGuard";
import { copyBlock, copyAll, type CopyDirection } from "@/lib/textOps";
import { aliveOrEmpty, deadDisplayNames, displayName } from "@/lib/fileStore";
import { useAppStore } from "@/stores/appStore";
import type { CompareResult, TextCompareOptions, DiffLine, InlineDiff } from "@/types";
import {
  ChevronUp,
  ChevronDown,
  WrapText,
  Save,
  ArrowLeft,
  ArrowRight,
  ArrowLeftToLine,
  ArrowRightToLine,
  CaseSensitive,
  Space,
  AlignJustify,
} from "lucide-react";
import { clsx } from "clsx";

export function TextCompareView() {
  const { activeParams, fontSize } = useAppStore();
  // Keys from a previous session that didn't survive a reload are reset to
  // "" so the pickers show a placeholder (instead of a stale filename) and
  // the banner below tells the user to just Browse again.
  const [leftPath, setLeftPath] = useState(() => aliveOrEmpty(activeParams?.left));
  const [rightPath, setRightPath] = useState(() => aliveOrEmpty(activeParams?.right));
  const [unrestorable] = useState(() =>
    deadDisplayNames([activeParams?.left, activeParams?.right])
  );
  const [result, setResult] = useState<CompareResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [currentDiff, setCurrentDiff] = useState(-1);
  // Tracked per side: saving one side must not hide the other's unsaved edits.
  const [dirty, setDirty] = useState({ left: false, right: false });
  const anyDirty = dirty.left || dirty.right;
  const confirmDiscard = useUnsavedGuard(anyDirty);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [wordWrap, setWordWrap] = useState(false);
  const [options, setOptions] = useState<TextCompareOptions>(defaultTextOptions);

  const trailingRef = useRef({ left: false, right: false });
  // Where each side saves to after a "Save As" created a new file. Kept out
  // of leftPath/rightPath so saving doesn't trigger a pointless recompare.
  const saveTargetRef = useRef<{ left?: string; right?: string }>({});
  useEffect(() => {
    saveTargetRef.current = {};
  }, [leftPath, rightPath]);
  const leftScrollRef = useRef<HTMLDivElement>(null);
  const rightScrollRef = useRef<HTMLDivElement>(null);
  const gutterScrollRef = useRef<HTMLDivElement>(null);
  const syncing = useRef(false);

  const runCompare = useCallback(async () => {
    if (!leftPath || !rightPath) return;
    setLoading(true);
    setError(null);
    setStatusMsg(null);
    try {
      const [leftRaw, rightRaw] = await Promise.all([
        readFileText(leftPath),
        readFileText(rightPath),
      ]);
      trailingRef.current = { left: leftRaw.endsWith("\n"), right: rightRaw.endsWith("\n") };
      const r = diffText(leftRaw, rightRaw, options);
      setResult(r);
      setDirty({ left: false, right: false });
      const first = r.lines.findIndex((l) => l.change_type !== "equal");
      setCurrentDiff(first);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setResult(null);
    } finally {
      setLoading(false);
    }
  }, [leftPath, rightPath, options]);

  useEffect(() => {
    if (leftPath && rightPath) runCompare();
  }, [runCompare]);

  // Every action that recompares throws away in-memory edits, so it asks first.
  const guarded = useCallback(
    <A extends unknown[]>(fn: (...args: A) => void) =>
      (...args: A) => {
        if (confirmDiscard()) fn(...args);
      },
    [confirmDiscard]
  );

  const handleRefresh = useCallback(async () => {
    if (!confirmDiscard()) return;
    // Re-read through the retained handles so edits made outside the app show up.
    await Promise.all([reloadFromDisk(leftPath), reloadFromDisk(rightPath)]);
    await runCompare();
  }, [confirmDiscard, leftPath, rightPath, runCompare]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.altKey && e.key === "ArrowDown") {
        e.preventDefault();
        goToDiff("next");
      } else if (e.altKey && e.key === "ArrowUp") {
        e.preventDefault();
        goToDiff("prev");
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  });

  const diffGroups = useMemo(() => {
    if (!result) return [];
    const groups: number[][] = [];
    let current: number[] | null = null;
    result.lines.forEach((l, i) => {
      if (l.change_type !== "equal") {
        if (current && i === current[current.length - 1] + 1) current.push(i);
        else {
          current = [i];
          groups.push(current);
        }
      }
    });
    return groups;
  }, [result]);

  const goToDiff = useCallback(
    (dir: "next" | "prev") => {
      if (diffGroups.length === 0) return;
      const flat = diffGroups.map((g) => g[0]);
      let idx: number;
      if (dir === "next") {
        idx = flat.find((s) => s > currentDiff) ?? flat[0];
      } else {
        idx = [...flat].reverse().find((s) => s < currentDiff) ?? flat[flat.length - 1];
      }
      setCurrentDiff(idx);
      scrollToRow(idx);
    },
    [diffGroups, currentDiff]
  );

  const rowRefs = useRef<Map<number, HTMLDivElement | null>>(new Map());
  const scrollToRow = (rowIndex: number) => {
    requestAnimationFrame(() => {
      const el = rowRefs.current.get(rowIndex);
      const sc = leftScrollRef.current;
      if (el && sc) {
        const top = el.offsetTop;
        sc.scrollTop = top - sc.clientHeight / 3;
        if (rightScrollRef.current) rightScrollRef.current.scrollTop = sc.scrollTop;
      }
    });
  };

  const handleSyncScroll = useCallback((side: "left" | "right") => {
    if (syncing.current) return;
    syncing.current = true;
    const src = side === "left" ? leftScrollRef.current : rightScrollRef.current;
    const dst = side === "left" ? rightScrollRef.current : leftScrollRef.current;
    if (src && dst) {
      dst.scrollTop = src.scrollTop;
      dst.scrollLeft = src.scrollLeft;
    }
    if (src && gutterScrollRef.current) gutterScrollRef.current.scrollTop = src.scrollTop;
    requestAnimationFrame(() => {
      syncing.current = false;
    });
  }, []);

  const handleCopyRows = useCallback(
    (dir: CopyDirection, rowIndexes: number[], msg: string) => {
      if (!result) return;
      setResult((prev) => {
        if (!prev) return prev;
        return copyBlock(prev.lines, rowIndexes, prev.stats, dir);
      });
      setDirty((d) => (dir === "left-to-right" ? { ...d, right: true } : { ...d, left: true }));
      setStatusMsg(msg);
    },
    [result]
  );

  const handleCopyRow = useCallback(
    (dir: CopyDirection, rowIndex: number) => {
      handleCopyRows(dir, [rowIndex], "Line copied. Save the modified side to persist.");
    },
    [handleCopyRows]
  );

  const handleCopyBlock = useCallback(
    (dir: CopyDirection) => {
      const group = diffGroups.find((g) => g.includes(currentDiff));
      if (!group || !result) return;
      handleCopyRows(dir, group, "Block copied. Save the modified side to persist.");
    },
    [diffGroups, currentDiff, result, handleCopyRows]
  );

  const handleCopyAll = useCallback(
    (dir: CopyDirection) => {
      if (!result) return;
      setResult((prev) => {
        if (!prev) return prev;
        return copyAll(prev.lines, prev.stats, dir);
      });
      if (dir === "left-to-right") trailingRef.current.right = trailingRef.current.left;
      else trailingRef.current.left = trailingRef.current.right;
      setDirty((d) => (dir === "left-to-right" ? { ...d, right: true } : { ...d, left: true }));
      setStatusMsg(
        dir === "left-to-right"
          ? "Whole file copied left → right. Save right to persist."
          : "Whole file copied right → left. Save left to persist."
      );
    },
    [result]
  );

  const reconstruct = useCallback(
    (side: "left" | "right"): string | null => {
      if (!result) return null;
      const parts: string[] = [];
      for (const line of result.lines) {
        const c = side === "left" ? line.left_content : line.right_content;
        if (c !== null) parts.push(c);
      }
      const trailing = side === "left" ? trailingRef.current.left : trailingRef.current.right;
      return parts.join("\n") + (trailing && parts.length > 0 ? "\n" : "");
    },
    [result]
  );

  const handleSave = useCallback(
    async (side: "left" | "right") => {
      const pathKey = saveTargetRef.current[side] ?? (side === "left" ? leftPath : rightPath);
      const content = reconstruct(side);
      if (!pathKey || content === null) return;
      try {
        const name = displayName(pathKey);
        const res = await saveTextToFile(pathKey, name, content);
        if (res.mode === "cancelled") return;
        setStatusMsg(res.mode === "download" ? `Downloaded ${name}` : `Saved ${name}`);
        if (res.key) {
          setDirty((d) => ({ ...d, [side]: false }));
          if (res.key !== pathKey) saveTargetRef.current[side] = res.key;
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [leftPath, rightPath, reconstruct]
  );

  const stats = result?.stats;

  return (
    <ComparisonShell
      type="text"
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={guarded(setLeftPath)}
      onRightPathChange={guarded(setRightPath)}
      onRefresh={handleRefresh}
      loading={loading}
      confirmLeave={confirmDiscard}
      centerActions={
        <>
          <button
            title="Copy whole file left to right"
            onClick={() => handleCopyAll("left-to-right")}
            disabled={!result}
            className="toolbar-btn rounded-md p-1.5 text-bc-text-muted hover:text-bc-text disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ArrowRightToLine size={16} />
          </button>
          <button
            title="Copy whole file right to left"
            onClick={() => handleCopyAll("right-to-left")}
            disabled={!result}
            className="toolbar-btn rounded-md p-1.5 text-bc-text-muted hover:text-bc-text disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ArrowLeftToLine size={16} />
          </button>
        </>
      }
      toolbar={
        <>
          <ToolButton title="Previous difference (Alt+↑)" onClick={() => goToDiff("prev")}>
            <ChevronUp size={16} />
          </ToolButton>
          <ToolButton title="Next difference (Alt+↓)" onClick={() => goToDiff("next")}>
            <ChevronDown size={16} />
          </ToolButton>
          <span className="text-xs text-bc-text-muted px-1">
            {diffGroups.length > 0
              ? `${diffGroups.findIndex((g) => g.includes(currentDiff)) >= 0 ? diffGroups.findIndex((g) => g.includes(currentDiff)) + 1 : "–"}/${diffGroups.length} differences`
              : "No differences"}
          </span>
          <ToolSeparator />
          <ToolButton
            title="Copy current block left to right"
            onClick={() => handleCopyBlock("left-to-right")}
            disabled={currentDiff < 0}
          >
            <ArrowRight size={16} />
          </ToolButton>
          <ToolButton
            title="Copy current block right to left"
            onClick={() => handleCopyBlock("right-to-left")}
            disabled={currentDiff < 0}
          >
            <ArrowLeft size={16} />
          </ToolButton>
          <ToolSeparator />
          <ToolButton title="Toggle word wrap" active={wordWrap} onClick={() => setWordWrap((w) => !w)}>
            <WrapText size={16} />
          </ToolButton>
          <ToolButton
            title="Ignore whitespace"
            active={options.ignore_whitespace}
            onClick={guarded(() => setOptions((o) => ({ ...o, ignore_whitespace: !o.ignore_whitespace })))}
          >
            <Space size={16} />
          </ToolButton>
          <ToolButton
            title="Ignore case"
            active={options.ignore_case}
            onClick={guarded(() => setOptions((o) => ({ ...o, ignore_case: !o.ignore_case })))}
          >
            <CaseSensitive size={16} />
          </ToolButton>
          <ToolButton
            title="Ignore blank lines"
            active={options.ignore_blank_lines}
            onClick={guarded(() => setOptions((o) => ({ ...o, ignore_blank_lines: !o.ignore_blank_lines })))}
          >
            <AlignJustify size={16} />
          </ToolButton>
          <ToolSeparator />
          <ToolButton title="Save left" onClick={() => handleSave("left")} disabled={!dirty.left}>
            <Save size={16} /> L{dirty.left ? " •" : ""}
          </ToolButton>
          <ToolButton title="Save right" onClick={() => handleSave("right")} disabled={!dirty.right}>
            <Save size={16} /> R{dirty.right ? " •" : ""}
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
              <span>
                Lines: {stats.total_left} / {stats.total_right}
              </span>
            </>
          )}
          {statusMsg && <span className="text-bc-equal">{statusMsg}</span>}
          {error && <span className="text-bc-diff">Error: {error}</span>}
        </div>
      }
    >
      <div className="flex h-full flex-col">
        <RestoreBanner names={unrestorable} />
        <div className="flex-1 overflow-hidden">
      {error && !result ? (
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
            wordWrap={wordWrap}
            currentGroup={diffGroups.find((g) => g.includes(currentDiff)) ?? null}
            registerRef={(i, el) => rowRefs.current.set(i, el)}
          />
          <DiffGutter
            lines={result.lines}
            lineHeight={fontSize * 1.5}
            currentGroup={diffGroups.find((g) => g.includes(currentDiff)) ?? null}
            scrollRef={gutterScrollRef}
            onCopyRow={handleCopyRow}
          />
          <div className="w-1 bg-bc-border shrink-0" />
          <DiffPane
            side="right"
            lines={result.lines}
            scrollRef={rightScrollRef}
            onScroll={() => handleSyncScroll("right")}
            fontSize={fontSize}
            wordWrap={wordWrap}
            currentGroup={diffGroups.find((g) => g.includes(currentDiff)) ?? null}
            registerRef={(i, el) => rowRefs.current.set(i, el)}
          />
        </div>
      )}
        </div>
      </div>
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
  currentGroup: number[] | null;
  registerRef: (index: number, el: HTMLDivElement | null) => void;
}

function DiffPane({
  side,
  lines,
  scrollRef,
  onScroll,
  fontSize,
  wordWrap,
  currentGroup,
  registerRef,
}: DiffPaneProps) {
  const lineHeight = fontSize * 1.5;
  const gutterWidth = 48;

  const visible = (line: DiffLine) =>
    side === "left" ? line.change_type !== "inserted" : line.change_type !== "deleted";

  return (
    <div
      ref={scrollRef}
      onScroll={onScroll}
      className="flex-1 overflow-auto bg-bc-bg"
      style={{ fontFamily: "var(--font-mono)" }}
    >
      <div style={{ minWidth: wordWrap ? "auto" : "max-content" }}>
        {lines.map((line, i) => {
          if (!visible(line)) {
            return (
              <div
                key={i}
                ref={(el) => registerRef(i, el)}
                className="flex items-center bg-bc-bg/60"
                style={{ height: lineHeight }}
              >
                <div
                  className="shrink-0 text-right pr-2 text-bc-text-muted/30 select-none border-r border-bc-border"
                  style={{ width: gutterWidth, fontSize: fontSize * 0.8, lineHeight: `${lineHeight}px` }}
                >
                  ·
                </div>
                <div
                  className="flex-1 px-2 text-bc-text-muted/20 select-none"
                  style={{ fontSize, lineHeight: `${lineHeight}px` }}
                >
                  ·
                </div>
              </div>
            );
          }

          const lineNo = side === "left" ? line.line_number_left : line.line_number_right;
          const content = side === "left" ? line.left_content : line.right_content;
          const inCurrent = currentGroup?.includes(i) ?? false;

          let bgClass = "";
          if (line.change_type === "modified")
            bgClass = side === "left" ? "diff-modified-left" : "diff-modified-right";
          else if (line.change_type === "inserted") bgClass = "diff-added-right";
          else if (line.change_type === "deleted") bgClass = "diff-deleted-left";

          return (
            <div
              key={i}
              ref={(el) => registerRef(i, el)}
              className={clsx(
                "flex items-start",
                bgClass,
                inCurrent && "ring-1 ring-inset ring-bc-blue/50"
              )}
              style={{ minHeight: lineHeight }}
            >
              <div
                className="shrink-0 text-right pr-2 text-bc-text-muted select-none border-r border-bc-border sticky left-0"
                style={{
                  width: gutterWidth,
                  fontSize: fontSize * 0.8,
                  lineHeight: `${lineHeight}px`,
                  backgroundColor: "inherit",
                }}
              >
                {lineNo ?? ""}
              </div>
              <div
                className={clsx("flex-1 px-2 whitespace-pre", wordWrap && "whitespace-pre-wrap break-all")}
                style={{ fontSize, lineHeight: `${lineHeight}px` }}
              >
                {content === null
                  ? "\u00a0"
                  : line.inline_diffs.length > 0 && line.change_type === "modified"
                    ? renderInline(content, line.inline_diffs, side)
                    : content}
              </div>
            </div>
          );
        })}
        {lines.length === 0 && <div className="p-4 text-bc-text-muted text-sm">Empty file</div>}
      </div>
    </div>
  );
}

interface DiffGutterProps {
  lines: DiffLine[];
  lineHeight: number;
  currentGroup: number[] | null;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  onCopyRow: (dir: CopyDirection, rowIndex: number) => void;
}

/**
 * Center gutter between the panes, Beyond Compare style: every changed row
 * gets small arrow(s) pointing the direction(s) the line can be copied.
 * Rows are exactly lineHeight tall so they stay aligned with both panes;
 * the column itself never scrolls by hand — it follows the panes.
 */
function DiffGutter({ lines, lineHeight, currentGroup, scrollRef, onCopyRow }: DiffGutterProps) {
  return (
    <div
      ref={scrollRef}
      className="w-11 shrink-0 overflow-hidden border-l border-bc-border/40 bg-bc-panel/40"
    >
      {lines.map((line, i) => {
        const changed = line.change_type !== "equal";
        const canL2R = changed && line.left_content !== null;
        const canR2L = changed && line.right_content !== null;
        const inCurrent = currentGroup?.includes(i) ?? false;
        return (
          <div
            key={i}
            className={clsx("flex items-center justify-center gap-0.5", inCurrent && "bg-bc-blue/10")}
            style={{ height: lineHeight }}
          >
            {canL2R && (
              <button
                title="Copy this line left to right"
                onClick={() => onCopyRow("left-to-right", i)}
                className="toolbar-btn rounded p-0.5 text-bc-text-muted hover:text-bc-right"
              >
                <ArrowRight size={12} />
              </button>
            )}
            {canR2L && (
              <button
                title="Copy this line right to left"
                onClick={() => onCopyRow("right-to-left", i)}
                className="toolbar-btn rounded p-0.5 text-bc-text-muted hover:text-bc-left"
              >
                <ArrowLeft size={12} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

function renderInline(
  content: string,
  diffs: InlineDiff[],
  side: "left" | "right"
): React.ReactNode {
  const startKey = side === "left" ? "left_start" : "right_start";
  const endKey = side === "left" ? "left_end" : "right_end";
  const pieces: React.ReactNode[] = [];
  let pos = 0;
  diffs.forEach((d, di) => {
    const s = d[startKey] as number;
    const e = d[endKey] as number;
    if (s > pos) pieces.push(<span key={`t${di}`}>{content.slice(pos, s)}</span>);
    if (e > s) {
      pieces.push(
        <mark key={`d${di}`} className="diff-inline-highlight">
          {content.slice(s, e)}
        </mark>
      );
    }
    pos = Math.max(pos, e);
  });
  if (pos < content.length) pieces.push(<span key="tail">{content.slice(pos)}</span>);
  return <>{pieces}</>;
}
