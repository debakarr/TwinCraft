import { useCallback, useEffect, useRef, useState } from "react";
import type { DiffLine } from "@/types";

export interface OverviewMapProps {
  lines: readonly DiffLine[];
  /** Number of projected rows currently rendered in VirtualRows (used to scale viewport rect). */
  totalRows: number;
  /** Visible start/end row index in the virtualizer. */
  visibleStart: number;
  visibleEnd: number;
  /** Hide map when `lines.length < minLines` (default 200; 0 = always show). */
  minLines?: number;
  showUnimportant?: boolean;
  showMoved?: boolean;
  /** Theme string so canvas repaints when light/dark switches. */
  themeKey?: string;
  /** Called with target original line index (0-based) on click/drag. */
  onJumpToFraction: (fraction: number) => void;
}

const MAP_WIDTH = 16;

// Priority order when multiple diff lines map onto the same vertical pixel:
// 0 = equal (empty), 1 = unimportant, 2 = moved, 3 = inserted, 4 = deleted, 5 = modified.
const KIND_PRIORITY: Record<string, number> = {
  equal: 0,
  unimportant: 1,
  moved: 2,
  inserted: 3,
  deleted: 4,
  modified: 5,
};

/**
 * Pure bucket reducer mapping `lines` onto `pixelHeight` vertical slots.
 * Runs in O(N) with zero allocations beyond a single Uint8Array.
 */
export function buildOverviewBuckets(
  lines: readonly DiffLine[],
  pixelHeight: number,
  showUnimportant: boolean,
  showMoved: boolean
): Uint8Array {
  const h = Math.max(1, Math.floor(pixelHeight));
  const buckets = new Uint8Array(h);
  const n = lines.length;
  if (n === 0) return buckets;

  const scale = h / n;
  for (let i = 0; i < n; i++) {
    const line = lines[i];
    if (line.change_type === "equal") continue;

    let prio: number;
    if (line.moved && showMoved) {
      prio = KIND_PRIORITY.moved;
    } else if (line.unimportant) {
      if (!showUnimportant) continue;
      prio = KIND_PRIORITY.unimportant;
    } else if (line.change_type === "modified") {
      prio = KIND_PRIORITY.modified;
    } else if (line.change_type === "inserted") {
      prio = KIND_PRIORITY.inserted;
    } else {
      prio = KIND_PRIORITY.deleted;
    }

    const y = Math.min(h - 1, Math.floor(i * scale));
    if (prio > buckets[y]) {
      buckets[y] = prio;
    }
  }
  return buckets;
}

/**
 * Narrow canvas diff overview map beside the scrollbar.
 *
 * Redraws the `<canvas>` ONLY when `lines`, display filters, theme, or height change —
 * NEVER on scroll. The viewport indicator is a separate lightweight CSS-positioned element.
 */
export function OverviewMap({
  lines,
  totalRows,
  visibleStart,
  visibleEnd,
  minLines = 200,
  showUnimportant = true,
  showMoved = true,
  themeKey = "light",
  onJumpToFraction,
}: OverviewMapProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const draggingRef = useRef(false);
  const redrawCountRef = useRef(0);
  const [height, setHeight] = useState(0);

  const shouldShow = lines.length > 0 && lines.length >= minLines;

  // Track container height changes only (never tied to scroll).
  useEffect(() => {
    if (!shouldShow) return;
    const el = containerRef.current;
    if (!el) return;
    const sync = () => {
      const nextH = Math.max(0, Math.round(el.clientHeight));
      setHeight((prev) => (prev === nextH ? prev : nextH));
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [shouldShow]);

  // Draw diff density onto canvas ONLY on diff/filter/theme/resize changes.
  useEffect(() => {
    if (!shouldShow || height <= 0) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = typeof window !== "undefined" ? Math.min(2, window.devicePixelRatio || 1) : 1;
    canvas.width = Math.round(MAP_WIDTH * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, MAP_WIDTH, height);

    const isDark =
      themeKey === "dark" ||
      (typeof document !== "undefined" && document.documentElement.classList.contains("dark"));

    const palette: Record<number, string> = isDark
      ? {
          1: "#60a5fa", // unimportant
          2: "#a78bfa", // moved
          3: "#34d399", // inserted
          4: "#818cf8", // deleted
          5: "#f87171", // modified
        }
      : {
          1: "#3b82f6", // unimportant
          2: "#8b5cf6", // moved
          3: "#16a34a", // inserted
          4: "#6366f1", // deleted
          5: "#ef4444", // modified
        };

    const buckets = buildOverviewBuckets(lines, height, showUnimportant, showMoved);
    // Batch contiguous vertical runs of the same bucket value to minimize fillRect calls.
    let y = 0;
    while (y < height) {
      const code = buckets[y];
      if (code === 0) {
        y++;
        continue;
      }
      let end = y + 1;
      while (end < height && buckets[end] === code) end++;
      ctx.fillStyle = palette[code] ?? palette[5];
      ctx.fillRect(2, y, MAP_WIDTH - 4, Math.max(2, end - y));
      y = end;
    }

    redrawCountRef.current += 1;
    canvas.dataset.redrawCount = String(redrawCountRef.current);
  }, [shouldShow, height, lines, showUnimportant, showMoved, themeKey]);

  const jumpFromClientY = useCallback(
    (clientY: number) => {
      const el = containerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0) return;
      const frac = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
      onJumpToFraction(frac);
    },
    [onJumpToFraction]
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      draggingRef.current = true;
      e.currentTarget.setPointerCapture?.(e.pointerId);
      jumpFromClientY(e.clientY);
    },
    [jumpFromClientY]
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!draggingRef.current) return;
      jumpFromClientY(e.clientY);
    },
    [jumpFromClientY]
  );

  const handlePointerUp = useCallback(() => {
    draggingRef.current = false;
  }, []);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const denom = Math.max(1, totalRows);
      const curFrac = visibleStart / denom;
      if (e.key === "ArrowDown" || e.key === "PageDown") {
        e.preventDefault();
        onJumpToFraction(Math.min(1, curFrac + (e.key === "PageDown" ? 0.1 : 0.02)));
      } else if (e.key === "ArrowUp" || e.key === "PageUp") {
        e.preventDefault();
        onJumpToFraction(Math.max(0, curFrac - (e.key === "PageUp" ? 0.1 : 0.02)));
      } else if (e.key === "Home") {
        e.preventDefault();
        onJumpToFraction(0);
      } else if (e.key === "End") {
        e.preventDefault();
        onJumpToFraction(1);
      }
    },
    [totalRows, visibleStart, onJumpToFraction]
  );

  if (!shouldShow) return null;

  const denom = Math.max(1, totalRows);
  const startFrac = Math.max(0, Math.min(1, visibleStart / denom));
  const spanFrac = Math.max(0.02, Math.min(1 - startFrac, Math.max(1, visibleEnd - visibleStart) / denom));
  const indicatorTop = Math.round(startFrac * height);
  const indicatorHeight = Math.max(12, Math.round(spanFrac * height));

  return (
    <div
      ref={containerRef}
      role="slider"
      tabIndex={0}
      aria-label="Diff overview map"
      aria-orientation="vertical"
      aria-valuemin={1}
      aria-valuemax={Math.max(1, totalRows)}
      aria-valuenow={Math.min(Math.max(1, totalRows), visibleStart + 1)}
      data-testid="overview-map"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onKeyDown={handleKeyDown}
      title="Overview map — click or drag to jump"
      className="relative shrink-0 h-full select-none cursor-pointer border-l border-tc-border bg-tc-panel/70"
      style={{ width: MAP_WIDTH }}
    >
      <canvas
        ref={canvasRef}
        data-testid="overview-map-canvas"
        className="block w-full h-full pointer-events-none"
        style={{ width: MAP_WIDTH, height: "100%" }}
      />
      {height > 0 && (
        <div
          data-testid="overview-map-viewport"
          className="pointer-events-none absolute left-0 right-0 border-y border-tc-blue bg-tc-blue/20"
          style={{
            transform: `translate3d(0, ${indicatorTop}px, 0)`,
            top: 0,
            height: Math.min(height - indicatorTop, indicatorHeight),
          }}
        />
      )}
    </div>
  );
}
