import { clsx } from "clsx";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  applyRubberBand,
  clamp,
  computeSplitterDelta,
  snapSplitRatio,
  SPLIT_SNAP_POINTS,
  stepSplitterValue,
} from "@/lib/layout";

export interface SplitterProps {
  orientation: "vertical" | "horizontal";
  /** Current value: ratio (0..1) or pixels depending on `unit`. */
  value: number;
  unit: "ratio" | "px";
  min: number;
  max: number;
  /** Value restored on double-click or Enter. Defaults to midpoint or `onReset`. */
  defaultValue?: number;
  /** Container element measured during drag when `unit === "ratio"`. */
  containerRef?: React.RefObject<HTMLElement | null>;
  /** Explicit container pixel dimension along the drag axis (optional override). */
  containerSize?: number;
  /** Fixed chrome pixels excluded from ratio calculations (e.g. a 44 px center gutter). */
  fixedChromePx?: number;
  /** Snap points for `unit === "ratio"` (default 25/50/75%). Ignored for `unit === "px"`. */
  snapPoints?: readonly number[];
  onChange: (value: number) => void;
  onCommit?: (value: number) => void;
  onReset?: () => void;
  /** Accessible name (localized). */
  label: string;
  /** ID of the primary region controlled by this splitter (`aria-controls`). */
  controlsId?: string;
  /** Invert pointer & arrow-key direction (e.g. RTL or right/bottom-anchored panels). */
  inverted?: boolean;
  className?: string;
  style?: React.CSSProperties;
  testId?: string;
}

function toAriaNumber(value: number, unit: "ratio" | "px"): number {
  return unit === "ratio" ? Math.round(value * 100) : Math.round(value);
}

function toAriaText(value: number, unit: "ratio" | "px"): string {
  return unit === "ratio" ? `${Math.round(value * 100)}%` : `${Math.round(value)} px`;
}

function isElementRtl(el: HTMLElement | null): boolean {
  if (!el || typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
    return false;
  }
  return window.getComputedStyle(el).direction === "rtl";
}

/**
 * Accessible resizable splitter primitive:
 * - Pointer capture drag batched through `requestAnimationFrame`
 * - Rubber-band resistance past `[min, max]`, strictly clamped on release
 * - Ratio snap detents at 25/50/75% (hold `Alt` to disable; never snaps pixel panels)
 * - Keyboard: Arrows (8 px / 1%), Shift+Arrows (32 px / 5%), Home/End (min/max), Enter (reset)
 * - Double-click resets to default
 * - Full separator ARIA (`role="separator"`, orientation, valuenow/min/max/text, controls)
 * - 1 px hairline at rest expanding to 3 px accent on hover/focus/drag inside a 12 px hit zone
 */
export function Splitter({
  orientation,
  value,
  unit,
  min,
  max,
  defaultValue,
  containerRef,
  containerSize,
  fixedChromePx = 0,
  snapPoints = SPLIT_SNAP_POINTS,
  onChange,
  onCommit,
  onReset,
  label,
  controlsId,
  inverted,
  className,
  style,
  testId,
}: SplitterProps) {
  const elRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const [snapped, setSnapped] = useState(false);

  const liveValueRef = useRef(value);
  liveValueRef.current = value;

  const dragRef = useRef<{
    pointerId: number;
    startClient: number;
    startValue: number;
    axisSize: number;
    effectiveInverted: boolean;
    pendingClient: number | null;
    pendingAlt: boolean;
    rafId: number | null;
    lastClamped: number;
    prevBodyCursor: string;
    prevBodyUserSelect: string;
  } | null>(null);

  const resolveEffectiveInverted = useCallback((): boolean => {
    const rtl = orientation === "vertical" && isElementRtl(elRef.current);
    const base = Boolean(inverted);
    return rtl ? !base : base;
  }, [inverted, orientation]);

  const resolveAxisSize = useCallback((): number => {
    if (typeof containerSize === "number" && containerSize > 0) return containerSize;
    const target = containerRef?.current ?? elRef.current?.parentElement;
    if (!target) return 1000;
    return orientation === "vertical" ? target.clientWidth : target.clientHeight;
  }, [containerRef, containerSize, orientation]);

  const restoreBodyStyles = useCallback((prevCursor: string, prevUserSelect: string) => {
    if (typeof document === "undefined") return;
    document.body.style.cursor = prevCursor;
    document.body.style.userSelect = prevUserSelect;
  }, []);

  useEffect(() => {
    return () => {
      const drag = dragRef.current;
      if (drag) {
        if (drag.rafId !== null) cancelAnimationFrame(drag.rafId);
        restoreBodyStyles(drag.prevBodyCursor, drag.prevBodyUserSelect);
        dragRef.current = null;
      }
    };
  }, [restoreBodyStyles]);

  const updateAriaDirect = useCallback(
    (nextVal: number) => {
      const node = elRef.current;
      if (!node) return;
      node.setAttribute("aria-valuenow", String(toAriaNumber(nextVal, unit)));
      node.setAttribute("aria-valuetext", toAriaText(nextVal, unit));
    },
    [unit]
  );

  const handleReset = useCallback(() => {
    if (onReset) {
      onReset();
      return;
    }
    const target = clamp(
      defaultValue ?? (unit === "ratio" ? 0.5 : Math.round((min + max) / 2)),
      min,
      max
    );
    liveValueRef.current = target;
    updateAriaDirect(target);
    onChange(target);
    onCommit?.(target);
  }, [defaultValue, max, min, onChange, onCommit, onReset, unit, updateAriaDirect]);

  const flushDragFrame = useCallback(() => {
    const drag = dragRef.current;
    if (!drag) return;
    drag.rafId = null;
    if (drag.pendingClient === null) return;

    const deltaPx = drag.pendingClient - drag.startClient;
    const delta = computeSplitterDelta(
      deltaPx,
      unit,
      drag.axisSize,
      drag.effectiveInverted,
      fixedChromePx
    );
    const raw = drag.startValue + delta;

    let candidate = raw;
    let isSnapped = false;
    if (unit === "ratio") {
      const snapRes = snapSplitRatio(raw, snapPoints, undefined, drag.pendingAlt);
      candidate = snapRes.value;
      isSnapped = snapRes.snappedTo !== null;
    }

    const clamped = clamp(candidate, min, max);
    const visual = applyRubberBand(candidate, min, max);
    drag.lastClamped = clamped;
    liveValueRef.current = clamped;
    setSnapped((prev) => (prev === isSnapped ? prev : isSnapped));
    updateAriaDirect(clamped);
    onChange(visual);
  }, [fixedChromePx, max, min, onChange, snapPoints, unit, updateAriaDirect]);

  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();

      const el = e.currentTarget;
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic test events may not support pointer capture.
      }

      const prevBodyCursor = typeof document !== "undefined" ? document.body.style.cursor : "";
      const prevBodyUserSelect =
        typeof document !== "undefined" ? document.body.style.userSelect : "";
      if (typeof document !== "undefined") {
        document.body.style.cursor = orientation === "vertical" ? "col-resize" : "row-resize";
        document.body.style.userSelect = "none";
      }

      dragRef.current = {
        pointerId: e.pointerId,
        startClient: orientation === "vertical" ? e.clientX : e.clientY,
        startValue: liveValueRef.current,
        axisSize: resolveAxisSize(),
        effectiveInverted: resolveEffectiveInverted(),
        pendingClient: null,
        pendingAlt: e.altKey,
        rafId: null,
        lastClamped: liveValueRef.current,
        prevBodyCursor,
        prevBodyUserSelect,
      };
      setDragging(true);
    },
    [orientation, resolveAxisSize, resolveEffectiveInverted]
  );

  const onPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      drag.pendingClient = orientation === "vertical" ? e.clientX : e.clientY;
      drag.pendingAlt = e.altKey;
      if (drag.rafId === null) {
        drag.rafId = requestAnimationFrame(flushDragFrame);
      }
    },
    [flushDragFrame, orientation]
  );

  const finishDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;

      if (drag.rafId !== null) {
        cancelAnimationFrame(drag.rafId);
        drag.rafId = null;
      }

      // Apply final pointer position synchronously so quick drags never drop the tail.
      const finalClient = orientation === "vertical" ? e.clientX : e.clientY;
      const deltaPx = finalClient - drag.startClient;
      const delta = computeSplitterDelta(
        deltaPx,
        unit,
        drag.axisSize,
        drag.effectiveInverted,
        fixedChromePx
      );
      let candidate = drag.startValue + delta;
      if (unit === "ratio") {
        candidate = snapSplitRatio(candidate, snapPoints, undefined, e.altKey).value;
      }
      const finalValue = clamp(candidate, min, max);
      const roundedFinal =
        unit === "ratio" ? Math.round(finalValue * 10000) / 10000 : Math.round(finalValue);

      try {
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore release errors.
      }

      restoreBodyStyles(drag.prevBodyCursor, drag.prevBodyUserSelect);
      dragRef.current = null;
      liveValueRef.current = roundedFinal;
      setDragging(false);
      setSnapped(false);
      updateAriaDirect(roundedFinal);
      onChange(roundedFinal);
      onCommit?.(roundedFinal);
    },
    [
      fixedChromePx,
      max,
      min,
      onChange,
      onCommit,
      orientation,
      restoreBodyStyles,
      snapPoints,
      unit,
      updateAriaDirect,
    ]
  );

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const effectiveInverted = resolveEffectiveInverted();
      let next: number | null = null;

      if (orientation === "vertical") {
        if (e.key === "ArrowLeft") {
          next = stepSplitterValue(liveValueRef.current, -1, {
            unit,
            min,
            max,
            shiftKey: e.shiftKey,
            inverted: effectiveInverted,
          });
        } else if (e.key === "ArrowRight") {
          next = stepSplitterValue(liveValueRef.current, 1, {
            unit,
            min,
            max,
            shiftKey: e.shiftKey,
            inverted: effectiveInverted,
          });
        }
      } else {
        if (e.key === "ArrowUp") {
          next = stepSplitterValue(liveValueRef.current, -1, {
            unit,
            min,
            max,
            shiftKey: e.shiftKey,
            inverted: effectiveInverted,
          });
        } else if (e.key === "ArrowDown") {
          next = stepSplitterValue(liveValueRef.current, 1, {
            unit,
            min,
            max,
            shiftKey: e.shiftKey,
            inverted: effectiveInverted,
          });
        }
      }

      if (next !== null) {
        e.preventDefault();
        liveValueRef.current = next;
        updateAriaDirect(next);
        onChange(next);
        onCommit?.(next);
        return;
      }

      if (e.key === "Home") {
        e.preventDefault();
        liveValueRef.current = min;
        updateAriaDirect(min);
        onChange(min);
        onCommit?.(min);
        return;
      }

      if (e.key === "End") {
        e.preventDefault();
        liveValueRef.current = max;
        updateAriaDirect(max);
        onChange(max);
        onCommit?.(max);
        return;
      }

      if (e.key === "Enter") {
        e.preventDefault();
        handleReset();
      }
    },
    [
      handleReset,
      max,
      min,
      onChange,
      onCommit,
      orientation,
      resolveEffectiveInverted,
      unit,
      updateAriaDirect,
    ]
  );

  const isVertical = orientation === "vertical";

  return (
    <div
      ref={elRef}
      role="separator"
      tabIndex={0}
      aria-orientation={orientation}
      aria-label={label}
      aria-controls={controlsId}
      aria-valuemin={toAriaNumber(min, unit)}
      aria-valuemax={toAriaNumber(max, unit)}
      aria-valuenow={toAriaNumber(value, unit)}
      aria-valuetext={toAriaText(value, unit)}
      data-testid={testId ?? `splitter-${orientation}`}
      data-orientation={orientation}
      data-dragging={dragging ? "true" : undefined}
      data-snapped={snapped ? "true" : undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onKeyDown={onKeyDown}
      onDoubleClick={(e) => {
        e.preventDefault();
        handleReset();
      }}
      style={style}
      className={clsx(
        "group relative shrink-0 select-none touch-none focus-visible:outline-2 focus-visible:outline-bc-blue focus-visible:outline-offset-0",
        isVertical
          ? "w-px cursor-col-resize bg-bc-border"
          : "h-px cursor-row-resize bg-bc-border",
        className
      )}
    >
      {/* 12 px invisible hit zone so the 1 px divider is effortless to grab */}
      <span
        aria-hidden="true"
        className={clsx(
          "absolute z-10",
          isVertical ? "inset-y-0 -left-[5px] w-[11px]" : "inset-x-0 -top-[5px] h-[11px]"
        )}
      />
      {/* 3 px visual accent bar on hover, focus, or active drag */}
      <span
        aria-hidden="true"
        className={clsx(
          "pointer-events-none absolute z-10 transition-colors",
          isVertical ? "inset-y-0 -left-px w-[3px]" : "inset-x-0 -top-px h-[3px]",
          dragging
            ? "bg-bc-blue"
            : "bg-transparent group-hover:bg-bc-blue/70 group-focus-visible:bg-bc-blue"
        )}
      />
    </div>
  );
}
