import { useState, useEffect, useRef, useCallback, useMemo, useId } from "react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { RestoreBanner } from "@/components/RestoreBanner";
import { reloadFromDisk, resolveSegment, saveTextToFile } from "@/lib/api";
import { mergedText } from "@/lib/merge3";
import { isWorkerCrashedError, startMerge3Job, useJobRunner } from "@/lib/jobs";
import { useUnsavedGuard } from "@/lib/useUnsavedGuard";
import { aliveOrEmpty, deadDisplayNames, displayName } from "@/lib/fileStore";
import { makeSessionInput, type ViewProps } from "@/lib/views";
import { assertSessionUnlocked, registerTabSaveHandler } from "@/lib/sessions";
import { useAppStore } from "@/stores/appStore";
import type { MergeResult, MergeSegment, MergeChangeType } from "@/types";
import {
  ChevronUp,
  ChevronDown,
  Save,
  CornerDownLeft,
} from "lucide-react";
import { clsx } from "clsx";

type ResolveChoice = "left" | "right" | "base" | "both";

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
  // Manual resolutions live only in memory until saved.
  const [dirty, setDirty] = useState(false);
  const confirmDiscard = useUnsavedGuard(dirty);
  const scrollRef = useRef<HTMLDivElement>(null);
  const segRefs = useRef<Map<number, HTMLDivElement | null>>(new Map());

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

  const conflictSegIdxs = useMemo(() => {
    if (!result) return [];
    return result.segments.map((s, i) => (!s.resolved ? i : -1)).filter((i) => i >= 0);
  }, [result]);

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
  });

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
      requestAnimationFrame(() => {
        const el = segRefs.current.get(idx);
        const sc = scrollRef.current;
        if (el && sc) sc.scrollTop = el.offsetTop - sc.clientHeight / 3;
      });
    },
    [conflictSegIdxs, currentConflict]
  );

  const applyResolution = useCallback(
    (resolve: (seg: MergeSegment, i: number) => MergeSegment) => {
      if (!result) return;
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      const segments = result.segments.map(resolve);
      const unresolved = segments.map((s, i) => (!s.resolved ? i : -1)).filter((i) => i >= 0);
      setResult({
        ...result,
        segments,
        conflict_count: unresolved.length,
        total_output_lines: segments.reduce((n, s) => n + s.output.length, 0),
      });
      if (unresolved.length > 0 && !unresolved.includes(currentConflict)) {
        setCurrentConflict(unresolved[0]);
      }
      setDirty(true);
    },
    [result, currentConflict, session.readOnly]
  );

  const handleResolve = useCallback(
    (segIdx: number, choice: ResolveChoice) => {
      applyResolution((seg, i) =>
        i === segIdx ? { ...seg, resolved: true, output: resolveSegment(seg, choice) } : seg
      );
    },
    [applyResolution]
  );

  const handleResolveAll = useCallback(
    (choice: Extract<ResolveChoice, "left" | "right">) => {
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

  const lineHeight = fontSize * 1.5;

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
              ? `${conflictSegIdxs.indexOf(Math.max(currentConflict, 0)) >= 0 ? conflictSegIdxs.indexOf(currentConflict) + 1 : "–"}/${conflictSegIdxs.length} unresolved`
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
          {job.running ? "Merging..." : "Select base, left and right files"}
        </div>
      ) : (
        <MergeGrid
          segments={result.segments}
          currentConflict={currentConflict}
          onResolve={handleResolve}
          fontSize={fontSize}
          lineHeight={lineHeight}
          registerRef={(i, el) => segRefs.current.set(i, el)}
        />
      )}
        </div>
      </div>
    </ComparisonShell>
  );
}

interface MergeGridProps {
  segments: MergeSegment[];
  currentConflict: number;
  onResolve: (segIdx: number, choice: ResolveChoice) => void;
  fontSize: number;
  lineHeight: number;
  registerRef: (idx: number, el: HTMLDivElement | null) => void;
}

function segmentColor(t: MergeChangeType): string {
  switch (t) {
    case "stable":
      return "";
    case "left_changed":
      return "diff-modified-left";
    case "right_changed":
      return "diff-added-right";
    case "both_same":
      return "bg-emerald-50 dark:bg-emerald-950/20";
    case "conflict":
      return "conflict-line";
  }
}

function MergeGrid({ segments, currentConflict, onResolve, fontSize, lineHeight, registerRef }: MergeGridProps) {
  return (
    <div className="h-full flex flex-col overflow-hidden">
      <div className="flex border-b border-bc-border bg-bc-panel shrink-0 text-xs font-semibold text-bc-text-muted uppercase tracking-wide">
        <div className="w-1/4 px-2 py-1">Left</div>
        <div className="w-1/5 px-2 py-1 border-l border-bc-border/40">Base</div>
        <div className="w-1/4 px-2 py-1 border-l border-bc-border/40">Right</div>
        <div className="flex-1 px-2 py-1 border-l border-bc-border/40">Output</div>
      </div>
      <div className="flex-1 overflow-auto" style={{ fontFamily: "var(--font-mono)" }}>
        {segments.map((seg, i) => (
          <SegmentRow
            key={i}
            seg={seg}
            segIdx={i}
            isCurrent={currentConflict === i && !seg.resolved}
            onResolve={onResolve}
            fontSize={fontSize}
            lineHeight={lineHeight}
            registerRef={registerRef}
          />
        ))}
      </div>
    </div>
  );
}

interface SegmentRowProps {
  seg: MergeSegment;
  segIdx: number;
  isCurrent: boolean;
  onResolve: (segIdx: number, choice: ResolveChoice) => void;
  fontSize: number;
  lineHeight: number;
  registerRef: (idx: number, el: HTMLDivElement | null) => void;
}

function SegmentRow({ seg, segIdx, isCurrent, onResolve, fontSize, lineHeight, registerRef }: SegmentRowProps) {
  const bg = segmentColor(seg.change_type);
  const needsResolution = !seg.resolved;

  return (
    <div
      ref={(el) => registerRef(segIdx, el)}
      className={clsx("flex border-b border-bc-border/30", bg, isCurrent && "ring-1 ring-inset ring-bc-blue/50")}
      data-testid={`segment-${seg.change_type}`}
    >
      <div className="w-1/4 shrink-0 border-r border-bc-border/40 overflow-hidden">
        {renderSideLines(seg.left_lines, seg.left_start, lineHeight, fontSize)}
      </div>
      <div className="w-1/5 shrink-0 border-r border-bc-border/40 overflow-hidden">
        {renderSideLines(seg.base_lines, seg.base_start, lineHeight, fontSize)}
      </div>
      <div className="w-1/4 shrink-0 border-r border-bc-border/40 overflow-hidden">
        {renderSideLines(seg.right_lines, seg.right_start, lineHeight, fontSize)}
      </div>
      <div className="flex-1 min-w-0 relative">
        {seg.output.length > 0 ? (
          renderSideLines(seg.output, null, lineHeight, fontSize)
        ) : needsResolution ? (
          <div className="px-2 py-2 flex flex-wrap items-center gap-2">
            <span className="text-xs text-bc-conflict font-medium">CONFLICT</span>
            {(["left", "base", "right", "both"] as const).map((choice) => (
              <button
                key={choice}
                onClick={() => onResolve(segIdx, choice)}
                className="toolbar-btn rounded px-2 py-0.5 text-xs border border-bc-border hover:border-bc-blue"
              >
                Take {choice === "base" ? "Base" : choice === "both" ? "Both" : choice === "left" ? "Left" : "Right"}
              </button>
            ))}
          </div>
        ) : (
          <div className="px-2 py-2 text-xs text-bc-text-muted italic">empty</div>
        )}
        {seg.resolved && seg.change_type !== "stable" && (
          <div className="px-2 pb-1 text-[10px] text-bc-equal flex items-center gap-1">
            <CornerDownLeft size={10} /> resolved ({seg.output.length} lines)
          </div>
        )}
      </div>
    </div>
  );
}

function renderSideLines(
  lines: string[],
  startNum: number | null,
  lineHeight: number,
  _fontSize: number
): React.ReactNode {
  if (lines.length === 0) {
    return (
      <div className="px-2 select-none" style={{ lineHeight: `${lineHeight}px` }}>
        <span className="text-bc-text-muted/25">·</span>
      </div>
    );
  }
  return lines.map((text, k) => (
    <div key={k} className="px-2 whitespace-pre-wrap break-all" style={{ lineHeight: `${lineHeight}px` }}>
      <span className="select-none text-bc-text-muted/50 inline-block w-7 text-right pr-1.5 text-[0.72em] align-top">
        {startNum !== null ? startNum + k + 1 : ""}
      </span>
      {text === "" ? "\u00a0" : text}
    </div>
  ));
}

export default TextMergeView;
