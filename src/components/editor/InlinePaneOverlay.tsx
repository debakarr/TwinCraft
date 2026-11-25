import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import type { Grammar } from "@/lib/compare";
import type { VirtualOverlayHelpers } from "@/components/virtual";
import {
  applyAutoIndentEnter,
  applySmartBackspace,
  applyTabIndent,
  applyTextChange,
  applyToggleLineComment,
  computeLineStarts,
  getLineRange,
  offsetToLineCol,
  replaceLineText,
  type EditorSelection,
  type TextChange,
} from "@/lib/editor";

export interface ActivePaneCell {
  side: "left" | "right";
  lineNumber: number;
  rowIndex: number;
}

export interface InlinePaneOverlayProps {
  helpers: VirtualOverlayHelpers;
  activeCell: ActivePaneCell | null;
  leftDoc: string;
  rightDoc: string;
  readOnly: boolean;
  fontSize: number;
  lineHeight: number;
  wordWrap: boolean;
  tabWidth: number;
  grammar?: Grammar;
  layout?: "side-by-side" | "over-under";
  showLineNumbers?: boolean;
  fontFamily?: string;
  focusRequestToken: number;
  pendingColRef: React.MutableRefObject<number | null>;
  onActivateSide: (side: "left" | "right") => void;
  onMoveToLine: (side: "left" | "right", lineNumber: number, preferredCol?: number) => void;
  onCommitEdit: (
    side: "left" | "right",
    nextDoc: string,
    change: TextChange,
    selBefore: EditorSelection,
    selAfter: EditorSelection,
    opts: { coalescable: boolean; nextLineNumber: number; nextCol: number }
  ) => void;
  onUndo: (side: "left" | "right") => void;
  onRedo: (side: "left" | "right") => void;
  onSaveShortcut: (side: "left" | "right") => void;
  onEscape: () => void;
  onCompositionChange?: (composing: boolean) => void;
  onSelectionChange?: (side: "left" | "right", sel: EditorSelection) => void;
  onCaretChange?: (side: "left" | "right", lineNumber: number, column: number, selectionLength: number) => void;
}

const GUTTER_LINE_WIDTH = 48;
/** Center gutter is w-11 (44px) + w-1 divider (4px) = 48px total -> 24px per side. */
const HALF_CENTER_GUTTER = 24;
/** Over-under gutter: line-number column (72px when shown) + copy button column (28px). */
const OVER_UNDER_LINE_GUTTER = 72;
const OVER_UNDER_COPY_GUTTER = 28;

interface SingleSideOverlayProps {
  side: "left" | "right";
  active: boolean;
  cell: ActivePaneCell | null;
  geom: { top: number; height: number } | null;
  doc: string;
  readOnly: boolean;
  fontSize: number;
  lineHeight: number;
  wordWrap: boolean;
  tabWidth: number;
  grammar?: Grammar;
  layout: "side-by-side" | "over-under";
  showLineNumbers: boolean;
  fontFamily: string;
  focusRequestToken: number;
  pendingColRef: React.MutableRefObject<number | null>;
  onActivateSide: (side: "left" | "right") => void;
  onMoveToLine: (side: "left" | "right", lineNumber: number, preferredCol?: number) => void;
  onCommitEdit: InlinePaneOverlayProps["onCommitEdit"];
  onUndo: (side: "left" | "right") => void;
  onRedo: (side: "left" | "right") => void;
  onSaveShortcut: (side: "left" | "right") => void;
  onEscape: () => void;
  onCompositionChange?: (composing: boolean) => void;
  onSelectionChange?: (side: "left" | "right", sel: EditorSelection) => void;
  onCaretChange?: InlinePaneOverlayProps["onCaretChange"];
}

function SingleSideOverlay({
  side,
  active,
  cell,
  geom,
  doc,
  readOnly,
  fontSize,
  lineHeight,
  wordWrap,
  tabWidth,
  grammar,
  layout,
  showLineNumbers,
  fontFamily,
  focusRequestToken,
  pendingColRef,
  onActivateSide,
  onMoveToLine,
  onCommitEdit,
  onUndo,
  onRedo,
  onSaveShortcut,
  onEscape,
  onCompositionChange,
  onSelectionChange,
  onCaretChange,
}: SingleSideOverlayProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const [composingDraft, setComposingDraft] = useState<string | null>(null);
  const preComposeRef = useRef<{ lineNumber: number; col: number } | null>(null);
  const lastFocusTokenRef = useRef(0);

  const lineNumber = active && cell ? cell.lineNumber : 1;
  // Cache `{ from, to }` for the active line so single-line typing on a 100k-line doc
  // stays O(1) instead of rescanning the full document on every keystroke.
  const cachedRangeRef = useRef<{
    doc: string;
    lineNumber: number;
    from: number;
    to: number;
    totalLines: number;
  } | null>(null);

  const activeRange = useMemo(() => {
    if (!active) return null;
    const cached = cachedRangeRef.current;
    if (cached && cached.doc === doc && cached.lineNumber === lineNumber) {
      return cached;
    }
    const starts = computeLineStarts(doc);
    const { from, to } = getLineRange(doc, starts, lineNumber);
    const next = { doc, lineNumber, from, to, totalLines: starts.length };
    cachedRangeRef.current = next;
    return next;
  }, [active, doc, lineNumber]);

  const lineText = activeRange ? doc.slice(activeRange.from, activeRange.to) : "";
  const displayValue = composingDraft !== null ? composingDraft : lineText;

  // Focus & apply pending caret column when requested (e.g. clicking a row, Enter, Undo, ArrowUp/Down).
  useLayoutEffect(() => {
    if (!active) return;
    const el = textareaRef.current;
    if (!el) return;
    if (focusRequestToken !== lastFocusTokenRef.current) {
      lastFocusTokenRef.current = focusRequestToken;
      if (document.activeElement !== el) {
        el.focus({ preventScroll: true });
      }
    }
    if (pendingColRef.current !== null) {
      const col = Math.max(0, Math.min(el.value.length, pendingColRef.current));
      pendingColRef.current = null;
      el.setSelectionRange(col, col);
    }
  }, [active, focusRequestToken, lineNumber, lineText, pendingColRef]);

  // Clear composing draft if active side or line switches externally.
  useEffect(() => {
    if (!active) {
      composingRef.current = false;
      setComposingDraft(null);
      preComposeRef.current = null;
    }
  }, [active, lineNumber]);

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      if (readOnly || !active) return;
      const nextVal = e.currentTarget.value;
      const selPos = e.currentTarget.selectionStart ?? nextVal.length;

      if (composingRef.current) {
        setComposingDraft(nextVal);
        return;
      }

      const range = activeRange;
      if (!range) return;
      const { from, to } = range;
      const oldLine = doc.slice(from, to);
      if (oldLine === nextVal) return;

      const change: TextChange = { from, to, insert: nextVal };
      const nextDoc = applyTextChange(doc, change);

      const selBefore: EditorSelection = {
        anchor: from + Math.min(oldLine.length, selPos),
        head: from + Math.min(oldLine.length, selPos),
      };
      const nextOffset = from + selPos;
      const selAfter: EditorSelection = { anchor: nextOffset, head: nextOffset };

      let nextLineNumber = lineNumber;
      let nextCol = selPos;
      if (!nextVal.includes("\n")) {
        // O(1) cache update for single-line typing (zero full-doc scans on 100k+ line files).
        cachedRangeRef.current = {
          doc: nextDoc,
          lineNumber,
          from,
          to: from + nextVal.length,
          totalLines: range.totalLines,
        };
      } else {
        const nextStarts = computeLineStarts(nextDoc);
        const lc = offsetToLineCol(nextStarts, nextOffset);
        nextLineNumber = lc.line;
        nextCol = lc.col;
        const nextRange = getLineRange(nextDoc, nextStarts, nextLineNumber);
        cachedRangeRef.current = {
          doc: nextDoc,
          lineNumber: nextLineNumber,
          from: nextRange.from,
          to: nextRange.to,
          totalLines: nextStarts.length,
        };
      }

      const isSingleChar =
        !nextVal.includes("\n") && Math.abs(nextVal.length - oldLine.length) === 1;
      onCommitEdit(side, nextDoc, change, selBefore, selAfter, {
        coalescable: isSingleChar,
        nextLineNumber,
        nextCol,
      });
    },
    [readOnly, active, activeRange, doc, lineNumber, side, onCommitEdit]
  );

  const handleCompositionStart = useCallback(
    (e: React.CompositionEvent<HTMLTextAreaElement>) => {
      composingRef.current = true;
      setComposingDraft(e.currentTarget.value);
      preComposeRef.current = {
        lineNumber,
        col: e.currentTarget.selectionStart ?? 0,
      };
      onCompositionChange?.(true);
    },
    [lineNumber, onCompositionChange]
  );

  const handleCompositionEnd = useCallback(
    (e: React.CompositionEvent<HTMLTextAreaElement>) => {
      composingRef.current = false;
      const finalVal = e.currentTarget.value;
      const selPos = e.currentTarget.selectionStart ?? finalVal.length;
      const pre = preComposeRef.current;
      preComposeRef.current = null;
      setComposingDraft(null);
      onCompositionChange?.(false);

      if (readOnly || !active) return;
      const targetLine = pre?.lineNumber ?? lineNumber;
      const curStarts = computeLineStarts(doc);
      const { from } = getLineRange(doc, curStarts, targetLine);
      const res = replaceLineText(doc, targetLine, finalVal, curStarts);
      if (!res) return;

      const beforeCol = pre?.col ?? selPos;
      const selBefore: EditorSelection = { anchor: from + beforeCol, head: from + beforeCol };
      const nextOffset = from + selPos;
      const selAfter: EditorSelection = { anchor: nextOffset, head: nextOffset };
      const lc = finalVal.includes("\n")
        ? offsetToLineCol(computeLineStarts(res.doc), nextOffset)
        : { line: targetLine, col: selPos };

      onCommitEdit(side, res.doc, res.change, selBefore, selAfter, {
        coalescable: false,
        nextLineNumber: lc.line,
        nextCol: lc.col,
      });
    },
    [readOnly, active, doc, lineNumber, side, onCommitEdit, onCompositionChange]
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // Preserve Alt+Arrow diff navigation & Back/Forward shortcuts.
      if (e.altKey) return;

      if (e.key === "Escape") {
        e.preventDefault();
        e.currentTarget.blur();
        onEscape();
        return;
      }

      const mod = e.metaKey || e.ctrlKey;
      const lower = e.key.toLowerCase();

      if (mod && lower === "s") {
        e.preventDefault();
        onSaveShortcut(side);
        return;
      }

      if (mod && lower === "z") {
        e.preventDefault();
        if (e.shiftKey) onRedo(side);
        else onUndo(side);
        return;
      }

      if (mod && lower === "y" && !e.shiftKey) {
        e.preventDefault();
        onRedo(side);
        return;
      }

      if (!active) return;

      const el = e.currentTarget;
      const curStarts = computeLineStarts(doc);
      const totalLines = curStarts.length;

      if (!mod && e.key === "ArrowUp") {
        if (lineNumber > 1) {
          e.preventDefault();
          onMoveToLine(side, lineNumber - 1, el.selectionStart ?? 0);
        }
        return;
      }

      if (!mod && e.key === "ArrowDown") {
        if (lineNumber < totalLines) {
          e.preventDefault();
          onMoveToLine(side, lineNumber + 1, el.selectionStart ?? 0);
        }
        return;
      }

      if (readOnly || composingRef.current) return;

      const { from, to } = getLineRange(doc, curStarts, lineNumber);
      const selStart = el.selectionStart ?? 0;
      const selEnd = el.selectionEnd ?? selStart;
      const docSel: EditorSelection = {
        anchor: from + selStart,
        head: from + selEnd,
      };

      if (mod && e.key === "/") {
        const res = applyToggleLineComment(doc, docSel, grammar);
        if (res) {
          e.preventDefault();
          const lc = offsetToLineCol(computeLineStarts(res.doc), res.selection.head);
          onCommitEdit(side, res.doc, res.change, docSel, res.selection, {
            coalescable: false,
            nextLineNumber: lc.line,
            nextCol: lc.col,
          });
        }
        return;
      }

      if (e.key === "Tab") {
        e.preventDefault();
        const res = applyTabIndent(doc, docSel, tabWidth, e.shiftKey);
        if (res) {
          const lc = offsetToLineCol(computeLineStarts(res.doc), res.selection.head);
          onCommitEdit(side, res.doc, res.change, docSel, res.selection, {
            coalescable: false,
            nextLineNumber: lc.line,
            nextCol: lc.col,
          });
        }
        return;
      }

      if (e.key === "Enter" && !mod) {
        e.preventDefault();
        const res = applyAutoIndentEnter(doc, docSel, tabWidth, grammar);
        const lc = offsetToLineCol(computeLineStarts(res.doc), res.selection.head);
        onCommitEdit(side, res.doc, res.change, docSel, res.selection, {
          coalescable: false,
          nextLineNumber: lc.line,
          nextCol: lc.col,
        });
        return;
      }

      if (e.key === "Backspace" && !mod) {
        const smart = applySmartBackspace(doc, docSel, tabWidth);
        if (smart) {
          e.preventDefault();
          const lc = offsetToLineCol(computeLineStarts(smart.doc), smart.selection.head);
          onCommitEdit(side, smart.doc, smart.change, docSel, smart.selection, {
            coalescable: false,
            nextLineNumber: lc.line,
            nextCol: lc.col,
          });
          return;
        }
        if (selStart === 0 && selEnd === 0 && lineNumber > 1 && from > 0) {
          e.preventDefault();
          const change: TextChange = { from: from - 1, to: from, insert: "" };
          const nextDoc = applyTextChange(doc, change);
          const nextSel: EditorSelection = { anchor: from - 1, head: from - 1 };
          const lc = offsetToLineCol(computeLineStarts(nextDoc), from - 1);
          onCommitEdit(side, nextDoc, change, docSel, nextSel, {
            coalescable: false,
            nextLineNumber: lc.line,
            nextCol: lc.col,
          });
          return;
        }
      }

      if (e.key === "Delete" && !mod) {
        if (selStart === selEnd && from + selEnd === to && lineNumber < totalLines && to < doc.length) {
          e.preventDefault();
          const delEnd = doc.charCodeAt(to) === 13 && doc.charCodeAt(to + 1) === 10 ? to + 2 : to + 1;
          const change: TextChange = { from: to, to: delEnd, insert: "" };
          const nextDoc = applyTextChange(doc, change);
          const nextSel: EditorSelection = { anchor: to, head: to };
          onCommitEdit(side, nextDoc, change, docSel, nextSel, {
            coalescable: false,
            nextLineNumber: lineNumber,
            nextCol: selStart,
          });
        }
      }
    },
    [
      active,
      doc,
      lineNumber,
      readOnly,
      tabWidth,
      grammar,
      side,
      onEscape,
      onSaveShortcut,
      onUndo,
      onRedo,
      onMoveToLine,
      onCommitEdit,
    ]
  );

  const emitSelection = useCallback(() => {
    if (!active || !activeRange || !onSelectionChange) return;
    const el = textareaRef.current;
    if (!el) return;
    const s = el.selectionStart ?? 0;
    const e = el.selectionEnd ?? s;
    const from = activeRange.from;
    onSelectionChange(
      side,
      el.selectionDirection === "backward"
        ? { anchor: from + e, head: from + s }
        : { anchor: from + s, head: from + e }
    );
  }, [active, activeRange, onSelectionChange, side]);

  const visible = active && geom !== null;
  const gutterW = showLineNumbers ? GUTTER_LINE_WIDTH : 0;
  const overUnderLeft = (showLineNumbers ? OVER_UNDER_LINE_GUTTER : 0) + OVER_UNDER_COPY_GUTTER;
  const horizontalStyle: React.CSSProperties =
    layout === "over-under"
      ? {
          left: overUnderLeft,
          right: 0,
        }
      : side === "left"
        ? {
            left: gutterW,
            width: `calc(50% - ${HALF_CENTER_GUTTER + gutterW}px)`,
          }
        : {
            left: `calc(50% + ${HALF_CENTER_GUTTER + gutterW}px)`,
            right: 0,
          };

  const verticalStyle: React.CSSProperties =
    visible && geom
      ? layout === "over-under"
        ? {
            top: side === "left" ? geom.top : geom.top + Math.floor(geom.height / 2),
            height: Math.floor(geom.height / 2),
          }
        : {
            top: geom.top,
            height: geom.height,
          }
      : {};

  const reportCaret = (el: HTMLTextAreaElement) => {
    if (!active || !onCaretChange) return;
    const s = el.selectionStart ?? 0;
    const e = el.selectionEnd ?? s;
    onCaretChange(side, lineNumber, s + 1, Math.abs(e - s));
  };

  return (
    <textarea
      ref={textareaRef}
      role="textbox"
      data-testid={`editor-${side}`}
      data-editor-side={side}
      data-editing-line={visible ? lineNumber : undefined}
      aria-label={side === "left" ? "Left pane editor" : "Right pane editor"}
      aria-multiline="true"
      aria-readonly={readOnly}
      readOnly={readOnly}
      spellCheck={false}
      autoCapitalize="off"
      autoComplete="off"
      autoCorrect="off"
      value={displayValue}
      onFocus={(e) => {
        if (!active) onActivateSide(side);
        else reportCaret(e.currentTarget);
      }}
      onSelect={(e) => {
        reportCaret(e.currentTarget);
        emitSelection();
      }}
      onKeyUp={(e) => {
        reportCaret(e.currentTarget);
        emitSelection();
      }}
      onClick={(e) => reportCaret(e.currentTarget)}
      onMouseUp={emitSelection}
      onChange={handleChange}
      onKeyDown={handleKeyDown}
      onCompositionStart={handleCompositionStart}
      onCompositionEnd={handleCompositionEnd}
      className={clsx(
        "absolute z-10 resize-none border-0 px-2 text-bc-text outline-none overflow-hidden",
        wordWrap ? "whitespace-pre-wrap break-all" : "whitespace-pre",
        visible
          ? "bg-bc-bg ring-1 ring-inset ring-bc-blue/70 opacity-100 pointer-events-auto"
          : "opacity-0 pointer-events-none"
      )}
      style={
        visible && geom
          ? {
              ...horizontalStyle,
              ...verticalStyle,
              fontSize,
              lineHeight: `${lineHeight}px`,
              fontFamily,
              tabSize: tabWidth,
            }
          : {
              top: 0,
              left: side === "left" ? 0 : "50%",
              width: 1,
              height: 1,
            }
      }
    />
  );
}

/**
 * Renders one persistent `<textarea>` per pane inside `VirtualRows`'s scroll spacer.
 * Because these elements are siblings of the virtualized rows, diff updates that change
 * row keys never unmount the editor or reset cursor/selection/IME/undo state.
 */
export function InlinePaneOverlay({
  helpers,
  activeCell,
  leftDoc,
  rightDoc,
  readOnly,
  fontSize,
  lineHeight,
  wordWrap,
  tabWidth,
  grammar,
  layout = "side-by-side",
  showLineNumbers = true,
  fontFamily = "var(--font-mono)",
  focusRequestToken,
  pendingColRef,
  onActivateSide,
  onMoveToLine,
  onCommitEdit,
  onUndo,
  onRedo,
  onSaveShortcut,
  onEscape,
  onCompositionChange,
  onSelectionChange,
  onCaretChange,
}: InlinePaneOverlayProps) {
  const leftActive = activeCell?.side === "left";
  const rightActive = activeCell?.side === "right";
  const leftGeom = leftActive && activeCell ? helpers.getRowGeometry(activeCell.rowIndex) : null;
  const rightGeom = rightActive && activeCell ? helpers.getRowGeometry(activeCell.rowIndex) : null;

  return (
    <>
      <SingleSideOverlay
        side="left"
        active={leftActive}
        cell={leftActive ? activeCell : null}
        geom={leftGeom}
        doc={leftDoc}
        readOnly={readOnly}
        fontSize={fontSize}
        lineHeight={lineHeight}
        wordWrap={wordWrap}
        tabWidth={tabWidth}
        grammar={grammar}
        layout={layout}
        showLineNumbers={showLineNumbers}
        fontFamily={fontFamily}
        focusRequestToken={focusRequestToken}
        pendingColRef={pendingColRef}
        onActivateSide={onActivateSide}
        onMoveToLine={onMoveToLine}
        onCommitEdit={onCommitEdit}
        onUndo={onUndo}
        onRedo={onRedo}
        onSaveShortcut={onSaveShortcut}
        onEscape={onEscape}
        onCompositionChange={onCompositionChange}
        onSelectionChange={onSelectionChange}
        onCaretChange={onCaretChange}
      />
      <SingleSideOverlay
        side="right"
        active={rightActive}
        cell={rightActive ? activeCell : null}
        geom={rightGeom}
        doc={rightDoc}
        readOnly={readOnly}
        fontSize={fontSize}
        lineHeight={lineHeight}
        wordWrap={wordWrap}
        tabWidth={tabWidth}
        grammar={grammar}
        layout={layout}
        showLineNumbers={showLineNumbers}
        fontFamily={fontFamily}
        focusRequestToken={focusRequestToken}
        pendingColRef={pendingColRef}
        onActivateSide={onActivateSide}
        onMoveToLine={onMoveToLine}
        onCommitEdit={onCommitEdit}
        onUndo={onUndo}
        onRedo={onRedo}
        onSaveShortcut={onSaveShortcut}
        onEscape={onEscape}
        onCompositionChange={onCompositionChange}
        onSelectionChange={onSelectionChange}
        onCaretChange={onCaretChange}
      />
    </>
  );
}
