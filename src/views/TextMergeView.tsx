import { useState, useEffect, useRef, useCallback, useMemo, useId } from "react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { RestoreBanner } from "@/components/RestoreBanner";
import { EditorPane, type EditorPaneHandle } from "@/components/editor";
import {
  buildMergeRows,
  MergeRowView,
  VirtualRows,
  type MergeResolveChoice,
  type MergeRow,
  type VirtualRowsHandle,
} from "@/components/virtual";
import { reloadFromDisk, resolveSegment, saveTextToFile } from "@/lib/api";
import { getGrammar } from "@/lib/compare";
import { getFormat, resolveFormat } from "@/lib/formats";
import { isWorkerCrashedError, startMerge3Job, useJobRunner } from "@/lib/jobs";
import { useUnsavedGuard } from "@/lib/useUnsavedGuard";
import { aliveOrEmpty, deadDisplayNames, displayName } from "@/lib/fileStore";
import { makeSessionInput, type ViewProps } from "@/lib/views";
import { assertSessionUnlocked, registerTabSaveHandler } from "@/lib/sessions";
import {
  applySegmentTakeToDoc,
  buildInitialMergeOutput,
  buildMergeOutputDecorations,
  countDocLines,
  digestDoc,
  isDocDirty,
  remapSegmentRanges,
  UndoStack,
  type DocDigest,
  type MergeSegmentRange,
  type TextChange,
} from "@/lib/editor";
import { useAppStore } from "@/stores/appStore";
import type { MergeResult, MergeSegment } from "@/types";
import {
  ChevronUp,
  ChevronDown,
  Save,
  WrapText,
  Undo2,
  Redo2,
  GitMerge,
  AlertTriangle,
} from "lucide-react";
import { clsx } from "clsx";

interface MergeUndoMeta {
  segments: MergeSegment[];
  ranges: MergeSegmentRange[];
  conflictCount: number;
}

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
  const jobTrack = job.track;
  const [result, setResult] = useState<MergeResult | null>(null);
  const resultRef = useRef<MergeResult | null>(null);
  resultRef.current = result;
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [currentConflict, setCurrentConflict] = useState(-1);
  const [activeRow, setActiveRow] = useState(-1);
  const [wordWrap, setWordWrap] = useState(() => Boolean(session.options?.wordWrap));
  const [layoutApproximate, setLayoutApproximate] = useState(false);
  const [forceMarkers, setForceMarkers] = useState(false);
  const forceMarkersRef = useRef(false);
  forceMarkersRef.current = forceMarkers;

  // Authoritative editable output document, dynamic segment ranges, and unified undo/redo stack.
  const [outputDoc, setOutputDoc] = useState("");
  const outputDocRef = useRef("");
  outputDocRef.current = outputDoc;
  const [outputDocKey, setOutputDocKey] = useState(0);
  const [segmentRanges, setSegmentRanges] = useState<MergeSegmentRange[]>([]);
  const segmentRangesRef = useRef<MergeSegmentRange[]>([]);
  segmentRangesRef.current = segmentRanges;
  const savedOutputDigestRef = useRef<DocDigest | null>(null);
  const mergeUndoRef = useRef<UndoStack<MergeUndoMeta>>(new UndoStack());
  const [, setHistoryTick] = useState(0);

  // Manual resolutions and output edits live only in memory until saved.
  const [dirty, setDirty] = useState(false);
  const confirmDiscard = useUnsavedGuard(dirty);
  const virtualRef = useRef<VirtualRowsHandle>(null);
  const outputEditorRef = useRef<EditorPaneHandle>(null);

  const activeFormat = useMemo(() => {
    if (session.formatId) {
      const found = getFormat(session.formatId);
      if (found) return found;
    }
    const name = session.inputs.right?.displayName ?? session.inputs.left?.displayName ?? "";
    return name ? resolveFormat({ path: name }) : getFormat("text.plain");
  }, [session.formatId, session.inputs.right?.displayName, session.inputs.left?.displayName]);
  const activeGrammar = useMemo(
    () => (activeFormat?.grammarId ? getGrammar(activeFormat.grammarId) : undefined),
    [activeFormat?.grammarId]
  );
  const tabWidth = activeFormat?.tabWidth ?? 4;

  const lineHeight = fontSize * 1.5;

  const mergeBundle = useMemo(
    () => (result ? buildMergeRows(result.segments, lineHeight) : null),
    [result, lineHeight]
  );
  const rows = mergeBundle?.rows ?? [];

  const outputDecorations = useMemo(
    () => buildMergeOutputDecorations(segmentRanges, currentConflict >= 0 ? currentConflict : undefined),
    [segmentRanges, currentConflict]
  );

  const initializeOutputFromResult = useCallback((r: MergeResult, markers: boolean) => {
    const initial = buildInitialMergeOutput(r, markers);
    outputDocRef.current = initial.doc;
    segmentRangesRef.current = initial.ranges;
    savedOutputDigestRef.current = digestDoc(initial.doc);
    mergeUndoRef.current.clear();
    setHistoryTick((t) => t + 1);
    setOutputDoc(initial.doc);
    setSegmentRanges(initial.ranges);
    setOutputDocKey((k) => k + 1);
    setDirty(false);
  }, []);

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
        const r = await jobTrack(handle, resultRef.current !== null);
        if (!r) return; // Cancelled or superseded; keep previous merge result visible.
        setResult(r);
        initializeOutputFromResult(r, forceMarkersRef.current);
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
    [basePath, leftPath, rightPath, sessionKey, jobTrack, initializeOutputFromResult]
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

  const toggleForceMarkers = useCallback(() => {
    const current = resultRef.current;
    if (!current) {
      setForceMarkers((v) => !v);
      return;
    }
    const nextMarkers = !forceMarkersRef.current;
    // Rebuild unresolved conflict ranges with/without marker text as one undoable edit.
    const next = buildInitialMergeOutput(current, nextMarkers);
    const prevDoc = outputDocRef.current;
    const prevMeta: MergeUndoMeta = {
      segments: current.segments,
      ranges: segmentRangesRef.current,
      conflictCount: current.conflict_count,
    };
    const nextMeta: MergeUndoMeta = {
      segments: current.segments,
      ranges: next.ranges,
      conflictCount: current.conflict_count,
    };
    const change: TextChange = { from: 0, to: prevDoc.length, insert: next.doc };
    mergeUndoRef.current.record({
      change,
      deleted: prevDoc,
      selectionBefore: { anchor: 0, head: 0 },
      selectionAfter: { anchor: 0, head: 0 },
      coalescable: false,
      metaBefore: prevMeta,
      metaAfter: nextMeta,
    });
    setHistoryTick((t) => t + 1);
    outputDocRef.current = next.doc;
    segmentRangesRef.current = next.ranges;
    setForceMarkers(nextMarkers);
    setOutputDoc(next.doc);
    setSegmentRanges(next.ranges);
    outputEditorRef.current?.applyExternalChange(change, next.doc, { anchor: 0, head: 0 }, false);
    setDirty(isDocDirty(next.doc, savedOutputDigestRef.current));
  }, []);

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
      const segRange = segmentRangesRef.current.find((r) => r.segIdx === idx);
      if (segRange) {
        outputEditorRef.current?.scrollToLine(segRange.startLine + 1);
      }
    },
    [conflictSegIdxs, currentConflict, mergeBundle]
  );

  // Manual edit inside the Output EditorPane: remap segment ranges & record in unified undo stack.
  const handleOutputDocChange = useCallback(
    (nextDoc: string, change?: TextChange) => {
      const current = resultRef.current;
      const prevDoc = outputDocRef.current;
      const effectiveChange: TextChange = change ?? {
        from: 0,
        to: prevDoc.length,
        insert: nextDoc,
      };
      const prevRanges = segmentRangesRef.current;
      const nextRanges = remapSegmentRanges(prevRanges, prevDoc, effectiveChange);

      if (current) {
        const metaBefore: MergeUndoMeta = {
          segments: current.segments,
          ranges: prevRanges,
          conflictCount: current.conflict_count,
        };
        const metaAfter: MergeUndoMeta = {
          segments: current.segments,
          ranges: nextRanges,
          conflictCount: current.conflict_count,
        };
        mergeUndoRef.current.record({
          change: effectiveChange,
          deleted: prevDoc.slice(effectiveChange.from, effectiveChange.to),
          selectionBefore: { anchor: effectiveChange.from, head: effectiveChange.from },
          selectionAfter: {
            anchor: effectiveChange.from + effectiveChange.insert.length,
            head: effectiveChange.from + effectiveChange.insert.length,
          },
          coalescable: false,
          metaBefore,
          metaAfter,
        });
        setHistoryTick((t) => t + 1);
      }

      outputDocRef.current = nextDoc;
      segmentRangesRef.current = nextRanges;
      setOutputDoc(nextDoc);
      setSegmentRanges(nextRanges);
      setResult((prev) =>
        prev ? { ...prev, total_output_lines: countDocLines(nextDoc) } : prev
      );
      setDirty(isDocDirty(nextDoc, savedOutputDigestRef.current));
    },
    []
  );

  const handleMergeUndo = useCallback((): boolean => {
    const current = resultRef.current;
    if (!current) return false;
    try {
      assertSessionUnlocked(session.readOnly);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    }
    const undone = mergeUndoRef.current.undo(outputDocRef.current);
    if (!undone) return false;

    setHistoryTick((t) => t + 1);
    outputDocRef.current = undone.doc;
    setOutputDoc(undone.doc);
    outputEditorRef.current?.applyExternalChange(
      undone.change,
      undone.doc,
      undone.selection,
      false
    );

    if (undone.meta) {
      segmentRangesRef.current = undone.meta.ranges;
      setSegmentRanges(undone.meta.ranges);
      setResult({
        ...current,
        segments: undone.meta.segments,
        conflict_count: undone.meta.conflictCount,
        total_output_lines: countDocLines(undone.doc),
      });
      const firstUnresolved = undone.meta.segments.findIndex((s) => !s.resolved);
      setCurrentConflict(firstUnresolved);
    } else {
      setResult({ ...current, total_output_lines: countDocLines(undone.doc) });
    }
    setDirty(isDocDirty(undone.doc, savedOutputDigestRef.current));
    setStatusMsg("Undid merge output edit.");
    return true;
  }, [session.readOnly]);

  const handleMergeRedo = useCallback((): boolean => {
    const current = resultRef.current;
    if (!current) return false;
    try {
      assertSessionUnlocked(session.readOnly);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    }
    const redone = mergeUndoRef.current.redo(outputDocRef.current);
    if (!redone) return false;

    setHistoryTick((t) => t + 1);
    outputDocRef.current = redone.doc;
    setOutputDoc(redone.doc);
    outputEditorRef.current?.applyExternalChange(
      redone.change,
      redone.doc,
      redone.selection,
      false
    );

    if (redone.meta) {
      segmentRangesRef.current = redone.meta.ranges;
      setSegmentRanges(redone.meta.ranges);
      setResult({
        ...current,
        segments: redone.meta.segments,
        conflict_count: redone.meta.conflictCount,
        total_output_lines: countDocLines(redone.doc),
      });
      const firstUnresolved = redone.meta.segments.findIndex((s) => !s.resolved);
      setCurrentConflict(firstUnresolved);
    } else {
      setResult({ ...current, total_output_lines: countDocLines(redone.doc) });
    }
    setDirty(isDocDirty(redone.doc, savedOutputDigestRef.current));
    setStatusMsg("Redid merge output edit.");
    return true;
  }, [session.readOnly]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.altKey && e.key === "ArrowDown") {
        e.preventDefault();
        goToConflict("next");
        return;
      }
      if (e.altKey && e.key === "ArrowUp") {
        e.preventDefault();
        goToConflict("prev");
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.isContentEditable)
      ) {
        return;
      }
      const mod = e.metaKey || e.ctrlKey;
      const lower = e.key.toLowerCase();
      if (mod && lower === "z") {
        e.preventDefault();
        if (e.shiftKey) handleMergeRedo();
        else handleMergeUndo();
      } else if (mod && lower === "y" && !e.shiftKey) {
        e.preventDefault();
        handleMergeRedo();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [goToConflict, handleMergeUndo, handleMergeRedo]);

  const applyTransactionalResolution = useCallback(
    (targets: Array<{ segIdx: number; replacement: string[] }>) => {
      const current = resultRef.current;
      if (!current || targets.length === 0) return;
      try {
        assertSessionUnlocked(session.readOnly);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }

      const prevDoc = outputDocRef.current;
      const prevRanges = segmentRangesRef.current;
      const prevSegments = current.segments;
      const prevConflictCount = current.conflict_count;

      let workingDoc = prevDoc;
      let workingRanges = prevRanges;
      const nextSegments = prevSegments.slice();

      for (const { segIdx, replacement } of targets) {
        const applied = applySegmentTakeToDoc(
          workingDoc,
          workingRanges,
          segIdx,
          replacement,
          current.trailing_newline
        );
        if (!applied) continue;
        workingDoc = applied.doc;
        workingRanges = applied.ranges;
        nextSegments[segIdx] = {
          ...nextSegments[segIdx],
          resolved: true,
          output: replacement,
        };
      }

      const unresolved = nextSegments
        .map((s, i) => (!s.resolved ? i : -1))
        .filter((i) => i >= 0);

      // Compute single minimal delta for the whole resolution batch so Undo reverts atomically.
      let p = 0;
      const minLen = Math.min(prevDoc.length, workingDoc.length);
      while (p < minLen && prevDoc.charCodeAt(p) === workingDoc.charCodeAt(p)) p++;
      let oldE = prevDoc.length;
      let newE = workingDoc.length;
      while (oldE > p && newE > p && prevDoc.charCodeAt(oldE - 1) === workingDoc.charCodeAt(newE - 1)) {
        oldE--;
        newE--;
      }
      const change: TextChange = {
        from: p,
        to: oldE,
        insert: workingDoc.slice(p, newE),
      };

      mergeUndoRef.current.record({
        change,
        deleted: prevDoc.slice(change.from, change.to),
        selectionBefore: { anchor: change.from, head: change.from },
        selectionAfter: {
          anchor: change.from + change.insert.length,
          head: change.from + change.insert.length,
        },
        coalescable: false,
        metaBefore: {
          segments: prevSegments,
          ranges: prevRanges,
          conflictCount: prevConflictCount,
        },
        metaAfter: {
          segments: nextSegments,
          ranges: workingRanges,
          conflictCount: unresolved.length,
        },
      });
      setHistoryTick((t) => t + 1);

      outputDocRef.current = workingDoc;
      segmentRangesRef.current = workingRanges;
      setOutputDoc(workingDoc);
      setSegmentRanges(workingRanges);
      outputEditorRef.current?.applyExternalChange(
        change,
        workingDoc,
        { anchor: change.from + change.insert.length, head: change.from + change.insert.length },
        false
      );

      setResult({
        ...current,
        segments: nextSegments,
        conflict_count: unresolved.length,
        total_output_lines: countDocLines(workingDoc),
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
      const current = resultRef.current;
      if (!current || !current.segments[segIdx]) return;
      applyTransactionalResolution([
        { segIdx, replacement: resolveSegment(current.segments[segIdx], choice) },
      ]);
    },
    [applyTransactionalResolution]
  );

  const handleResolveAll = useCallback(
    (choice: Extract<MergeResolveChoice, "left" | "right">) => {
      const current = resultRef.current;
      if (!current) return;
      const targets: Array<{ segIdx: number; replacement: string[] }> = [];
      current.segments.forEach((seg, i) => {
        if (!seg.resolved) {
          targets.push({ segIdx: i, replacement: resolveSegment(seg, choice) });
        }
      });
      applyTransactionalResolution(targets);
      setStatusMsg(`All conflicts resolved with ${choice}`);
    },
    [applyTransactionalResolution]
  );

  const performSave = useCallback(
    async (allowUnresolved: boolean): Promise<boolean> => {
      const current = resultRef.current;
      if (!current) return false;
      if (current.conflict_count > 0 && !allowUnresolved) {
        setError(`Resolve ${current.conflict_count} remaining conflict(s) before saving.`);
        return false;
      }
      if (current.conflict_count > 0 && allowUnresolved) {
        if (
          !window.confirm(
            `${current.conflict_count} unresolved conflict(s) remain. Save output with conflicts anyway?`
          )
        ) {
          return false;
        }
      }
      const content = outputDocRef.current;
      const name = rightPath ? displayName(rightPath) : "merged.txt";
      try {
        const res = await saveTextToFile(rightPath || null, name, content, {
          locked: Boolean(session.readOnly),
        });
        if (res.mode === "cancelled") return false;
        setError(null);
        savedOutputDigestRef.current = digestDoc(content);
        setDirty(isDocDirty(outputDocRef.current, savedOutputDigestRef.current));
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
    },
    [rightPath, session.readOnly]
  );

  const handleSave = useCallback(() => performSave(false), [performSave]);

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

  const canUndo = mergeUndoRef.current.canUndo();
  const canRedo = mergeUndoRef.current.canRedo();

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
          <ToolButton
            title="Undo merge output (Ctrl+Z)"
            onClick={() => handleMergeUndo()}
            disabled={!canUndo || Boolean(session.readOnly)}
          >
            <Undo2 size={16} />
          </ToolButton>
          <ToolButton
            title="Redo merge output (Ctrl+Shift+Z)"
            onClick={() => handleMergeRedo()}
            disabled={!canRedo || Boolean(session.readOnly)}
          >
            <Redo2 size={16} />
          </ToolButton>
          <ToolButton
            title="Insert conflict markers in output text"
            active={forceMarkers}
            onClick={toggleForceMarkers}
            disabled={!result || Boolean(session.readOnly)}
          >
            <GitMerge size={16} /> Markers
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
            onClick={() => void handleSave()}
            disabled={!result || result.conflict_count > 0}
          >
            <Save size={16} /> Save Output{dirty ? " •" : ""}
          </ToolButton>
          {result && result.conflict_count > 0 && (
            <ToolButton
              title="Save output despite unresolved conflicts"
              onClick={() => void performSave(true)}
              disabled={Boolean(session.readOnly)}
            >
              <AlertTriangle size={14} className="text-amber-500" /> Save with conflicts
            </ToolButton>
          )}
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
              <div
                className="flex-[3] min-h-[220px] overflow-hidden"
                style={{ fontFamily: "var(--font-mono)" }}
              >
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
              <div className="flex flex-[2] min-h-[160px] flex-col border-t border-bc-border overflow-hidden">
                <div className="flex items-center justify-between border-b border-bc-border/60 bg-bc-panel px-2.5 py-1 text-xs text-bc-text-muted shrink-0">
                  <span className="font-semibold uppercase tracking-wide">
                    Merged Output {session.readOnly ? "(Read-only)" : "(Editable)"}
                    {dirty ? " •" : ""}
                  </span>
                  <span>
                    {countDocLines(outputDoc)} lines{forceMarkers ? " · Conflict markers in text" : ""}
                  </span>
                </div>
                <div className="flex-1 min-h-0 overflow-hidden">
                  <EditorPane
                    key={outputDocKey}
                    ref={outputEditorRef}
                    side="output"
                    initialDoc={outputDoc}
                    readOnly={Boolean(session.readOnly)}
                    lineNumbers
                    wordWrap={wordWrap}
                    fontSize={fontSize}
                    decorations={outputDecorations}
                    tabWidth={tabWidth}
                    grammar={activeGrammar}
                    ariaLabel="Merge output editor"
                    testId="merge-output-editor"
                    onChange={handleOutputDocChange}
                    onUndoRequest={handleMergeUndo}
                    onRedoRequest={handleMergeRedo}
                    onSaveShortcut={() => void handleSave()}
                  />
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </ComparisonShell>
  );
}

export default TextMergeView;
