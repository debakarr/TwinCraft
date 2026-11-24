import { useState, useEffect, useRef, useCallback, useMemo, useId } from "react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { RestoreBanner } from "@/components/RestoreBanner";
import {
  buildMergeRows,
  MergeRowView,
  VirtualRows,
  type MergeResolveChoice,
  type MergeRow,
  type VirtualRowsHandle,
} from "@/components/virtual";
import { reloadFromDisk, resolveSegment, saveTextToFile } from "@/lib/api";
import { mergedText } from "@/lib/merge3";
import { isWorkerCrashedError, startMerge3Job, useJobRunner } from "@/lib/jobs";
import { useUnsavedGuard } from "@/lib/useUnsavedGuard";
import { aliveOrEmpty, deadDisplayNames, displayName } from "@/lib/fileStore";
import { makeSessionInput, type ViewProps } from "@/lib/views";
import { assertSessionUnlocked, registerTabSaveHandler } from "@/lib/sessions";
import { useAppStore } from "@/stores/appStore";
import type { MergeResult, MergeSegment } from "@/types";
import { ChevronUp, ChevronDown, Save, WrapText } from "lucide-react";
import { clsx } from "clsx";

export function TextMergeView({ session, onUpdateSession }: ViewProps) {
  const fontSize = useAppStore((s) => s.fontSize);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const setTabDirty = useAppStore((s) => s.setTabDirty);
  const initialLeft = session.inputs.left?.path;
  const initialRight = session.inputs.right?.path;
  const initialBase = session.inputs.base?.path;
  // See TextCompareView: dead keys from a previous session reset to "" with
  // a recovery banner instead of a dead error.
  const [leftPath, setLeftPath] = useState(() => aliveOrEmpty(initialLeft));
  const [rightPath, setRightPath] = useState(() => aliveOrEmpty(initialRight));
  const [basePath, setBasePath] = useState(() => aliveOrEmpty(initialBase));
  const [unrestorable] = useState(() =>
    deadDisplayNames([initialLeft, initialBase, initialRight])
  );
  const sessionKey = useId();
  const job = useJobRunner();
  const [result, setResult] = useState<MergeResult | null>(null);
  const resultRef = useRef<MergeResult | null>(null);
  resultRef.current = result;
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [currentConflict, setCurrentConflict] = useState(-1);
  const [activeRow, setActiveRow] = useState(-1);
  const [wordWrap, setWordWrap] = useState(() => Boolean(session.options?.wordWrap));
  const [layoutApproximate, setLayoutApproximate] = useState(false);
  // Manual resolutions live only in memory until saved.
  const [dirty, setDirty] = useState(false);
  const confirmDiscard = useUnsavedGuard(dirty);
  const virtualRef = useRef<VirtualRowsHandle>(null);

  const lineHeight = fontSize * 1.5;

  const mergeBundle = useMemo(
    () => (result ? buildMergeRows(result.segments, lineHeight) : null),
    [result, lineHeight]
  );
  const rows = mergeBundle?.rows ?? [];

  const runMerge = useCallback(
    async (force = false) => {
      if (!leftPath || !rightPath || !basePath) return;
      setError(null);
      setStatusMsg(null);
      const handle = startMerge3Job({
        baseKey: basePath,
        leftKey: leftPath,
        rightKey: rightPath,
        sessionKey: `merge:${sessionKey}`,
        bypassCache: force,
      });
      try {
        const r = await job.track(handle, resultRef.current !== null);
        if (!r) return; // Cancelled or superseded; keep previous merge result visible.
        setResult(r);
        setDirty(false);
        const firstConflict = r.segments.findIndex((s) => !s.resolved);
        setCurrentConflict(firstConflict);
        setActiveRow(r.segments.length > 0 ? 0 : -1);
      } catch (e) {
        if (isWorkerCrashedError(e)) {
          setError("Comparison worker stopped unexpectedly. Click Refresh to retry.");
        } else {
          setError(e instanceof Error ? e.message : String(e));
          setResult(null);
        }
      }
    },
    [basePath, leftPath, rightPath, sessionKey, job.track]
  );

  useEffect(() => {
    if (leftPath && rightPath && basePath) void runMerge(false);
  }, [runMerge]);

  const handleRefresh = useCallback(async () => {
    if (!confirmDiscard()) return;
    await Promise.all([basePath, leftPath, rightPath].map((k) => reloadFromDisk(k)));
    await runMerge(true);
  }, [confirmDiscard, basePath, leftPath, rightPath, runMerge]);

  const guardedPath =
    (slot: "left" | "right" | "base", set: (v: string) => void) => (v: string) => {
      if (confirmDiscard()) {
        set(v);
        onUpdateSession({
          inputs: {
            ...session.inputs,
            ...(v ? { [slot]: makeSessionInput(slot, v, undefined, "file") } : { [slot]: undefined }),
          },
        });
      }
    };

  const toggleWordWrap = useCallback(() => {
    setWordWrap((prev) => {
      const next = !prev;
      onUpdateSession({ options: { wordWrap: next } });
      return next;
    });
  }, [onUpdateSession]);

  const conflictSegIdxs = useMemo(() => {
    if (!result) return [];
    return result.segments.map((s, i) => (!s.resolved ? i : -1)).filter((i) => i >= 0);
  }, [result]);

  const goToConflict = useCallback(
    (dir: "next" | "prev") => {
      if (conflictSegIdxs.length === 0) return;
      let idx: number;
      if (dir === "next") {
        idx = conflictSegIdxs.find((i) => i > currentConflict) ?? conflictSegIdxs[0];
      } else {
        idx =
          [...conflictSegIdxs].reverse().find((i) => i < currentConflict) ??
          conflictSegIdxs[conflictSegIdxs.length - 1];
      }
      setCurrentConflict(idx);
      const rowIdx = mergeBundle?.segmentFirstRow[idx];
      if (rowIdx !== undefined) {
        setActiveRow(rowIdx);
        virtualRef.current?.scrollToIndex(rowIdx, "center");
      }
    },
    [conflictSegIdxs, currentConflict, mergeBundle]
  );

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.altKey && e.key === "ArrowDown") {
        e.preventDefault();
        goToConflict("next");
      } else if (e.altKey && e.key === "ArrowUp") {
        e.preventDefault();
        goToConflict("prev");
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [goToConflict]);

  const applyResolution = useCallback(
    (resolve: (seg: MergeSegment, i: number) => MergeSegment) => {
      const current = resultRef.current;
      if (!current) return;
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      const segments = current.segments.map(resolve);
      const unresolved = segments.map((s, i) => (!s.resolved ? i : -1)).filter((i) => i >= 0);
      setResult({
        ...current,
        segments,
        conflict_count: unresolved.length,
        total_output_lines: segments.reduce((n, s) => n + s.output.length, 0),
      });
      if (unresolved.length > 0 && !unresolved.includes(currentConflict)) {
        setCurrentConflict(unresolved[0]);
      } else if (unresolved.length === 0) {
        setCurrentConflict(-1);
      }
      setDirty(true);
    },
    [currentConflict, session.readOnly]
  );

  const handleResolve = useCallback(
    (segIdx: number, choice: MergeResolveChoice) => {
      applyResolution((seg, i) =>
        i === segIdx ? { ...seg, resolved: true, output: resolveSegment(seg, choice) } : seg
      );
    },
    [applyResolution]
  );

  const handleResolveAll = useCallback(
    (choice: Extract<MergeResolveChoice, "left" | "right">) => {
      applyResolution((seg) =>
        seg.resolved ? seg : { ...seg, resolved: true, output: resolveSegment(seg, choice) }
      );
      setStatusMsg(`All conflicts resolved with ${choice}`);
    },
    [applyResolution]
  );

  const handleSave = useCallback(async (): Promise<boolean> => {
    if (!result) return false;
    // Unresolved conflicts have no output lines — saving now would silently
    // delete those regions from the file.
    if (result.conflict_count > 0) {
      setError(`Resolve ${result.conflict_count} remaining conflict(s) before saving.`);
      return false;
    }
    const content = mergedText(result);
    const name = rightPath ? displayName(rightPath) : "merged.txt";
    try {
      const res = await saveTextToFile(rightPath || null, name, content, {
        locked: Boolean(session.readOnly),
      });
      if (res.mode === "cancelled") return false;
      setError(null);
      setDirty(false);
      setStatusMsg(
        res.mode === "download"
          ? `Downloaded ${name}`
          : res.mode === "picker"
            ? `Saved to ${res.key ? displayName(res.key) : name}`
            : `Saved ${name}`
      );
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    }
  }, [result, rightPath, session.readOnly]);

  useEffect(() => {
    if (!activeTabId) return;
    setTabDirty(activeTabId, dirty);
  }, [activeTabId, dirty, setTabDirty]);

  useEffect(() => {
    if (!activeTabId) return;
    return registerTabSaveHandler(activeTabId, handleSave);
  }, [activeTabId, handleSave]);

  const handleSelectRow = useCallback((rowIndex: number) => {
    setActiveRow(rowIndex);
  }, []);

  const renderMergeRow = useCallback(
    (row: MergeRow, index: number, meta: { isActive: boolean }) => (
      <MergeRowView
        row={row}
        index={index}
        fontSize={fontSize}
        lineHeight={lineHeight}
        wordWrap={wordWrap}
        isCurrentConflict={currentConflict === row.segIdx && !row.resolved}
        isActive={meta.isActive}
        onResolve={handleResolve}
        onSelectRow={handleSelectRow}
      />
    ),
    [fontSize, lineHeight, wordWrap, currentConflict, handleResolve, handleSelectRow]
  );

  const activeConflictPosition =
    currentConflict >= 0 ? conflictSegIdxs.indexOf(currentConflict) : -1;

  const liveAnnouncement =
    !result
      ? ""
      : conflictSegIdxs.length === 0
        ? "All conflicts resolved"
        : activeConflictPosition >= 0
          ? `Conflict ${activeConflictPosition + 1} of ${conflictSegIdxs.length}`
          : `${conflictSegIdxs.length} conflicts remaining`;

  return (
    <ComparisonShell
      type="merge"
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={guardedPath("left", setLeftPath)}
      onRightPathChange={guardedPath("right", setRightPath)}
      basePath={basePath}
      onBasePathChange={guardedPath("base", setBasePath)}
      readOnly={session.readOnly}
      onRefresh={handleRefresh}
      loading={job.running}
      progress={job.visibleProgress}
      onCancel={job.cancel}
      stale={job.stale}
      confirmLeave={confirmDiscard}
      toolbar={
        <>
          <ToolButton title="Previous unresolved (Alt+↑)" onClick={() => goToConflict("prev")} disabled={conflictSegIdxs.length === 0}>
            <ChevronUp size={16} />
          </ToolButton>
          <ToolButton title="Next unresolved (Alt+↓)" onClick={() => goToConflict("next")} disabled={conflictSegIdxs.length === 0}>
            <ChevronDown size={16} />
          </ToolButton>
          <span className="text-xs text-bc-text-muted px-1">
            {conflictSegIdxs.length > 0
              ? `${activeConflictPosition >= 0 ? activeConflictPosition + 1 : "–"}/${conflictSegIdxs.length} unresolved`
              : "No unresolved conflicts"}
          </span>
          <ToolSeparator />
          <ToolButton title="Resolve all with left" onClick={() => handleResolveAll("left")} disabled={conflictSegIdxs.length === 0}>
            All → Left
          </ToolButton>
          <ToolButton title="Resolve all with right" onClick={() => handleResolveAll("right")} disabled={conflictSegIdxs.length === 0}>
            All → Right
          </ToolButton>
          <ToolSeparator />
          <ToolButton title="Toggle word wrap" active={wordWrap} onClick={toggleWordWrap}>
            <WrapText size={16} />
          </ToolButton>
          <ToolSeparator />
          <ToolButton
            title={
              result && result.conflict_count > 0
                ? "Resolve all conflicts before saving"
                : "Save merged output over the Right file"
            }
            onClick={handleSave}
            disabled={!result || result.conflict_count > 0}
          >
            <Save size={16} /> Save Output
          </ToolButton>
        </>
      }
      footer={
        <div className="flex items-center gap-4">
          {result && (
            <>
              <span>Segments: {result.segments.length}</span>
              <span className={clsx(result.conflict_count > 0 ? "text-bc-diff" : "text-bc-equal")}>
                Unresolved: {result.conflict_count}
              </span>
              <span>Output lines: {result.total_output_lines}</span>
              {result.degraded && (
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
        <span className="sr-only" aria-live="polite" data-testid="merge-live-region">
          {liveAnnouncement}
        </span>
        <RestoreBanner names={unrestorable} />
        <div className="flex-1 overflow-hidden">
          {error && !result ? (
            <div className="flex items-center justify-center h-full text-bc-diff p-4 text-center">
              {error}
            </div>
          ) : !result ? (
            <div className="flex items-center justify-center h-full text-bc-text-muted">
              {job.running ? "Merging..." : "Select base, left and right files"}
            </div>
          ) : (
            <div className="h-full flex flex-col overflow-hidden">
              <div className="flex border-b border-bc-border bg-bc-panel shrink-0 text-xs font-semibold text-bc-text-muted uppercase tracking-wide">
                <div className="w-1/4 px-2 py-1">Left</div>
                <div className="w-1/5 px-2 py-1 border-l border-bc-border/40">Base</div>
                <div className="w-1/4 px-2 py-1 border-l border-bc-border/40">Right</div>
                <div className="flex-1 px-2 py-1 border-l border-bc-border/40">Output</div>
              </div>
              <div className="flex-1 min-h-0 overflow-hidden" style={{ fontFamily: "var(--font-mono)" }}>
                <VirtualRows
                  ref={virtualRef}
                  rows={rows}
                  rowHeight={lineHeight}
                  overscan={8}
                  variableHeight={wordWrap}
                  measureResetKey={fontSize}
                  renderRow={renderMergeRow}
                  onApproximateChange={setLayoutApproximate}
                  colCount={4}
                  ariaLabel="Three-way text merge"
                  activeIndex={activeRow}
                  onActiveIndexChange={setActiveRow}
                  testId="text-merge-grid"
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </ComparisonShell>
  );
}

export default TextMergeView;
