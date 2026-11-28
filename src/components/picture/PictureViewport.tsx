import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import {
  centerOn,
  effectiveState,
  viewMatrix,
  viewToImage,
  zoomAt,
  type Size,
  type ViewState,
} from "@/lib/picture/viewport";
import type { PictureTransform } from "@/lib/picture/types";

export interface PictureViewportHandle {
  zoomBy(factor: number): void;
  zoomTo(zoom: number): void;
  fit(): void;
  actualSize(): void;
  centerOn(x: number, y: number): void;
}

interface Props {
  label: string;
  testId: string;
  /** Image-space (union) size. */
  image: Size;
  state: ViewState;
  transform: PictureTransform;
  /** Draw in image space; the viewport already applied the view matrix. */
  draw: (ctx: CanvasRenderingContext2D, zoom: number) => void;
  /** Paint a checkerboard behind the image rectangle (alpha visibility). */
  checker?: boolean;
  onChange: (s: ViewState) => void;
  onHover: (p: { x: number; y: number } | null) => void;
  /** Bumped by the parent whenever drawn content changed. */
  version: number;
}

const PAN_STEP = 40;

function checkerPattern(ctx: CanvasRenderingContext2D): CanvasPattern | null {
  const tile = document.createElement("canvas");
  tile.width = 16;
  tile.height = 16;
  const t = tile.getContext("2d");
  if (!t) return null;
  t.fillStyle = "#d1d5db";
  t.fillRect(0, 0, 16, 16);
  t.fillStyle = "#f3f4f6";
  t.fillRect(0, 0, 8, 8);
  t.fillRect(8, 8, 8, 8);
  return ctx.createPattern(tile, "repeat");
}

export const PictureViewport = forwardRef<PictureViewportHandle, Props>(function PictureViewport(
  { label, testId, image, state, transform, draw, checker, onChange, onHover, version },
  ref
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const checkerRef = useRef<{ ctx: CanvasRenderingContext2D; pattern: CanvasPattern | null } | null>(null);
  const drawRef = useRef(draw);
  drawRef.current = draw;
  const [size, setSize] = useState<Size>({ w: 0, h: 0 });
  const dragRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const latest = useRef({ state, image, size, transform, onChange });
  latest.current = { state, image, size, transform, onChange };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = () => setSize({ w: host.clientWidth, h: host.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(host);
    return () => ro.disconnect();
  }, []);

  // Redraw on any visual change (one frame, DPR-aware).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || size.w === 0 || size.h === 0) return;
    const raf = requestAnimationFrame(() => {
      const dpr = window.devicePixelRatio || 1;
      const pw = Math.round(size.w * dpr);
      const ph = Math.round(size.h * dpr);
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, pw, ph);
      if (image.w <= 0 || image.h <= 0) return;
      const m = viewMatrix(state, image, size, transform);
      const zoom = effectiveState(state, image, size, transform).zoom;
      ctx.setTransform(dpr * m[0], dpr * m[1], dpr * m[2], dpr * m[3], dpr * m[4], dpr * m[5]);
      if (checker) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, image.w, image.h);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clip();
        if (!checkerRef.current || checkerRef.current.ctx !== ctx) {
          checkerRef.current = { ctx, pattern: checkerPattern(ctx) };
        }
        const pat = checkerRef.current.pattern;
        if (pat) {
          ctx.fillStyle = pat;
          ctx.fillRect(0, 0, size.w, size.h);
        }
        ctx.restore();
      }
      ctx.imageSmoothingEnabled = zoom < 1;
      ctx.imageSmoothingQuality = "medium";
      drawRef.current(ctx, zoom);
    });
    return () => cancelAnimationFrame(raf);
  }, [state, image, size, transform, checker, version]);

  const apply = useCallback((fn: (l: typeof latest.current) => ViewState) => {
    const l = latest.current;
    l.onChange(fn(l));
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      zoomBy: (f) =>
        apply((l) => zoomAt(l.state, f, l.size.w / 2, l.size.h / 2, l.image, l.size, l.transform)),
      zoomTo: (targetZoom) =>
        apply((l) => {
          const cur = effectiveState(l.state, l.image, l.size, l.transform);
          return zoomAt(l.state, targetZoom / cur.zoom, l.size.w / 2, l.size.h / 2, l.image, l.size, l.transform);
        }),
      fit: () => apply(() => ({ fit: true, zoom: 1, panX: 0, panY: 0 })),
      actualSize: () => apply(() => ({ fit: false, zoom: 1, panX: 0, panY: 0 })),
      centerOn: (x, y) => apply((l) => centerOn(l.state, x, y, l.image, l.size, l.transform)),
    }),
    [apply]
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));
      apply((l) => zoomAt(l.state, factor, e.clientX - rect.left, e.clientY - rect.top, l.image, l.size, l.transform));
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [apply]);

  const toImage = (e: React.PointerEvent) => {
    const rect = canvasRef.current!.getBoundingClientRect();
    const l = latest.current;
    return viewToImage(viewMatrix(l.state, l.image, l.size, l.transform), e.clientX - rect.left, e.clientY - rect.top);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const pan = (dx: number, dy: number) =>
      apply((l) => {
        const s = effectiveState(l.state, l.image, l.size, l.transform);
        return { ...s, panX: s.panX + dx, panY: s.panY + dy };
      });
    const l = latest.current;
    const zoomCenter = (f: number) =>
      apply(() => zoomAt(l.state, f, l.size.w / 2, l.size.h / 2, l.image, l.size, l.transform));
    switch (e.key) {
      case "ArrowLeft": pan(PAN_STEP, 0); break;
      case "ArrowRight": pan(-PAN_STEP, 0); break;
      case "ArrowUp": pan(0, PAN_STEP); break;
      case "ArrowDown": pan(0, -PAN_STEP); break;
      case "+": case "=": zoomCenter(1.25); break;
      case "-": case "_": zoomCenter(0.8); break;
      case "0": apply(() => ({ fit: true, zoom: 1, panX: 0, panY: 0 })); break;
      case "1": apply(() => ({ fit: false, zoom: 1, panX: 0, panY: 0 })); break;
      case " ": break;
      default: return;
    }
    e.preventDefault();
  };

  return (
    <div
      ref={hostRef}
      className="relative h-full min-h-0 min-w-0 flex-1 overflow-hidden bg-dv-bg outline-none focus-visible:ring-2 focus-visible:ring-dv-blue/50"
      tabIndex={0}
      role="group"
      aria-label={label}
      data-testid={testId}
      data-zoom={effectiveState(state, image, size, transform).zoom.toFixed(4)}
      onKeyDown={onKeyDown}
    >
      <canvas
        ref={canvasRef}
        className="absolute inset-0 h-full w-full cursor-grab touch-none active:cursor-grabbing"
        style={{ width: size.w, height: size.h }}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          hostRef.current?.focus();
          const s = effectiveState(state, image, size, transform);
          dragRef.current = { x: e.clientX, y: e.clientY, panX: s.panX, panY: s.panY };
        }}
        onPointerMove={(e) => {
          const d = dragRef.current;
          if (d) {
            const s = effectiveState(state, image, size, transform);
            onChange({ ...s, fit: false, panX: d.panX + e.clientX - d.x, panY: d.panY + e.clientY - d.y });
          }
          onHover(toImage(e));
        }}
        onPointerUp={() => {
          dragRef.current = null;
        }}
        onPointerLeave={() => onHover(null)}
      />
    </div>
  );
});
