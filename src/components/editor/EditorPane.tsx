import {
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { clsx } from "clsx";
import type { Grammar } from "@/lib/compare";
import {
  applyAutoIndentEnter,
  applySmartBackspace,
  applyTabIndent,
  applyTextChange,
  applyToggleLineComment,
  computeLineStarts,
  diffStringToChange,
  getLineRange,
  getLineText,
  offsetToLineCol,
  UndoStack,
  type DiffDecorationKind,
  type EditorSelection,
  type EditorSide,
  type EditorViewState,
  type InlineDecorationRange,
  type SideDecorations,
  type TextChange,
} from "@/lib/editor";
import { VirtualRows, type VirtualRowsHandle } from "@/components/virtual";

/** Above this line count, switch to virtualized active-line editing so 100k+ line files stay < 50ms. */
export const LARGE_DOC_LINE_THRESHOLD = 5_000;
const GUTTER_WIDTH = 48;
const OVERSCAN_LINES = 10;

export interface EditorPaneHandle {
  focus(): void;
  undo(): boolean;
  redo(): boolean;
  canUndo(): boolean;
  canRedo(): boolean;
  applyExternalChange(
    change: TextChange,
    nextDoc: string,
    nextSelection?: EditorSelection,
    recordUndo?: boolean
  ): void;
  replaceDoc(
    nextDoc: string,
    options?: { recordUndo?: boolean; selection?: EditorSelection }
  ): void;
  getDoc(): string;
  getSelection(): EditorSelection;
  setSelection(sel: EditorSelection): void;
  scrollToLine(lineNumber: number): void;
  isComposing(): boolean;
}

export interface EditorPaneProps {
  ref?: React.Ref<EditorPaneHandle>;
  side: EditorSide;
  initialDoc: string;
  readOnly: boolean;
  lineNumbers: boolean;
  wordWrap: boolean;
  fontSize: number;
  /** Diff decorations for this side. */
  decorations: SideDecorations;
  /** Called after the document changes (suppressed during IME composition until compositionend). */
  onChange(doc: string, change?: TextChange): void;
  onSelectionChange?(sel: EditorSelection): void;
  /** Save/restore scroll and cursor across tab switches. */
  initialState?: EditorViewState;
  onStateChange?(state: EditorViewState): void;
  tabWidth?: number;
  grammar?: Grammar;
  ariaLabel?: string;
  testId?: string;
  className?: string;
  onCompositionChange?(composing: boolean): void;
  onSaveShortcut?(): void;
  /** Optional external undo/redo override when parent coordinates extra metadata (e.g. merge segments). */
  onUndoRequest?(): boolean;
  onRedoRequest?(): boolean;
  onHistoryChange?(state: { canUndo: boolean; canRedo: boolean }): void;
}

function lineBgClass(kind: DiffDecorationKind | undefined, unimportant: boolean): string {
  if (unimportant) return "cm-diff-unimportant";
  switch (kind) {
    case "modified":
      return "cm-diff-line-modified";
    case "inserted":
      return "cm-diff-line-inserted";
    case "deleted":
      return "cm-diff-line-deleted";
    default:
      return "";
  }
}

function decorationPriority(kind: InlineDecorationRange["kind"]): number {
  if (kind === "search-match-active") return 3;
  if (kind === "search-match") return 2;
  return 1;
}

function inlineDecorationClass(kind: InlineDecorationRange["kind"]): string {
  if (kind === "search-match-active") return "cm-search-match-active text-transparent";
  if (kind === "search-match") return "cm-search-match text-transparent";
  return "cm-diff-inline text-transparent";
}

function renderBackdropLineContent(
  text: string,
  lineFrom: number,
  ranges: InlineDecorationRange[] | undefined
): React.ReactNode {
  if (!ranges || ranges.length === 0) {
    return text.length === 0 ? "\u00a0" : text;
  }
  const len = text.length;
  // Collect clamped segment boundaries so overlapping diff + search ranges render cleanly.
  const clamped: Array<{ s: number; e: number; kind: InlineDecorationRange["kind"] }> = [];
  const cuts = new Set<number>([0, len]);
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    const s = Math.max(0, Math.min(len, r.from - lineFrom));
    const e = Math.max(s, Math.min(len, r.to - lineFrom));
    if (e > s) {
      clamped.push({ s, e, kind: r.kind });
      cuts.add(s);
      cuts.add(e);
    }
  }
  if (clamped.length === 0) {
    return len === 0 ? "\u00a0" : text;
  }
  const points = [...cuts].sort((a, b) => a - b);
  const pieces: React.ReactNode[] = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (b <= a) continue;
    let bestKind: InlineDecorationRange["kind"] | null = null;
    let bestPri = 0;
    for (let j = 0; j < clamped.length; j++) {
      const c = clamped[j];
      if (c.s <= a && c.e >= b) {
        const pri = decorationPriority(c.kind);
        if (pri > bestPri) {
          bestPri = pri;
          bestKind = c.kind;
        }
      }
    }
    const slice = text.slice(a, b);
    if (bestKind) {
      pieces.push(
        <mark
          key={`m${i}`}
          data-search-match={
            bestKind === "search-match-active"
              ? "active"
              : bestKind === "search-match"
                ? "match"
                : undefined
          }
          className={inlineDecorationClass(bestKind)}
        >
          {slice}
        </mark>
      );
    } else {
      pieces.push(<span key={`t${i}`}>{slice}</span>);
    }
  }
  return pieces.length > 0 ? pieces : "\u00a0";
}

function groupInlineRangesByLine(
  doc: string,
  lineStarts: number[],
  ranges: InlineDecorationRange[]
): Map<number, InlineDecorationRange[]> {
  const map = new Map<number, InlineDecorationRange[]>();
  if (ranges.length === 0) return map;
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    if (r.to <= r.from || r.from >= doc.length) continue;
    const { line: startLine } = offsetToLineCol(lineStarts, r.from);
    const { line: endLine } = offsetToLineCol(lineStarts, Math.max(r.from, Math.min(doc.length, r.to - 1)));
    for (let ln = startLine; ln <= endLine; ln++) {
      const { from: lf, to: lt } = getLineRange(doc, lineStarts, ln);
      const segFrom = Math.max(lf, r.from);
      const segTo = Math.min(lt, r.to);
      if (segTo <= segFrom) continue;
      const seg: InlineDecorationRange =
        segFrom === r.from && segTo === r.to ? r : { from: segFrom, to: segTo, kind: r.kind };
      const list = map.get(ln);
      if (list) list.push(seg);
      else map.set(ln, [seg]);
    }
  }
  return map;
}

export function EditorPane({
  ref,
  side,
  initialDoc,
  readOnly,
  lineNumbers,
  wordWrap,
  fontSize,
  decorations,
  onChange,
  onSelectionChange,
  initialState,
  onStateChange,
  tabWidth = 4,
  grammar,
  ariaLabel,
  testId,
  className,
  onCompositionChange,
  onSaveShortcut,
  onUndoRequest,
  onRedoRequest,
  onHistoryChange,
}: EditorPaneProps) {
  const [doc, setDoc] = useState(initialDoc);
  const docRef = useRef(doc);
  docRef.current = doc;

  const undoRef = useRef<UndoStack>(new UndoStack());
  const selectionRef = useRef<EditorSelection>({
    anchor: initialState?.anchor ?? 0,
    head: initialState?.head ?? 0,
  });
  const pendingSelectionRef = useRef<EditorSelection | null>(null);
  const composingRef = useRef(false);
  const preCompositionDocRef = useRef<string | null>(null);
  const preCompositionSelRef = useRef<EditorSelection | null>(null);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const virtualRef = useRef<VirtualRowsHandle>(null);

  const [scrollTop, setScrollTop] = useState(initialState?.scrollTop ?? 0);
  const [scrollLeft, setScrollLeft] = useState(initialState?.scrollLeft ?? 0);
  const [viewportHeight, setViewportHeight] = useState(400);
  const [activeLargeLine, setActiveLargeLine] = useState(1);
  const [largeLineFocused, setLargeLineFocused] = useState(false);

  const lineHeight = fontSize * 1.5;
  const lineStarts = useMemo(() => computeLineStarts(doc), [doc]);
  const lineCount = lineStarts.length;
  const isLargeDoc = lineCount > LARGE_DOC_LINE_THRESHOLD;

  const inlineByLine = useMemo(
    () => groupInlineRangesByLine(doc, lineStarts, decorations.inlineRanges),
    [doc, lineStarts, decorations.inlineRanges]
  );

  const emitHistory = useCallback(() => {
    onHistoryChange?.({
      canUndo: undoRef.current.canUndo(),
      canRedo: undoRef.current.canRedo(),
    });
  }, [onHistoryChange]);

  const emitViewState = useCallback(
    (st?: number, sl?: number) => {
      const sel = selectionRef.current;
      onStateChange?.({
        anchor: sel.anchor,
        head: sel.head,
        scrollTop: st ?? scrollerRef.current?.scrollTop ?? scrollTop,
        scrollLeft: sl ?? scrollerRef.current?.scrollLeft ?? scrollLeft,
      });
    },
    [onStateChange, scrollTop, scrollLeft]
  );

  // Restore initial scroll and cursor once on mount.
  useLayoutEffect(() => {
    if (!initialState) return;
    if (scrollerRef.current) {
      if (initialState.scrollTop > 0) scrollerRef.current.scrollTop = initialState.scrollTop;
      if (initialState.scrollLeft > 0) scrollerRef.current.scrollLeft = initialState.scrollLeft;
    }
    if (textareaRef.current && !isLargeDoc) {
      const clampedA = Math.min(docRef.current.length, Math.max(0, initialState.anchor));
      const clampedH = Math.min(docRef.current.length, Math.max(0, initialState.head));
      textareaRef.current.setSelectionRange(
        Math.min(clampedA, clampedH),
        Math.max(clampedA, clampedH),
        clampedA <= clampedH ? "forward" : "backward"
      );
    }
  }, []);

  // Measure viewport height so the decoration backdrop renders only visible lines.
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const sync = () => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isLargeDoc]);

  // Restore programmatic selection after React commits the updated textarea value.
  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current;
    if (!pending) return;
    pendingSelectionRef.current = null;
    const el = textareaRef.current;
    if (!el) return;

    if (!isLargeDoc) {
      const start = Math.min(pending.anchor, pending.head);
      const end = Math.max(pending.anchor, pending.head);
      el.setSelectionRange(start, end, pending.anchor <= pending.head ? "forward" : "backward");
    } else {
      const starts = computeLineStarts(docRef.current);
      const lc = offsetToLineCol(starts, pending.head);
      setActiveLargeLine(lc.line);
      const lineLen = getLineText(docRef.current, starts, lc.line).length;
      const col = Math.max(0, Math.min(lineLen, lc.col));
      el.setSelectionRange(col, col);
    }
  }, [doc, isLargeDoc]);

  const commitChange = useCallback(
    (
      nextDoc: string,
      change: TextChange,
      nextSelection: EditorSelection,
      opts?: { recordUndo?: boolean; coalescable?: boolean; notifyParent?: boolean }
    ) => {
      const prevDoc = docRef.current;
      const prevSelection = selectionRef.current;
      const shouldRecord = opts?.recordUndo !== false;
      if (shouldRecord) {
        undoRef.current.record({
          change,
          deleted: prevDoc.slice(change.from, change.to),
          selectionBefore: prevSelection,
          selectionAfter: nextSelection,
          coalescable: opts?.coalescable ?? false,
        });
        emitHistory();
      }
      docRef.current = nextDoc;
      selectionRef.current = nextSelection;
      pendingSelectionRef.current = nextSelection;
      setDoc(nextDoc);
      onSelectionChange?.(nextSelection);
      if (opts?.notifyParent !== false && !composingRef.current) {
        onChange(nextDoc, change);
      }
    },
    [emitHistory, onChange, onSelectionChange]
  );

  const performUndo = useCallback((): boolean => {
    if (readOnly) return false;
    if (onUndoRequest) return onUndoRequest();
    const res = undoRef.current.undo(docRef.current);
    if (!res) return false;
    docRef.current = res.doc;
    selectionRef.current = res.selection;
    pendingSelectionRef.current = res.selection;
    setDoc(res.doc);
    emitHistory();
    onSelectionChange?.(res.selection);
    onChange(res.doc, res.change);
    return true;
  }, [readOnly, onUndoRequest, emitHistory, onSelectionChange, onChange]);

  const performRedo = useCallback((): boolean => {
    if (readOnly) return false;
    if (onRedoRequest) return onRedoRequest();
    const res = undoRef.current.redo(docRef.current);
    if (!res) return false;
    docRef.current = res.doc;
    selectionRef.current = res.selection;
    pendingSelectionRef.current = res.selection;
    setDoc(res.doc);
    emitHistory();
    onSelectionChange?.(res.selection);
    onChange(res.doc, res.change);
    return true;
  }, [readOnly, onRedoRequest, emitHistory, onSelectionChange, onChange]);

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        textareaRef.current?.focus();
      },
      undo: performUndo,
      redo: performRedo,
      canUndo: () => undoRef.current.canUndo(),
      canRedo: () => undoRef.current.canRedo(),
      applyExternalChange(change, nextDoc, nextSelection, recordUndo = true) {
        const sel = nextSelection ?? {
          anchor: change.from + change.insert.length,
          head: change.from + change.insert.length,
        };
        commitChange(nextDoc, change, sel, {
          recordUndo,
          coalescable: false,
          notifyParent: false,
        });
      },
      replaceDoc(nextDoc, options) {
        const prevDoc = docRef.current;
        const change = diffStringToChange(prevDoc, nextDoc);
        if (!change) return;
        const sel = options?.selection ?? {
          anchor: Math.min(selectionRef.current.anchor, nextDoc.length),
          head: Math.min(selectionRef.current.head, nextDoc.length),
        };
        if (options?.recordUndo === false) {
          undoRef.current.clear();
          emitHistory();
        }
        commitChange(nextDoc, change, sel, {
          recordUndo: options?.recordUndo === true,
          coalescable: false,
          notifyParent: false,
        });
      },
      getDoc: () => docRef.current,
      getSelection: () => selectionRef.current,
      setSelection(sel) {
        selectionRef.current = sel;
        pendingSelectionRef.current = sel;
        const el = textareaRef.current;
        if (el && !isLargeDoc) {
          const start = Math.min(sel.anchor, sel.head);
          const end = Math.max(sel.anchor, sel.head);
          el.setSelectionRange(start, end, sel.anchor <= sel.head ? "forward" : "backward");
        }
      },
      scrollToLine(lineNumber: number) {
        const clamped = Math.max(1, Math.min(lineCount, lineNumber));
        if (isLargeDoc) {
          virtualRef.current?.scrollToIndex(clamped - 1, "center");
          setActiveLargeLine(clamped);
        } else if (scrollerRef.current) {
          const targetTop = Math.max(0, (clamped - 1) * lineHeight - viewportHeight / 3);
          scrollerRef.current.scrollTop = targetTop;
          setScrollTop(targetTop);
        }
      },
      isComposing: () => composingRef.current,
    }),
    [performUndo, performRedo, commitChange, emitHistory, isLargeDoc, lineCount, lineHeight, viewportHeight]
  );

  // Sync textarea selection -> selectionRef on click / mouseup / keyup.
  const syncSelectionFromTextarea = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (!isLargeDoc) {
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? start;
      const dir = el.selectionDirection;
      const sel: EditorSelection =
        dir === "backward" ? { anchor: end, head: start } : { anchor: start, head: end };
      selectionRef.current = sel;
      onSelectionChange?.(sel);
      emitViewState();
    } else {
      const starts = computeLineStarts(docRef.current);
      const { from } = getLineRange(docRef.current, starts, activeLargeLine);
      const start = from + (el.selectionStart ?? 0);
      const end = from + (el.selectionEnd ?? 0);
      const sel: EditorSelection = { anchor: start, head: end };
      selectionRef.current = sel;
      onSelectionChange?.(sel);
    }
  }, [isLargeDoc, activeLargeLine, onSelectionChange, emitViewState]);

  const handleTextareaChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      if (readOnly) return;
      const el = e.currentTarget;
      const nextValue = el.value;

      if (!isLargeDoc) {
        const prevDoc = docRef.current;
        const change = diffStringToChange(prevDoc, nextValue);
        if (!change) return;
        const pos = el.selectionStart ?? change.from + change.insert.length;
        const nextSel: EditorSelection = { anchor: pos, head: pos };

        if (composingRef.current) {
          docRef.current = nextValue;
          selectionRef.current = nextSel;
          setDoc(nextValue);
          return;
        }

        const isSingleCharEdit =
          (change.to === change.from && change.insert.length === 1 && change.insert !== "\n") ||
          (change.insert.length === 0 && change.to - change.from === 1 && prevDoc[change.from] !== "\n");
        commitChange(nextValue, change, nextSel, {
          recordUndo: true,
          coalescable: isSingleCharEdit,
          notifyParent: true,
        });
      } else {
        // Large-doc mode: replace only the active line in O(1) via delta splice.
        const prevDoc = docRef.current;
        const starts = computeLineStarts(prevDoc);
        const { from, to } = getLineRange(prevDoc, starts, activeLargeLine);
        const change: TextChange = { from, to, insert: nextValue };
        const nextDoc = applyTextChange(prevDoc, change);
        const col = el.selectionStart ?? nextValue.length;
        const nextOffset = from + col;
        const nextSel: EditorSelection = { anchor: nextOffset, head: nextOffset };

        if (composingRef.current) {
          docRef.current = nextDoc;
          selectionRef.current = nextSel;
          setDoc(nextDoc);
          return;
        }

        const nextLineOffset = nextValue.includes("\n")
          ? offsetToLineCol(computeLineStarts(nextDoc), nextOffset).line
          : activeLargeLine;
        setActiveLargeLine(nextLineOffset);
        commitChange(nextDoc, change, nextSel, {
          recordUndo: true,
          coalescable: !nextValue.includes("\n"),
          notifyParent: true,
        });
      }
    },
    [readOnly, isLargeDoc, activeLargeLine, commitChange]
  );

  const handleCompositionStart = useCallback(() => {
    composingRef.current = true;
    preCompositionDocRef.current = docRef.current;
    preCompositionSelRef.current = selectionRef.current;
    onCompositionChange?.(true);
  }, [onCompositionChange]);

  const handleCompositionEnd = useCallback(
    (e: React.CompositionEvent<HTMLTextAreaElement>) => {
      composingRef.current = false;
      onCompositionChange?.(false);
      if (readOnly) return;

      const el = e.currentTarget;
      const baseDoc = preCompositionDocRef.current ?? docRef.current;
      const baseSel = preCompositionSelRef.current ?? selectionRef.current;
      preCompositionDocRef.current = null;
      preCompositionSelRef.current = null;

      let finalDoc = docRef.current;
      if (!isLargeDoc) {
        finalDoc = el.value;
      } else {
        const starts = computeLineStarts(baseDoc);
        const { from, to } = getLineRange(baseDoc, starts, activeLargeLine);
        finalDoc = applyTextChange(baseDoc, { from, to, insert: el.value });
      }

      const change = diffStringToChange(baseDoc, finalDoc);
      if (!change) return;

      const pos = isLargeDoc
        ? getLineRange(baseDoc, computeLineStarts(baseDoc), activeLargeLine).from +
          (el.selectionStart ?? el.value.length)
        : (el.selectionStart ?? change.from + change.insert.length);
      const nextSel: EditorSelection = { anchor: pos, head: pos };

      undoRef.current.record({
        change,
        deleted: baseDoc.slice(change.from, change.to),
        selectionBefore: baseSel,
        selectionAfter: nextSel,
        coalescable: false,
      });
      emitHistory();
      docRef.current = finalDoc;
      selectionRef.current = nextSel;
      setDoc(finalDoc);
      onSelectionChange?.(nextSel);
      onChange(finalDoc, change);
    },
    [readOnly, isLargeDoc, activeLargeLine, emitHistory, onChange, onCompositionChange, onSelectionChange]
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // Never intercept Alt+Arrow navigation shortcuts (diff/conflict jump, Back/Forward).
      if (e.altKey) return;

      if (e.key === "Escape") {
        e.preventDefault();
        e.currentTarget.blur();
        setLargeLineFocused(false);
        return;
      }

      const mod = e.metaKey || e.ctrlKey;
      const lower = e.key.toLowerCase();

      if (mod && lower === "s") {
        e.preventDefault();
        onSaveShortcut?.();
        return;
      }

      if (mod && lower === "z") {
        e.preventDefault();
        if (e.shiftKey) performRedo();
        else performUndo();
        return;
      }

      if (mod && lower === "y" && !e.shiftKey) {
        e.preventDefault();
        performRedo();
        return;
      }

      if (readOnly || composingRef.current) return;

      const el = e.currentTarget;
      const currentSel: EditorSelection = !isLargeDoc
        ? {
            anchor: el.selectionDirection === "backward" ? el.selectionEnd : el.selectionStart,
            head: el.selectionDirection === "backward" ? el.selectionStart : el.selectionEnd,
          }
        : (() => {
            const starts = computeLineStarts(docRef.current);
            const { from } = getLineRange(docRef.current, starts, activeLargeLine);
            return { anchor: from + el.selectionStart, head: from + el.selectionEnd };
          })();
      selectionRef.current = currentSel;

      if (mod && e.key === "/") {
        const res = applyToggleLineComment(docRef.current, currentSel, grammar);
        if (res) {
          e.preventDefault();
          commitChange(res.doc, res.change, res.selection, { coalescable: false });
        }
        return;
      }

      if (e.key === "Tab") {
        e.preventDefault();
        const res = applyTabIndent(docRef.current, currentSel, tabWidth, e.shiftKey);
        if (res) {
          commitChange(res.doc, res.change, res.selection, { coalescable: false });
        }
        return;
      }

      if (e.key === "Enter" && !mod) {
        e.preventDefault();
        const res = applyAutoIndentEnter(docRef.current, currentSel, tabWidth, grammar);
        if (isLargeDoc) {
          setActiveLargeLine((ln) => ln + 1);
        }
        commitChange(res.doc, res.change, res.selection, { coalescable: false });
        return;
      }

      if (e.key === "Backspace" && !mod) {
        const res = applySmartBackspace(docRef.current, currentSel, tabWidth);
        if (res) {
          e.preventDefault();
          commitChange(res.doc, res.change, res.selection, { coalescable: false });
          return;
        }
        // In large-doc mode, Backspace at col 0 joins with the previous line.
        if (isLargeDoc && el.selectionStart === 0 && el.selectionEnd === 0 && activeLargeLine > 1) {
          e.preventDefault();
          const starts = computeLineStarts(docRef.current);
          const { from } = getLineRange(docRef.current, starts, activeLargeLine);
          if (from > 0) {
            const change: TextChange = { from: from - 1, to: from, insert: "" };
            const nextDoc = applyTextChange(docRef.current, change);
            const nextSel: EditorSelection = { anchor: from - 1, head: from - 1 };
            setActiveLargeLine(activeLargeLine - 1);
            commitChange(nextDoc, change, nextSel, { coalescable: false });
          }
          return;
        }
      }

      if (isLargeDoc && !mod) {
        if (e.key === "ArrowUp" && activeLargeLine > 1) {
          e.preventDefault();
          const nextLine = activeLargeLine - 1;
          setActiveLargeLine(nextLine);
          virtualRef.current?.scrollToIndex(nextLine - 1, "nearest");
          return;
        }
        if (e.key === "ArrowDown" && activeLargeLine < lineCount) {
          e.preventDefault();
          const nextLine = activeLargeLine + 1;
          setActiveLargeLine(nextLine);
          virtualRef.current?.scrollToIndex(nextLine - 1, "nearest");
          return;
        }
      }
    },
    [
      readOnly,
      isLargeDoc,
      activeLargeLine,
      lineCount,
      tabWidth,
      grammar,
      performUndo,
      performRedo,
      commitChange,
      onSaveShortcut,
    ]
  );

  const label =
    ariaLabel ??
    (side === "left"
      ? "Left text editor"
      : side === "right"
        ? "Right text editor"
        : "Merge output editor");

  // Large-document virtualized mode (> 5,000 lines): O(1) keystroke latency & bounded DOM.
  const largeRows = useMemo(() => {
    if (!isLargeDoc) return [];
    const out = new Array<{ key: string; lineNo: number; height: number }>(lineCount);
    for (let i = 0; i < lineCount; i++) {
      out[i] = { key: `line:${i + 1}`, lineNo: i + 1, height: lineHeight };
    }
    return out;
  }, [isLargeDoc, lineCount, lineHeight]);

  if (isLargeDoc) {
    const activeLineText = getLineText(doc, lineStarts, activeLargeLine);
    return (
      <div
        data-testid={testId ?? `editor-pane-${side}`}
        data-editor-side={side}
        data-editor-mode="virtual-line"
        className={clsx("relative h-full w-full overflow-hidden bg-tc-bg", className)}
        style={{ fontFamily: "var(--font-mono)" }}
      >
        <VirtualRows
          ref={virtualRef}
          rows={largeRows}
          rowHeight={lineHeight}
          overscan={OVERSCAN_LINES}
          colCount={1}
          ariaLabel={`${label} lines`}
          activeIndex={activeLargeLine - 1}
          onActiveIndexChange={(idx) => setActiveLargeLine(idx + 1)}
          renderRow={(row) => {
            const text = getLineText(doc, lineStarts, row.lineNo);
            const { from } = getLineRange(doc, lineStarts, row.lineNo);
            const kind = decorations.lineClasses.get(row.lineNo);
            const unimportant = Boolean(decorations.unimportantLines?.has(row.lineNo));
            const isCurrent = decorations.currentLine === row.lineNo;
            const bookmark = decorations.bookmarks?.get(row.lineNo);
            const bg = lineBgClass(kind, unimportant);
            return (
              <div
                onClick={() => {
                  setActiveLargeLine(row.lineNo);
                  setLargeLineFocused(true);
                  requestAnimationFrame(() => textareaRef.current?.focus());
                }}
                className={clsx(
                  "flex h-full w-full items-start cursor-text",
                  bg,
                  isCurrent && "cm-diff-current"
                )}
                style={{ fontSize, lineHeight: `${lineHeight}px` }}
              >
                {lineNumbers && (
                  <div
                    className="shrink-0 select-none border-r border-tc-border pr-2 text-right text-tc-text-muted flex items-center justify-end gap-0.5"
                    style={{ width: GUTTER_WIDTH, fontSize: fontSize * 0.8 }}
                    title={bookmark ? `Bookmark${bookmark.slot !== undefined ? ` #${bookmark.slot}` : ""}${bookmark.moved ? " (moved)" : ""}: ${bookmark.preview ?? text}` : undefined}
                  >
                    {bookmark && (
                      <span
                        data-bookmark={bookmark.slot !== undefined ? String(bookmark.slot) : "unnumbered"}
                        data-bookmark-moved={bookmark.moved ? "true" : undefined}
                        className={clsx(
                          "inline-flex h-3.5 min-w-[14px] items-center justify-center rounded px-0.5 text-[9px] font-bold leading-none",
                          bookmark.moved
                            ? "bg-amber-500/80 text-white"
                            : "bg-tc-blue text-white"
                        )}
                      >
                        {bookmark.slot !== undefined ? bookmark.slot : "•"}
                      </span>
                    )}
                    <span>{row.lineNo}</span>
                  </div>
                )}
                <div className="flex-1 min-w-0 px-2 whitespace-pre overflow-hidden text-tc-text">
                  {inlineByLine.has(row.lineNo)
                    ? renderBackdropLineContent(text, from, inlineByLine.get(row.lineNo))
                    : text.length === 0
                      ? "\u00a0"
                      : text}
                </div>
              </div>
            );
          }}
          renderOverlay={({ getRowGeometry }) => {
            const geom = getRowGeometry(activeLargeLine - 1);
            if (!geom) return null;
            return (
              <textarea
                ref={textareaRef}
                role="textbox"
                aria-label={label}
                aria-multiline="true"
                aria-readonly={readOnly}
                readOnly={readOnly}
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                autoCorrect="off"
                value={activeLineText}
                onChange={handleTextareaChange}
                onKeyDown={handleKeyDown}
                onFocus={() => setLargeLineFocused(true)}
                onBlur={() => setLargeLineFocused(false)}
                onSelect={syncSelectionFromTextarea}
                onCompositionStart={handleCompositionStart}
                onCompositionEnd={handleCompositionEnd}
                className={clsx(
                  "absolute resize-none border-0 bg-tc-bg px-2 text-tc-text outline-none whitespace-pre overflow-hidden",
                  largeLineFocused ? "ring-1 ring-tc-blue/60 opacity-100" : "opacity-0 pointer-events-none"
                )}
                style={{
                  top: geom.top,
                  left: lineNumbers ? GUTTER_WIDTH : 0,
                  right: 0,
                  height: geom.height,
                  fontSize,
                  lineHeight: `${lineHeight}px`,
                  fontFamily: "var(--font-mono)",
                  tabSize: tabWidth,
                }}
              />
            );
          }}
        />
      </div>
    );
  }

  // Standard multi-line editor mode (<= 5,000 lines): native multi-line selection,
  // drag-select, cut/copy/paste, IME, with virtualized decoration backdrop (< 80 DOM rows).
  const totalHeight = Math.max(viewportHeight, lineCount * lineHeight + lineHeight);
  const visibleStart = Math.max(0, Math.floor(scrollTop / lineHeight) - OVERSCAN_LINES);
  const visibleEnd = Math.min(
    lineCount,
    Math.ceil((scrollTop + viewportHeight) / lineHeight) + OVERSCAN_LINES
  );

  let maxLineChars = 0;
  for (let i = visibleStart; i < visibleEnd; i++) {
    const { from, to } = getLineRange(doc, lineStarts, i + 1);
    if (to - from > maxLineChars) maxLineChars = to - from;
  }
  const minContentWidth = wordWrap ? undefined : Math.max(300, Math.ceil(maxLineChars * fontSize * 0.65 + 80));

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const st = e.currentTarget.scrollTop;
    const sl = e.currentTarget.scrollLeft;
    setScrollTop(st);
    setScrollLeft(sl);
    emitViewState(st, sl);
  };

  const gutterLines: React.ReactNode[] = [];
  const backdropLines: React.ReactNode[] = [];

  for (let i = visibleStart; i < visibleEnd; i++) {
    const lineNo = i + 1;
    const { from, to } = getLineRange(doc, lineStarts, lineNo);
    const text = doc.slice(from, to);
    const kind = decorations.lineClasses.get(lineNo);
    const unimportant = Boolean(decorations.unimportantLines?.has(lineNo));
    const isCurrent = decorations.currentLine === lineNo;
    const bg = lineBgClass(kind, unimportant);
    const top = i * lineHeight;

    if (lineNumbers) {
      const bookmark = decorations.bookmarks?.get(lineNo);
      gutterLines.push(
        <div
          key={`g-${lineNo}`}
          title={
            bookmark
              ? `Bookmark${bookmark.slot !== undefined ? ` #${bookmark.slot}` : ""}${bookmark.moved ? " (moved)" : ""}: ${bookmark.preview ?? text}`
              : undefined
          }
          className={clsx(
            "absolute left-0 right-0 pr-2 text-right select-none text-tc-text-muted flex items-center justify-end gap-0.5",
            bg,
            isCurrent && "cm-diff-current"
          )}
          style={{ top, height: lineHeight, fontSize: fontSize * 0.8, lineHeight: `${lineHeight}px` }}
        >
          {bookmark && (
            <span
              data-bookmark={bookmark.slot !== undefined ? String(bookmark.slot) : "unnumbered"}
              data-bookmark-moved={bookmark.moved ? "true" : undefined}
              className={clsx(
                "inline-flex h-3.5 min-w-[14px] items-center justify-center rounded px-0.5 text-[9px] font-bold leading-none",
                bookmark.moved ? "bg-amber-500/80 text-white" : "bg-tc-blue text-white"
              )}
            >
              {bookmark.slot !== undefined ? bookmark.slot : "•"}
            </span>
          )}
          <span>{lineNo}</span>
        </div>
      );
    }

    backdropLines.push(
      <div
        key={`b-${lineNo}`}
        data-editor-line={lineNo}
        className={clsx(
          "absolute left-0 right-0 px-2 text-transparent pointer-events-none select-none",
          wordWrap ? "whitespace-pre-wrap break-all" : "whitespace-pre",
          bg,
          isCurrent && "cm-diff-current"
        )}
        style={{
          top,
          minHeight: lineHeight,
          fontSize,
          lineHeight: `${lineHeight}px`,
          tabSize: tabWidth,
        }}
      >
        {renderBackdropLineContent(text, from, inlineByLine.get(lineNo))}
      </div>
    );
  }

  return (
    <div
      ref={scrollerRef}
      data-testid={testId ?? `editor-pane-${side}`}
      data-editor-side={side}
      data-editor-mode="full"
      onScroll={handleScroll}
      className={clsx(
        "relative h-full w-full overflow-auto bg-tc-bg",
        className
      )}
      style={{ fontFamily: "var(--font-mono)" }}
    >
      <div
        className="relative flex w-full"
        style={{
          minHeight: totalHeight,
          minWidth: wordWrap ? "100%" : minContentWidth ? minContentWidth + (lineNumbers ? GUTTER_WIDTH : 0) : "100%",
        }}
      >
        {lineNumbers && (
          <div
            aria-hidden="true"
            className="sticky left-0 z-10 shrink-0 border-r border-tc-border bg-tc-bg"
            style={{ width: GUTTER_WIDTH, minHeight: totalHeight }}
          >
            <div className="relative w-full" style={{ height: totalHeight }}>
              {gutterLines}
            </div>
          </div>
        )}
        <div className="relative flex-1 min-w-0" style={{ minHeight: totalHeight }}>
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
            {backdropLines}
          </div>
          <textarea
            ref={textareaRef}
            role="textbox"
            aria-label={label}
            aria-multiline="true"
            aria-readonly={readOnly}
            readOnly={readOnly}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            wrap={wordWrap ? "soft" : "off"}
            value={doc}
            onChange={handleTextareaChange}
            onKeyDown={handleKeyDown}
            onSelect={syncSelectionFromTextarea}
            onKeyUp={syncSelectionFromTextarea}
            onMouseUp={syncSelectionFromTextarea}
            onCompositionStart={handleCompositionStart}
            onCompositionEnd={handleCompositionEnd}
            className={clsx(
              "relative z-[1] block h-full w-full resize-none border-0 bg-transparent px-2 text-tc-text outline-none overflow-hidden",
              wordWrap ? "whitespace-pre-wrap break-all" : "whitespace-pre"
            )}
            style={{
              minHeight: totalHeight,
              fontSize,
              lineHeight: `${lineHeight}px`,
              fontFamily: "var(--font-mono)",
              tabSize: tabWidth,
              caretColor: "var(--color-tc-text)",
            }}
          />
        </div>
      </div>
    </div>
  );
}
