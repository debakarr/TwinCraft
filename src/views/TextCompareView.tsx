import { useState, useEffect, useRef, useMemo, useCallback, useId } from "react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { RestoreBanner } from "@/components/RestoreBanner";
import { saveTextToFile, reloadFromDisk } from "@/lib/api";
import { isWorkerCrashedError, startTextCompareJob, useJobRunner } from "@/lib/jobs";
import { useUnsavedGuard } from "@/lib/useUnsavedGuard";
import { copyBlock, copyAll, type CopyDirection } from "@/lib/textOps";
import { aliveOrEmpty, deadDisplayNames, displayName, getStoredFile } from "@/lib/fileStore";
import {
  DEFAULT_RULES,
  fromTextOptions,
  mergeRules,
  toTextOptions,
} from "@/lib/compare";
import { getFormat, isBinarySample, resolveFormat, rulesFor } from "@/lib/formats";
import { createSession, makeSessionInput, type ViewProps } from "@/lib/views";
import { assertSessionUnlocked, registerTabSaveHandler } from "@/lib/sessions";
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
  Binary,
} from "lucide-react";
import { clsx } from "clsx";

async function fileIsBinary(key: string): Promise<boolean> {
  const file = getStoredFile(key);
  if (!file) return false;
  const buf = await file.slice(0, 8192).arrayBuffer();
  return isBinarySample(new Uint8Array(buf));
}

export function TextCompareView({ session, onUpdateSession, onOpen }: ViewProps) {
  const fontSize = useAppStore((s) => s.fontSize);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const setTabDirty = useAppStore((s) => s.setTabDirty);
  const initialLeft = session.inputs.left?.path;
  const initialRight = session.inputs.right?.path;
  // Keys from a previous session that didn't survive a reload are reset to
  // "" so the pickers show a placeholder (instead of a stale filename) and
  // the banner below tells the user to just Browse again.
  const [leftPath, setLeftPath] = useState(() => aliveOrEmpty(initialLeft));
  const [rightPath, setRightPath] = useState(() => aliveOrEmpty(initialRight));
  const [unrestorable] = useState(() => deadDisplayNames([initialLeft, initialRight]));
  const sessionKey = useId();
  const job = useJobRunner();
  const [result, setResult] = useState<CompareResult | null>(null);
  const resultRef = useRef<CompareResult | null>(null);
  resultRef.current = result;
  const [error, setError] = useState<string | null>(null);
  const [binaryBlocked, setBinaryBlocked] = useState(false);
  const [currentDiff, setCurrentDiff] = useState(-1);
  // Tracked per side: saving one side must not hide the other's unsaved edits.
  const [dirty, setDirty] = useState({ left: false, right: false });
  const anyDirty = dirty.left || dirty.right;
  const confirmDiscard = useUnsavedGuard(anyDirty);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [wordWrap, setWordWrap] = useState(() => Boolean(session.options?.wordWrap));
  const activeFormat = useMemo(() => {
    if (session.formatId) {
      const found = getFormat(session.formatId);
      if (found) return found;
    }
    const name = session.inputs.left?.displayName ?? session.inputs.right?.displayName ?? "";
    return name ? resolveFormat({ path: name }) : getFormat("text.plain");
  }, [session.formatId, session.inputs.left?.displayName, session.inputs.right?.displayName]);

  const [options, setOptions] = useState<TextCompareOptions>(() => {
    const base = activeFormat
      ? rulesFor(activeFormat, session.rules ? { rules: session.rules } : undefined)
      : mergeRules(DEFAULT_RULES, session.rules);
    return toTextOptions(base);
  });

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
  const restoredScrollRef = useRef(false);

  const runCompare = useCallback(
    async (force = false) => {
      if (!leftPath || !rightPath) return;
      setError(null);
      setBinaryBlocked(false);
      setStatusMsg(null);
      try {
        const [leftBin, rightBin] = await Promise.all([
          fileIsBinary(leftPath),
          fileIsBinary(rightPath),
        ]);
        if (leftBin || rightBin) {
          setBinaryBlocked(true);
          setError("Binary file detected. Text Compare will not display binary bytes as text.");
          setResult(null);
          return;
        }
        const resolvedRules = activeFormat
          ? mergeRules(
              rulesFor(activeFormat, session.rules ? { rules: session.rules } : undefined),
              fromTextOptions(options)
            )
          : mergeRules(DEFAULT_RULES, session.rules, fromTextOptions(options));
        const handle = startTextCompareJob({
          leftKey: leftPath,
          rightKey: rightPath,
          rules: resolvedRules,
          options: activeFormat
            ? { formatId: activeFormat.id, grammarId: activeFormat.grammarId }
            : undefined,
          sessionKey: `text:${sessionKey}`,
          bypassCache: force,
        });
        const out = await job.track(handle, resultRef.current !== null);
        if (!out) return; // Cancelled or superseded; preserve existing pane.
        trailingRef.current = out.trailing;
        setResult(out.result);
        setDirty({ left: false, right: false });
        const first = out.result.lines.findIndex((l) => l.change_type !== "equal");
        setCurrentDiff(first);
        if (out.memoryWarning) setStatusMsg(out.memoryWarning);
      } catch (e) {
        if (isWorkerCrashedError(e)) {
          setError("Comparison worker stopped unexpectedly. Click Refresh to retry.");
        } else {
          setError(e instanceof Error ? e.message : String(e));
          setResult(null);
        }
      }
    },
    [leftPath, rightPath, options, activeFormat, session.rules, sessionKey, job.track]
  );

  useEffect(() => {
    if (leftPath && rightPath) void runCompare(false);
  }, [runCompare]);

  // Restore scroll position saved in `session.options.scrollTop` (e.g. after Back/Forward).
  useEffect(() => {
    if (!result || restoredScrollRef.current) return;
    restoredScrollRef.current = true;
    const saved = session.options?.scrollTop;
    if (typeof saved === "number" && saved > 0) {
      requestAnimationFrame(() => {
        if (leftScrollRef.current) leftScrollRef.current.scrollTop = saved;
        if (rightScrollRef.current) rightScrollRef.current.scrollTop = saved;
        if (gutterScrollRef.current) gutterScrollRef.current.scrollTop = saved;
      });
    }
  }, [result, session.options?.scrollTop]);

  const updateLeftPath = useCallback(
    (p: string) => {
      setLeftPath(p);
      onUpdateSession({
        inputs: {
          ...session.inputs,
          ...(p ? { left: makeSessionInput("left", p, undefined, "file") } : { left: undefined }),
        },
      });
    },
    [onUpdateSession, session.inputs]
  );

  const updateRightPath = useCallback(
    (p: string) => {
      setRightPath(p);
      onUpdateSession({
        inputs: {
          ...session.inputs,
          ...(p ? { right: makeSessionInput("right", p, undefined, "file") } : { right: undefined }),
        },
      });
    },
    [onUpdateSession, session.inputs]
  );

  const updateTextOptions = useCallback(
    (updater: (prev: TextCompareOptions) => TextCompareOptions) => {
      setOptions((prev) => {
        const next = updater(prev);
        onUpdateSession({ rules: { ...(session.rules ?? {}), ...fromTextOptions(next) } });
        return next;
      });
    },
    [onUpdateSession, session.rules]
  );

  const toggleWordWrap = useCallback(() => {
    setWordWrap((prev) => {
      const next = !prev;
      onUpdateSession({ options: { wordWrap: next } });
      return next;
    });
  }, [onUpdateSession]);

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
    await runCompare(true);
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
    if (src && restoredScrollRef.current) {
      onUpdateSession({ options: { scrollTop: src.scrollTop } });
    }
    requestAnimationFrame(() => {
      syncing.current = false;
    });
  }, [onUpdateSession]);

  const handleCopyRows = useCallback(
    (dir: CopyDirection, rowIndexes: number[], msg: string) => {
      if (!result) return;
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      setResult((prev) => {
        if (!prev) return prev;
        return copyBlock(prev.lines, rowIndexes, prev.stats, dir);
      });
      setDirty((d) => (dir === "left-to-right" ? { ...d, right: true } : { ...d, left: true }));
      setStatusMsg(msg);
    },
    [result, session.readOnly]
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
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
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
    [result, session.readOnly]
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
    async (side: "left" | "right"): Promise<boolean> => {
      const pathKey = saveTargetRef.current[side] ?? (side === "left" ? leftPath : rightPath);
      const content = reconstruct(side);
      if (!pathKey || content === null) return false;
      try {
        const name = displayName(pathKey);
        const res = await saveTextToFile(pathKey, name, content, {
          locked: Boolean(session.readOnly),
        });
        if (res.mode === "cancelled") return false;
        setStatusMsg(res.mode === "download" ? `Downloaded ${name}` : `Saved ${name}`);
        if (res.key) {
          setDirty((d) => ({ ...d, [side]: false }));
          if (res.key !== pathKey) saveTargetRef.current[side] = res.key;
        }
        return true;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return false;
      }
    },
    [leftPath, rightPath, reconstruct, session.readOnly]
  );

  // Sync runtime dirty state and save handler with the active tab.
  useEffect(() => {
    if (!activeTabId) return;
    setTabDirty(activeTabId, anyDirty);
  }, [activeTabId, anyDirty, setTabDirty]);

  useEffect(() => {
    if (!activeTabId) return;
    return registerTabSaveHandler(activeTabId, async () => {
      if (dirty.left && !(await handleSave("left"))) return false;
      if (dirty.right && !(await handleSave("right"))) return false;
      return true;
    });
  }, [activeTabId, dirty.left, dirty.right, handleSave]);

  const stats = result?.stats;

  return (
    <ComparisonShell
      type="text"
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={guarded(updateLeftPath)}
      onRightPathChange={guarded(updateRightPath)}
      onRefresh={handleRefresh}
      loading={job.running}
      readOnly={session.readOnly}
      progress={job.visibleProgress}
      onCancel={job.cancel}
      stale={job.stale}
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
          <ToolButton title="Toggle word wrap" active={wordWrap} onClick={toggleWordWrap}>
            <WrapText size={16} />
          </ToolButton>
          <ToolButton
            title="Ignore whitespace"
            active={options.ignore_whitespace}
            onClick={guarded(() => updateTextOptions((o) => ({ ...o, ignore_whitespace: !o.ignore_whitespace })))}
          >
            <Space size={16} />
          </ToolButton>
          <ToolButton
            title="Ignore case"
            active={options.ignore_case}
            onClick={guarded(() => updateTextOptions((o) => ({ ...o, ignore_case: !o.ignore_case })))}
          >
            <CaseSensitive size={16} />
          </ToolButton>
          <ToolButton
            title="Ignore blank lines"
            active={options.ignore_blank_lines}
            onClick={guarded(() => updateTextOptions((o) => ({ ...o, ignore_blank_lines: !o.ignore_blank_lines })))}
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
              {result?.degraded && (
                <span className="text-amber-600 dark:text-amber-400">Approximate diff</span>
              )}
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
        <div className="flex flex-col items-center justify-center gap-3 h-full text-bc-diff p-4 text-center">
          <div>{error}</div>
          {binaryBlocked && (
            <button
              onClick={() =>
                onOpen(createSession(session.inputs, { view: "hex", formatId: "hex.binary" }))
              }
              className="btn-primary inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium text-white"
            >
              <Binary size={14} /> Open in Hex Compare
            </button>
          )}
        </div>
      ) : !result ? (
        <div className="flex items-center justify-center h-full text-bc-text-muted">
          {job.running ? "Comparing..." : "Select files to compare"}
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

export default TextCompareView;
