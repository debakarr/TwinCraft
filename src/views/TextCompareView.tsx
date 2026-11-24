import { useState, useEffect, useRef, useMemo, useCallback, useId } from "react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import {
  DiffStrategyControls,
  readPersistedDiffOptions,
  type LineRangeSelection,
} from "@/components/DiffStrategyControls";
import { RestoreBanner } from "@/components/RestoreBanner";
import {
  buildDiffGroups,
  buildRowsWithMetrics,
  DiffRow,
  findDiffGroupIndex,
  VirtualRows,
  type TextRow,
  type VirtualRowsHandle,
} from "@/components/virtual";
import { saveTextToFile, reloadFromDisk } from "@/lib/api";
import type { DiffOptions } from "@/lib/diff";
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
import type { CompareResult, TextCompareOptions } from "@/types";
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
  Link2,
} from "lucide-react";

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
  const [activeRow, setActiveRow] = useState(-1);
  // Tracked per side: saving one side must not hide the other's unsaved edits.
  const [dirty, setDirty] = useState({ left: false, right: false });
  const anyDirty = dirty.left || dirty.right;
  const confirmDiscard = useUnsavedGuard(anyDirty);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [wordWrap, setWordWrap] = useState(() => Boolean(session.options?.wordWrap));
  const [linkHScroll, setLinkHScroll] = useState(false);
  const [layoutApproximate, setLayoutApproximate] = useState(false);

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
  const [diffOptions, setDiffOptions] = useState<DiffOptions>(() =>
    readPersistedDiffOptions(session.options)
  );
  const [leftSelection, setLeftSelection] = useState<LineRangeSelection | null>(null);
  const [rightSelection, setRightSelection] = useState<LineRangeSelection | null>(null);

  const trailingRef = useRef({ left: false, right: false });
  // Where each side saves to after a "Save As" created a new file. Kept out
  // of leftPath/rightPath so saving doesn't trigger a pointless recompare.
  const saveTargetRef = useRef<{ left?: string; right?: string }>({});
  useEffect(() => {
    saveTargetRef.current = {};
  }, [leftPath, rightPath]);

  const virtualRef = useRef<VirtualRowsHandle>(null);
  const gridWrapRef = useRef<HTMLDivElement>(null);
  const leftHScrollRef = useRef<HTMLDivElement>(null);
  const rightHScrollRef = useRef<HTMLDivElement>(null);
  const syncingHScroll = useRef(false);
  const restoredScrollRef = useRef(false);
  const scrollSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingScrollTopRef = useRef<number | null>(null);
  const lastScrollSaveAtRef = useRef(0);
  const onUpdateSessionRef = useRef(onUpdateSession);
  onUpdateSessionRef.current = onUpdateSession;

  useEffect(() => {
    return () => {
      if (scrollSaveTimerRef.current !== null) {
        clearTimeout(scrollSaveTimerRef.current);
        scrollSaveTimerRef.current = null;
      }
      if (pendingScrollTopRef.current !== null) {
        onUpdateSessionRef.current({ options: { scrollTop: pendingScrollTopRef.current } });
        pendingScrollTopRef.current = null;
      }
    };
  }, []);

  const lineHeight = fontSize * 1.5;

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
          options: {
            ...(activeFormat
              ? { formatId: activeFormat.id, grammarId: activeFormat.grammarId }
              : {}),
            diffOptions,
          },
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
        setActiveRow(first >= 0 ? first : out.result.lines.length > 0 ? 0 : -1);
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
    [leftPath, rightPath, options, diffOptions, activeFormat, session.rules, sessionKey, job.track]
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
        virtualRef.current?.scrollToOffset(saved);
      });
    }
  }, [result, session.options?.scrollTop]);

  const handleScrollTopChange = useCallback(
    (scrollTop: number) => {
      if (!restoredScrollRef.current) return;
      const now = performance.now();
      if (now - lastScrollSaveAtRef.current >= 120) {
        lastScrollSaveAtRef.current = now;
        pendingScrollTopRef.current = null;
        onUpdateSession({ options: { scrollTop } });
        return;
      }
      pendingScrollTopRef.current = scrollTop;
      if (scrollSaveTimerRef.current === null) {
        scrollSaveTimerRef.current = setTimeout(() => {
          scrollSaveTimerRef.current = null;
          if (pendingScrollTopRef.current !== null) {
            const val = pendingScrollTopRef.current;
            pendingScrollTopRef.current = null;
            lastScrollSaveAtRef.current = performance.now();
            onUpdateSessionRef.current({ options: { scrollTop: val } });
          }
        }, 120);
      }
    },
    [onUpdateSession]
  );

  // Horizontal scroll via CSS custom properties (zero React re-renders).
  const applyHorizontalScroll = useCallback(
    (side: "left" | "right", scrollLeft: number) => {
      const wrap = gridWrapRef.current;
      if (wrap) {
        wrap.style.setProperty(side === "left" ? "--left-scroll-x" : "--right-scroll-x", `${-scrollLeft}px`);
        if (linkHScroll) {
          wrap.style.setProperty(
            side === "left" ? "--right-scroll-x" : "--left-scroll-x",
            `${-scrollLeft}px`
          );
        }
      }
      if (linkHScroll && !syncingHScroll.current) {
        syncingHScroll.current = true;
        const other = side === "left" ? rightHScrollRef.current : leftHScrollRef.current;
        if (other && Math.abs(other.scrollLeft - scrollLeft) >= 1) {
          other.scrollLeft = scrollLeft;
        }
        requestAnimationFrame(() => {
          syncingHScroll.current = false;
        });
      }
    },
    [linkHScroll]
  );

  const handleHorizontalBarScroll = useCallback(
    (side: "left" | "right", e: React.UIEvent<HTMLDivElement>) => {
      applyHorizontalScroll(side, e.currentTarget.scrollLeft);
    },
    [applyHorizontalScroll]
  );

  const handleGridWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      if (wordWrap) return;
      const dx = e.deltaX !== 0 ? e.deltaX : e.shiftKey ? e.deltaY : 0;
      if (dx === 0) return;
      const paneEl = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-pane]");
      const side: "left" | "right" = paneEl?.dataset.pane === "right" ? "right" : "left";
      const bar = side === "left" ? leftHScrollRef.current : rightHScrollRef.current;
      if (!bar) return;
      const next = Math.max(0, Math.min(bar.scrollWidth - bar.clientWidth, bar.scrollLeft + dx));
      if (next !== bar.scrollLeft) {
        bar.scrollLeft = next;
        applyHorizontalScroll(side, next);
      }
    },
    [wordWrap, applyHorizontalScroll]
  );

  // Reset horizontal scroll offsets when word wrap turns on.
  useEffect(() => {
    if (wordWrap && gridWrapRef.current) {
      gridWrapRef.current.style.setProperty("--left-scroll-x", "0px");
      gridWrapRef.current.style.setProperty("--right-scroll-x", "0px");
    }
  }, [wordWrap]);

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

  const updateDiffOptions = useCallback(
    (next: DiffOptions) => {
      setDiffOptions(next);
      onUpdateSession({
        options: {
          diffOptions: next,
          alignments: next.alignments,
        },
      });
    },
    [onUpdateSession]
  );

  const handleSelectLine = useCallback(
    (side: "left" | "right", lineNo: number, extend: boolean) => {
      const setter = side === "left" ? setLeftSelection : setRightSelection;
      setter((prev) => {
        if (extend && prev) {
          return { start: Math.min(prev.start, lineNo), end: Math.max(prev.end, lineNo) };
        }
        return { start: lineNo, end: lineNo };
      });
    },
    []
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

  const rowsBundle = useMemo(
    () => (result ? buildRowsWithMetrics(result.lines, lineHeight) : null),
    [result, lineHeight]
  );
  const rows = rowsBundle?.rows ?? [];

  const diffGroups = useMemo(() => (result ? buildDiffGroups(result.lines) : []), [result]);
  const currentGroupIdx = useMemo(
    () => findDiffGroupIndex(diffGroups, currentDiff),
    [diffGroups, currentDiff]
  );
  const currentGroup = currentGroupIdx >= 0 ? diffGroups[currentGroupIdx] : null;

  const goToDiff = useCallback(
    (dir: "next" | "prev") => {
      if (diffGroups.length === 0) return;
      let targetIdx: number;
      if (dir === "next") {
        const next = diffGroups.find((g) => g.start > currentDiff);
        targetIdx = next ? next.start : diffGroups[0].start;
      } else {
        let prevIdx = diffGroups[diffGroups.length - 1].start;
        for (let i = diffGroups.length - 1; i >= 0; i--) {
          if (diffGroups[i].start < currentDiff) {
            prevIdx = diffGroups[i].start;
            break;
          }
        }
        targetIdx = prevIdx;
      }
      setCurrentDiff(targetIdx);
      setActiveRow(targetIdx);
      virtualRef.current?.scrollToIndex(targetIdx, "center");
    },
    [diffGroups, currentDiff]
  );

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
  }, [goToDiff]);

  const handleCopyRows = useCallback(
    (dir: CopyDirection, rowIndexes: number[], msg: string) => {
      if (!resultRef.current) return;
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
    [session.readOnly]
  );

  const handleCopyRow = useCallback(
    (dir: CopyDirection, rowIndex: number) => {
      handleCopyRows(dir, [rowIndex], "Line copied. Save the modified side to persist.");
    },
    [handleCopyRows]
  );

  const handleActivateRow = useCallback(
    (index: number, row: TextRow) => {
      if (row.kind === "equal" || row.kind === "spacer") return;
      if (row.left !== null) {
        handleCopyRow("left-to-right", index);
      } else if (row.right !== null) {
        handleCopyRow("right-to-left", index);
      }
    },
    [handleCopyRow]
  );

  const handleCopyBlock = useCallback(
    (dir: CopyDirection) => {
      if (!currentGroup || !result) return;
      const indexes: number[] = [];
      for (let i = currentGroup.start; i <= currentGroup.end; i++) indexes.push(i);
      handleCopyRows(dir, indexes, "Block copied. Save the modified side to persist.");
    },
    [currentGroup, result, handleCopyRows]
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

  const handleSelectRow = useCallback((rowIndex: number) => {
    setActiveRow(rowIndex);
  }, []);

  const renderDiffRow = useCallback(
    (row: TextRow, index: number, meta: { isActive: boolean }) => (
      <DiffRow
        row={row}
        index={index}
        fontSize={fontSize}
        lineHeight={lineHeight}
        wordWrap={wordWrap}
        inCurrentGroup={
          currentGroup !== null && index >= currentGroup.start && index <= currentGroup.end
        }
        isActive={meta.isActive}
        leftSelection={leftSelection}
        rightSelection={rightSelection}
        onSelectLine={handleSelectLine}
        onCopyRow={handleCopyRow}
        onSelectRow={handleSelectRow}
      />
    ),
    [
      fontSize,
      lineHeight,
      wordWrap,
      currentGroup,
      leftSelection,
      rightSelection,
      handleSelectLine,
      handleCopyRow,
      handleSelectRow,
    ]
  );

  const stats = result?.stats;
  const charWidth = fontSize * 0.62;
  const leftContentWidth = Math.ceil((rowsBundle?.maxLeftChars ?? 0) * charWidth + 80);
  const rightContentWidth = Math.ceil((rowsBundle?.maxRightChars ?? 0) * charWidth + 80);

  const liveAnnouncement =
    diffGroups.length === 0
      ? result
        ? "No differences"
        : ""
      : currentGroupIdx >= 0
        ? `Difference ${currentGroupIdx + 1} of ${diffGroups.length}, row ${currentDiff + 1}`
        : `${diffGroups.length} differences`;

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
              ? `${currentGroupIdx >= 0 ? currentGroupIdx + 1 : "–"}/${diffGroups.length} differences`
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
          {!wordWrap && (
            <ToolButton
              title="Link horizontal scroll"
              active={linkHScroll}
              onClick={() => setLinkHScroll((v) => !v)}
            >
              <Link2 size={16} />
            </ToolButton>
          )}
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
          <DiffStrategyControls
            diffOptions={diffOptions}
            onChangeDiffOptions={guarded(updateDiffOptions)}
            leftSelection={leftSelection}
            rightSelection={rightSelection}
            onChangeLeftSelection={setLeftSelection}
            onChangeRightSelection={setRightSelection}
            totalLeftLines={stats?.total_left ?? 0}
            totalRightLines={stats?.total_right ?? 0}
            disabled={!leftPath || !rightPath}
          />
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
              {result?.meta && (
                <span data-testid="diff-algorithm-used" className="text-bc-text-muted">
                  Strategy: {result.meta.algorithmUsed}
                </span>
              )}
              {result?.degraded && (
                <span className="text-amber-600 dark:text-amber-400">Approximate diff</span>
              )}
              {layoutApproximate && (
                <span
                  data-testid="layout-approximate-hint"
                  className="text-amber-600 dark:text-amber-400"
                >
                  Layout approximate while scrolling
                </span>
              )}
            </>
          )}
          {statusMsg && <span className="text-bc-equal">{statusMsg}</span>}
          {error && <span className="text-bc-diff">Error: {error}</span>}
        </div>
      }
    >
      <div className="flex h-full flex-col">
        <span className="sr-only" aria-live="polite" data-testid="diff-live-region">
          {liveAnnouncement}
        </span>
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
            <div
              ref={gridWrapRef}
              onWheel={handleGridWheel}
              className="flex h-full flex-col overflow-hidden bg-bc-bg"
              style={{ fontFamily: "var(--font-mono)" }}
            >
              <div className="flex flex-1 min-h-0 overflow-hidden">
                <VirtualRows
                  ref={virtualRef}
                  rows={rows}
                  rowHeight={lineHeight}
                  overscan={8}
                  variableHeight={wordWrap}
                  measureResetKey={fontSize}
                  renderRow={renderDiffRow}
                  onScrollTopChange={handleScrollTopChange}
                  onApproximateChange={setLayoutApproximate}
                  colCount={2}
                  ariaLabel="Text comparison"
                  activeIndex={activeRow}
                  onActiveIndexChange={setActiveRow}
                  onActivateRow={handleActivateRow}
                  className="flex-1 overflow-auto bg-bc-bg"
                  testId="text-compare-grid"
                />
              </div>
              {!wordWrap && rows.length > 0 && (
                <div className="flex shrink-0 border-t border-bc-border/40 bg-bc-panel/30">
                  <div
                    ref={leftHScrollRef}
                    data-testid="left-hscroll"
                    onScroll={(e) => handleHorizontalBarScroll("left", e)}
                    className="flex-1 min-w-0 overflow-x-auto overflow-y-hidden h-3"
                  >
                    <div style={{ width: leftContentWidth, height: 1 }} />
                  </div>
                  <div className="w-12 shrink-0 border-x border-bc-border/40" />
                  <div
                    ref={rightHScrollRef}
                    data-testid="right-hscroll"
                    onScroll={(e) => handleHorizontalBarScroll("right", e)}
                    className="flex-1 min-w-0 overflow-x-auto overflow-y-hidden h-3"
                  >
                    <div style={{ width: rightContentWidth, height: 1 }} />
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </ComparisonShell>
  );
}

export default TextCompareView;
