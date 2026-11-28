import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Clipboard,
  Download,
  FlipHorizontal,
  FlipVertical,
  Info,
  Maximize,
  RotateCw,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { RestoreBanner } from "@/components/RestoreBanner";
import { useReportSource } from "@/components/report";
import { useSessionFeedback } from "@/components/feedback";
import { PictureViewport, type PictureViewportHandle } from "@/components/picture/PictureViewport";
import { aliveOrEmpty, deadDisplayNames, displayName } from "@/lib/fileStore";
import { resolvePathToBlob } from "@/lib/fs";
import { useJobRunner } from "@/lib/jobs";
import { decodeImage, ImageDecodeError } from "@/lib/picture/decode";
import { estimateTranslationOffset, samplePixelAt } from "@/lib/picture/diff";
import { startPictureDiffJob } from "@/lib/picture/job";
import { diffImageMetadata } from "@/lib/picture/metadata";
import {
  buildDiffRgba,
  buildPictureReport,
  describeDiff,
  formatRgba,
  type DiffHighlightStyle,
} from "@/lib/picture/render";
import type {
  DecodedImage,
  ImageMetadata,
  PictureCompareMode,
  PictureDiffOptions,
  PictureDiffResult,
  PictureDisplayMode,
  PictureTransform,
  PixelSample,
} from "@/lib/picture/types";
import {
  FIT_STATE,
  IDENTITY_TRANSFORM,
  rotateTransform,
  type ViewState,
} from "@/lib/picture/viewport";
import { makeSessionInput, type ViewProps } from "@/lib/views";
import { clsx } from "clsx";

interface Side {
  status: "empty" | "loading" | "ready" | "error";
  name: string;
  image?: DecodedImage;
  message?: string;
  metadata?: ImageMetadata;
}

const EMPTY_SIDE: Side = { status: "empty", name: "" };

const MODES: Array<{ id: PictureDisplayMode; label: string }> = [
  { id: "side-by-side", label: "Side by side" },
  { id: "difference", label: "Difference" },
  { id: "blend", label: "Blend" },
  { id: "overlay", label: "Overlay" },
];

function readOption<T>(options: Record<string, unknown> | undefined, key: string, fallback: T): T {
  const v = options?.[key];
  return v !== undefined ? (v as T) : fallback;
}

function useDecodedSide(path: string | undefined, version: number): Side {
  const [side, setSide] = useState<Side>(EMPTY_SIDE);
  useEffect(() => {
    if (!path) {
      setSide(EMPTY_SIDE);
      return;
    }
    let cancelled = false;
    setSide({ status: "loading", name: displayName(path) });
    void (async () => {
      try {
        const r = await resolvePathToBlob(path);
        const image = await decodeImage(r.blob, { fileName: r.name });
        if (!cancelled) setSide({ status: "ready", name: r.name, image });
      } catch (e) {
        if (cancelled) return;
        setSide({
          status: "error",
          name: displayName(path),
          message: e instanceof Error ? e.message : String(e),
          metadata: e instanceof ImageDecodeError ? e.metadata : undefined,
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [path, version]);
  return side;
}

function rgbaToCanvas(data: Uint8ClampedArray, width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas
    .getContext("2d")
    ?.putImageData(new ImageData(data as Uint8ClampedArray<ArrayBuffer>, width, height), 0, 0);
  return canvas;
}

function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function PictureCompareView({ session, onUpdateSession }: ViewProps) {
  const sessionKey = useId();
  const job = useJobRunner();
  const leftHandle = useRef<PictureViewportHandle>(null);
  const rightHandle = useRef<PictureViewportHandle>(null);

  const [leftPath, setLeftPath] = useState(() => aliveOrEmpty(session.inputs.left?.path));
  const [rightPath, setRightPath] = useState(() => aliveOrEmpty(session.inputs.right?.path));
  const [unrestorable] = useState(() =>
    deadDisplayNames([session.inputs.left?.path, session.inputs.right?.path])
  );
  const [fileVersion, setFileVersion] = useState(0);
  const left = useDecodedSide(leftPath, fileVersion);
  const right = useDecodedSide(rightPath, fileVersion);

  const [mode, setMode] = useState<PictureDisplayMode>(() =>
    readOption(session.options, "pictureMode", "side-by-side")
  );
  const [tolerance, setTolerance] = useState(() => readOption(session.options, "tolerance", 0));
  const [ignoreAlpha, setIgnoreAlpha] = useState(() => readOption(session.options, "ignoreAlpha", false));
  const [alphaThreshold, setAlphaThreshold] = useState(() => readOption(session.options, "alphaThreshold", 1));
  const [premultiplyAlpha, setPremultiplyAlpha] = useState(() =>
    readOption(session.options, "premultiplyAlpha", false)
  );
  const [compareMode, setCompareMode] = useState<PictureCompareMode>(() =>
    readOption(session.options, "compareMode", "strict")
  );
  const [pattern, setPattern] = useState(() => readOption(session.options, "patternHighlight", false));
  const [fitToCompare, setFitToCompare] = useState(false);
  const [showBounds, setShowBounds] = useState(true);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [blend, setBlend] = useState(50);
  const [flicker, setFlicker] = useState(false);
  const [flickerPhase, setFlickerPhase] = useState(false);
  const [sync, setSync] = useState(true);
  const [transform, setTransform] = useState<PictureTransform>(IDENTITY_TRANSFORM);
  const [views, setViews] = useState<{ left: ViewState; right: ViewState }>({
    left: FIT_STATE,
    right: FIT_STATE,
  });
  const [showMeta, setShowMeta] = useState(true);
  const [compareMeta, setCompareMeta] = useState(true);
  const [diff, setDiff] = useState<PictureDiffResult | null>(null);
  const {
    error: diffError,
    statusMsg,
    setError: setDiffError,
    setStatusMsg,
  } = useSessionFeedback({
    sessionId: session.id,
    category: "comparison",
    operation: "picture.compare",
    onResetView: () => {
      setViews({ left: FIT_STATE, right: FIT_STATE });
      setRegionIdx(-1);
    },
  });
  const [regionIdx, setRegionIdx] = useState(-1);
  const [sample, setSample] = useState<PixelSample | null>(null);
  const hasResultRef = useRef(false);
  hasResultRef.current = diff !== null;
  const jobRef = useRef(job);
  jobRef.current = job;

  const persist = useCallback(
    (patch: Record<string, unknown>) => onUpdateSession({ options: { ...session.options, ...patch } }),
    [onUpdateSession, session.options]
  );

  const diffOptions = useMemo<PictureDiffOptions>(
    () => ({
      tolerance,
      ignoreAlpha,
      alphaThreshold,
      premultiplyAlpha,
      compareMode,
      offsetX: offset.x,
      offsetY: offset.y,
    }),
    [tolerance, ignoreAlpha, alphaThreshold, premultiplyAlpha, compareMode, offset]
  );

  const leftImage = left.image ?? null;
  const rightImage = right.image ?? null;

  // Tolerance/alpha/mode changes only re-run the diff; images are never re-decoded.
  useEffect(() => {
    if (!leftImage || !rightImage) {
      setDiff(null);
      setDiffError(null);
      return;
    }
    const timer = setTimeout(() => {
      const handle = startPictureDiffJob(leftImage, rightImage, diffOptions, sessionKey);
      void jobRef.current
        .track(handle, hasResultRef.current)
        .then((r) => {
          if (r) {
            setDiff(r);
            setDiffError(null);
            setRegionIdx(-1);
          }
        })
        .catch((e: unknown) => setDiffError(e instanceof Error ? e.message : String(e)));
    }, 80);
    return () => clearTimeout(timer);
  }, [leftImage, rightImage, diffOptions, sessionKey]);

  useEffect(() => {
    if (mode !== "blend" || !flicker) return;
    const id = setInterval(() => setFlickerPhase((p) => !p), 500);
    return () => clearInterval(id);
  }, [mode, flicker]);

  const leftCanvas = useMemo(
    () => (leftImage ? rgbaToCanvas(leftImage.data, leftImage.width, leftImage.height) : null),
    [leftImage]
  );
  const rightCanvas = useMemo(
    () => (rightImage ? rgbaToCanvas(rightImage.data, rightImage.width, rightImage.height) : null),
    [rightImage]
  );
  const style: DiffHighlightStyle = pattern ? "pattern" : "solid";
  const needsDiffCanvas = mode === "difference" || mode === "overlay";
  const diffCanvas = useMemo(
    () => (diff && needsDiffCanvas ? rgbaToCanvas(buildDiffRgba(diff, style), diff.width, diff.height) : null),
    [diff, style, needsDiffCanvas]
  );

  // Release GPU/bitmap canvas backing stores when canvases are replaced or unmounted.
  useEffect(() => () => { if (leftCanvas) { leftCanvas.width = 0; leftCanvas.height = 0; } }, [leftCanvas]);
  useEffect(() => () => { if (rightCanvas) { rightCanvas.width = 0; rightCanvas.height = 0; } }, [rightCanvas]);
  useEffect(() => () => { if (diffCanvas) { diffCanvas.width = 0; diffCanvas.height = 0; } }, [diffCanvas]);

  const imageSize = useMemo(
    () =>
      diff
        ? { w: diff.width, h: diff.height }
        : {
            w: Math.max(leftImage?.width ?? 0, rightImage?.width ?? 0),
            h: Math.max(leftImage?.height ?? 0, rightImage?.height ?? 0),
          },
    [diff, leftImage, rightImage]
  );

  const blendAlpha = flicker ? (flickerPhase ? 1 : 0) : blend / 100;
  const activeRegion = diff && regionIdx >= 0 ? diff.regions[regionIdx] : null;
  const version =
    (leftCanvas ? 1 : 0) +
    (rightCanvas ? 2 : 0) +
    (diffCanvas ? 4 : 0) +
    blendAlpha * 1000 +
    (showBounds ? 7 : 0) +
    (fitToCompare ? 19 : 0) +
    regionIdx * 31 +
    offset.x * 101 +
    offset.y * 211 +
    (diff?.differentPixels ?? 0) * 13 +
    style.length;

  const drawAnnotations = (ctx: CanvasRenderingContext2D, zoom: number) => {
    if (!diff) return;
    ctx.lineWidth = 2 / zoom;
    if (showBounds && diff.bounds) {
      const b = diff.bounds;
      ctx.strokeStyle = "#f59e0b";
      ctx.setLineDash([6 / zoom, 4 / zoom]);
      ctx.strokeRect(b.x - 0.5, b.y - 0.5, b.width + 1, b.height + 1);
      ctx.setLineDash([]);
    }
    if (activeRegion) {
      ctx.strokeStyle = "#06b6d4";
      ctx.strokeRect(activeRegion.x, activeRegion.y, activeRegion.width, activeRegion.height);
    }
  };

  const drawSizeMismatchOverlay = (ctx: CanvasRenderingContext2D, imgW: number, imgH: number) => {
    if (!diff?.sizeMismatch || fitToCompare) return;
    if (imgW >= imageSize.w && imgH >= imageSize.h) return;
    ctx.save();
    ctx.fillStyle = "rgba(168, 85, 247, 0.28)";
    if (imgW < imageSize.w) ctx.fillRect(imgW, 0, imageSize.w - imgW, imageSize.h);
    if (imgH < imageSize.h) ctx.fillRect(0, imgH, imgW, imageSize.h - imgH);
    ctx.restore();
  };

  const drawLeft = (ctx: CanvasRenderingContext2D, zoom: number, annotate = false) => {
    if (leftCanvas) {
      ctx.drawImage(leftCanvas, 0, 0);
      drawSizeMismatchOverlay(ctx, leftCanvas.width, leftCanvas.height);
    }
    if (annotate) drawAnnotations(ctx, zoom);
  };
  const drawRight = (ctx: CanvasRenderingContext2D, zoom: number, annotate = false) => {
    if (rightCanvas) {
      if (fitToCompare && leftImage && diff?.sizeMismatch) {
        ctx.drawImage(rightCanvas, 0, 0, leftImage.width, leftImage.height);
      } else {
        ctx.drawImage(rightCanvas, offset.x, offset.y);
        drawSizeMismatchOverlay(ctx, rightCanvas.width, rightCanvas.height);
      }
    }
    if (annotate) drawAnnotations(ctx, zoom);
  };

  const drawCombined = (ctx: CanvasRenderingContext2D, zoom: number) => {
    if (mode === "difference") {
      ctx.fillStyle = "#4b5563";
      ctx.fillRect(0, 0, imageSize.w, imageSize.h);
      if (diffCanvas) ctx.drawImage(diffCanvas, 0, 0);
      else {
        drawLeft(ctx, zoom);
        drawRight(ctx, zoom);
      }
    } else if (mode === "blend") {
      ctx.globalAlpha = 1 - blendAlpha;
      drawLeft(ctx, zoom);
      ctx.globalAlpha = blendAlpha;
      drawRight(ctx, zoom);
      ctx.globalAlpha = 1;
    } else {
      drawLeft(ctx, zoom);
      if (diffCanvas) {
        ctx.globalAlpha = 0.6;
        ctx.drawImage(diffCanvas, 0, 0);
        ctx.globalAlpha = 1;
      } else drawRight(ctx, zoom);
    }
    drawAnnotations(ctx, zoom);
  };

  const changeView = (side: "left" | "right") => (s: ViewState) =>
    setViews((prev) => (sync ? { left: s, right: s } : { ...prev, [side]: s }));

  const onHover = (p: { x: number; y: number } | null) =>
    setSample(
      p && (leftImage || rightImage)
        ? samplePixelAt(leftImage, rightImage, p.x, p.y, diffOptions)
        : null
    );

  const handles = () => [leftHandle.current, ...(sync || mode !== "side-by-side" ? [] : [rightHandle.current])];
  const each = (fn: (h: PictureViewportHandle) => void) => handles().forEach((h) => h && fn(h));

  const gotoRegion = (delta: number) => {
    if (!diff || diff.regions.length === 0) return;
    const n = diff.regions.length;
    const idx = regionIdx < 0 ? (delta > 0 ? 0 : n - 1) : (regionIdx + delta + n) % n;
    setRegionIdx(idx);
    const r = diff.regions[idx];
    each((h) => h.centerOn(r.x + r.width / 2, r.y + r.height / 2));
  };

  const autoAlign = () => {
    if (!leftImage || !rightImage) return;
    const r = estimateTranslationOffset(leftImage, rightImage);
    setStatusMsg(
      r.improved ? `Aligned right image by (${r.offsetX}, ${r.offsetY}) px` : "No better alignment found"
    );
    setOffset({ x: r.offsetX, y: r.offsetY });
  };

  const diffPngBlob = (): Promise<Blob | null> => {
    if (!diff) return Promise.resolve(null);
    const canvas = rgbaToCanvas(buildDiffRgba(diff, style, [255, 255, 255, 255]), diff.width, diff.height);
    return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  };

  const exportPng = async () => {
    const blob = await diffPngBlob();
    if (!blob) return;
    download(blob, "difference.png");
    setStatusMsg("Difference image exported");
  };

  const copyPng = async () => {
    const blob = await diffPngBlob();
    if (!blob) return;
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      setStatusMsg("Difference image copied to clipboard");
    } catch {
      setStatusMsg("Clipboard access was denied or is unavailable. Use Export PNG instead.");
    }
  };

  const exportReport = () => {
    if (!diff) return;
    const side = (s: Side, path: string) =>
      s.image ? { name: s.name, path, image: s.image } : null;
    const report = buildPictureReport({
      left: side(left, leftPath),
      right: side(right, rightPath),
      options: diffOptions,
      diff,
    });
    download(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }), "picture-report.json");
    setStatusMsg("Report exported");
  };

  useReportSource(session.id, () => {
    if (!diff) return null;
    const side = (s: Side, path: string) =>
      s.image ? { name: s.name, path, image: s.image } : null;
    let diffImageDataUrl: string | undefined;
    try {
      const fullCanvas = rgbaToCanvas(
        buildDiffRgba(diff, style, [255, 255, 255, 255]),
        diff.width,
        diff.height
      );
      const maxDim = 640;
      const scale = Math.min(1, maxDim / Math.max(1, diff.width, diff.height));
      if (scale < 1) {
        const scaled = document.createElement("canvas");
        scaled.width = Math.max(1, Math.round(diff.width * scale));
        scaled.height = Math.max(1, Math.round(diff.height * scale));
        scaled.getContext("2d")?.drawImage(fullCanvas, 0, 0, scaled.width, scaled.height);
        diffImageDataUrl = scaled.toDataURL("image/png");
        scaled.width = 0;
        scaled.height = 0;
      } else {
        diffImageDataUrl = fullCanvas.toDataURL("image/png");
      }
      fullCanvas.width = 0;
      fullCanvas.height = 0;
    } catch {
      diffImageDataUrl = undefined;
    }
    return {
      kind: "picture",
      input: {
        diff,
        options: diffOptions,
        left: side(left, leftPath),
        right: side(right, rightPath),
        diffImageDataUrl,
        sessionName: session.title,
      },
    };
  });

  const handleLeftChange = (p: string) => {
    setLeftPath(p);
    setOffset({ x: 0, y: 0 });
    onUpdateSession({
      inputs: {
        ...session.inputs,
        ...(p ? { left: makeSessionInput("left", p, undefined, "file") } : { left: undefined }),
      },
    });
  };
  const handleRightChange = (p: string) => {
    setRightPath(p);
    setOffset({ x: 0, y: 0 });
    onUpdateSession({
      inputs: {
        ...session.inputs,
        ...(p ? { right: makeSessionInput("right", p, undefined, "file") } : { right: undefined }),
      },
    });
  };

  const metaRows = useMemo(
    () =>
      diffImageMetadata(
        left.image?.metadata ?? left.metadata ?? null,
        right.image?.metadata ?? right.metadata ?? null,
        { leftPath: leftPath || undefined, rightPath: rightPath || undefined }
      ),
    [left, right, leftPath, rightPath]
  );
  const warnings = [left, right].flatMap((s, i) =>
    s.image?.warning ? [`${i === 0 ? "Left" : "Right"}: ${s.image.warning}`] : []
  );
  const errors = [left, right].flatMap((s, i) =>
    s.status === "error" ? [`${i === 0 ? "Left" : "Right"} (${s.name}): ${s.message}`] : []
  );
  const summary = describeDiff(diff);
  const hasImage = imageSize.w > 0;
  const btn = "toolbar-btn rounded px-1.5 py-0.5 text-xs";
  const field = "rounded border border-dv-border bg-dv-panel px-1 py-0.5 text-xs text-dv-text";

  return (
    <ComparisonShell
      type="picture"
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={handleLeftChange}
      onRightPathChange={handleRightChange}
      onRefresh={() => setFileVersion((v) => v + 1)}
      readOnly={session.readOnly}
      loading={job.running || left.status === "loading" || right.status === "loading"}
      progress={job.visibleProgress}
      onCancel={job.cancel}
      stale={job.stale}
      toolbar={
        <div className="flex flex-wrap items-center gap-1" data-testid="picture-toolbar">
          {MODES.map((m) => (
            <ToolButton
              key={m.id}
              title={`${m.label} view`}
              active={mode === m.id}
              onClick={() => {
                setMode(m.id);
                persist({ pictureMode: m.id });
              }}
            >
              <span data-testid={`mode-${m.id}`}>{m.label}</span>
            </ToolButton>
          ))}
          <ToolSeparator />
          <ToolButton title="Previous difference region" onClick={() => gotoRegion(-1)} disabled={!diff || diff.regions.length === 0}>
            <ChevronUp size={15} /> <span data-testid="prev-region">Prev</span>
          </ToolButton>
          <ToolButton title="Next difference region" onClick={() => gotoRegion(1)} disabled={!diff || diff.regions.length === 0}>
            <ChevronDown size={15} /> <span data-testid="next-region">Next</span>
          </ToolButton>
          <ToolSeparator />
          <ToolButton title="Zoom out (-)" onClick={() => each((h) => h.zoomBy(0.8))} disabled={!hasImage}>
            <ZoomOut size={15} />
          </ToolButton>
          <ToolButton title="Zoom in (+)" onClick={() => each((h) => h.zoomBy(1.25))} disabled={!hasImage}>
            <ZoomIn size={15} />
          </ToolButton>
          <ToolButton title="Fit to window (0)" onClick={() => each((h) => h.fit())} disabled={!hasImage}>
            <Maximize size={15} /> Fit
          </ToolButton>
          <ToolButton title="Actual size (1)" onClick={() => each((h) => h.actualSize())} disabled={!hasImage}>
            1:1
          </ToolButton>
          <select
            className={field}
            aria-label="Zoom preset"
            data-testid="zoom-preset"
            disabled={!hasImage}
            value={views.left.fit ? "fit" : String(Math.round(views.left.zoom * 100))}
            onChange={(e) => {
              const v = e.target.value;
              if (v === "fit") each((h) => h.fit());
              else each((h) => h.zoomTo(Number(v) / 100));
            }}
          >
            <option value="fit">Fit</option>
            {[25, 50, 100, 200, 400, 800].map((pct) => (
              <option key={pct} value={String(pct)}>
                {pct}%
              </option>
            ))}
            {!views.left.fit &&
              ![25, 50, 100, 200, 400, 800].includes(Math.round(views.left.zoom * 100)) && (
                <option value={String(Math.round(views.left.zoom * 100))}>
                  {Math.round(views.left.zoom * 100)}%
                </option>
              )}
          </select>
          <ToolButton title="Rotate 90°" onClick={() => setTransform(rotateTransform)} disabled={!hasImage}>
            <RotateCw size={15} />
          </ToolButton>
          <ToolButton title="Flip horizontal" onClick={() => setTransform((t) => ({ ...t, flipH: !t.flipH }))} active={transform.flipH} disabled={!hasImage}>
            <FlipHorizontal size={15} />
          </ToolButton>
          <ToolButton title="Flip vertical" onClick={() => setTransform((t) => ({ ...t, flipV: !t.flipV }))} active={transform.flipV} disabled={!hasImage}>
            <FlipVertical size={15} />
          </ToolButton>
          <ToolButton
            title="Reset transform and view"
            onClick={() => {
              setTransform(IDENTITY_TRANSFORM);
              setViews({ left: FIT_STATE, right: FIT_STATE });
            }}
            disabled={!hasImage}
          >
            Reset
          </ToolButton>
          <ToolButton title="Synchronize pan and zoom between panes" onClick={() => setSync((s) => !s)} active={sync}>
            Sync
          </ToolButton>
          <ToolSeparator />
          <ToolButton title="Export difference image as PNG" onClick={() => void exportPng()} disabled={!diff}>
            <Download size={15} /> <span data-testid="export-png">PNG</span>
          </ToolButton>
          <ToolButton title="Copy difference image to clipboard" onClick={() => void copyPng()} disabled={!diff}>
            <Clipboard size={15} /> <span data-testid="copy-png">Copy</span>
          </ToolButton>
          <ToolButton title="Export JSON report" onClick={exportReport} disabled={!diff}>
            JSON
          </ToolButton>
          <ToolButton title="Toggle metadata panel" onClick={() => setShowMeta((s) => !s)} active={showMeta}>
            <Info size={15} /> Info
          </ToolButton>
        </div>
      }
      footer={
        <div className="flex flex-wrap items-center gap-x-4 gap-y-0.5 text-xs">
          <span role="status" aria-live="polite" data-testid="picture-summary" className="font-medium">
            {summary}
          </span>
          {diff && (
            <span data-testid="picture-metrics" className="text-dv-text-muted">
              SSIM {diff.ssim.toFixed(4)} · max Δ {diff.maxChannelDelta} · {diff.regions.length} region
              {diff.regions.length === 1 ? "" : "s"}
              {diff.bounds &&
                ` · bounds ${diff.bounds.x},${diff.bounds.y} ${diff.bounds.width}×${diff.bounds.height}`}
            </span>
          )}
          <span data-testid="pixel-inspector" data-status={sample?.status ?? "none"} className="font-mono text-dv-text-muted">
            {sample && sample.status !== "outside"
              ? `(${sample.x}, ${sample.y}) L ${formatRgba(sample.left)} R ${formatRgba(sample.right)} Δ ${sample.delta ? sample.delta.join(",") : "—"}`
              : "Hover over the picture to inspect pixels"}
          </span>
          {statusMsg && (
            <span role="status" data-testid="picture-status" className="text-dv-blue">
              {statusMsg}
            </span>
          )}
          {diffError && (
            <span role="alert" className="text-dv-diff">
              Error: {diffError}
            </span>
          )}
        </div>
      }
    >
      <div className="flex h-full flex-col" data-view-kind="picture">
        <RestoreBanner names={unrestorable} />
        {errors.map((m) => (
          <div key={m} role="alert" data-testid="picture-error" className="border-b border-dv-diff/40 bg-dv-diff-bg px-3 py-1.5 text-xs text-dv-diff">
            {m}
          </div>
        ))}
        {warnings.map((m) => (
          <div key={m} role="status" data-testid="picture-warning" className="border-b border-amber-400/40 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-300">
            {m}
          </div>
        ))}
        {diff?.sizeMismatch && (
          <div role="status" data-testid="size-mismatch" className="border-b border-purple-400/40 bg-purple-500/10 px-3 py-1.5 text-xs text-purple-800 dark:text-purple-300">
            Image sizes differ: left {diff.leftWidth}×{diff.leftHeight}, right {diff.rightWidth}×{diff.rightHeight}.
            The overlap ({diff.overlapWidth}×{diff.overlapHeight}) is compared; the extra area is marked purple.
          </div>
        )}

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-dv-border bg-dv-panel px-3 py-1.5 text-xs text-dv-text">
          <label className="flex items-center gap-1">
            Tolerance
            <input
              type="range"
              min={0}
              max={255}
              value={tolerance}
              aria-label="Tolerance"
              data-testid="tolerance"
              onChange={(e) => setTolerance(Number(e.target.value))}
              onPointerUp={() => persist({ tolerance })}
            />
            <span className="w-7 text-right font-mono">{tolerance}</span>
          </label>
          <label className="flex items-center gap-1">
            <input
              type="checkbox"
              checked={ignoreAlpha}
              data-testid="ignore-alpha"
              onChange={(e) => {
                setIgnoreAlpha(e.target.checked);
                persist({ ignoreAlpha: e.target.checked });
              }}
            />
            Ignore alpha
          </label>
          <label className="flex items-center gap-1">
            Alpha threshold
            <input
              type="number"
              min={0}
              max={255}
              value={alphaThreshold}
              className={clsx(field, "w-14")}
              aria-label="Alpha threshold"
              data-testid="alpha-threshold"
              onChange={(e) => setAlphaThreshold(Math.max(0, Math.min(255, Number(e.target.value) || 0)))}
            />
          </label>
          <label className="flex items-center gap-1" title="Premultiply RGB by alpha before comparing">
            <input
              type="checkbox"
              checked={premultiplyAlpha}
              data-testid="premultiply-alpha"
              onChange={(e) => {
                setPremultiplyAlpha(e.target.checked);
                persist({ premultiplyAlpha: e.target.checked });
              }}
            />
            Premultiply
          </label>
          {diff?.sizeMismatch && (
            <label className="flex items-center gap-1" title="Scale right image to match left dimensions for visual comparison">
              <input
                type="checkbox"
                checked={fitToCompare}
                data-testid="fit-to-compare"
                onChange={(e) => setFitToCompare(e.target.checked)}
              />
              Fit to compare
            </label>
          )}
          <label className="flex items-center gap-1">
            Metric
            <select
              className={field}
              value={compareMode}
              aria-label="Comparison metric"
              data-testid="compare-mode"
              onChange={(e) => {
                setCompareMode(e.target.value as PictureCompareMode);
                persist({ compareMode: e.target.value });
              }}
            >
              <option value="strict">Strict (per channel)</option>
              <option value="perceptual">Perceptual</option>
            </select>
          </label>
          <label className="flex items-center gap-1" title="Hatch differences instead of relying on colour alone">
            <input
              type="checkbox"
              checked={pattern}
              data-testid="pattern-highlight"
              onChange={(e) => {
                setPattern(e.target.checked);
                persist({ patternHighlight: e.target.checked });
              }}
            />
            Pattern
          </label>
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={showBounds} onChange={(e) => setShowBounds(e.target.checked)} />
            Bounds
          </label>
          {mode === "blend" && (
            <>
              <label className="flex items-center gap-1">
                Blend
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={blend}
                  aria-label="Blend opacity"
                  data-testid="blend-opacity"
                  onChange={(e) => setBlend(Number(e.target.value))}
                />
              </label>
              <label className="flex items-center gap-1">
                <input type="checkbox" checked={flicker} data-testid="flicker" onChange={(e) => setFlicker(e.target.checked)} />
                Flicker
              </label>
            </>
          )}
          <button type="button" className={clsx(btn, "border border-dv-border hover:text-dv-blue")} onClick={autoAlign} disabled={!leftImage || !rightImage} data-testid="auto-align">
            Auto-align
          </button>
          {(offset.x !== 0 || offset.y !== 0) && (
            <span className="font-mono" data-testid="offset">
              offset {offset.x},{offset.y}{" "}
              <button type="button" className={clsx(btn, "border border-dv-border")} onClick={() => setOffset({ x: 0, y: 0 })}>
                Clear
              </button>
            </span>
          )}
        </div>

        <div className="flex min-h-0 flex-1">
          <div className="flex min-h-0 min-w-0 flex-1 gap-px bg-dv-border">
            {!hasImage ? (
              <div className="flex flex-1 items-center justify-center bg-dv-bg text-sm text-dv-text-muted" data-testid="picture-empty">
                {left.status === "loading" || right.status === "loading"
                  ? "Decoding…"
                  : "Pick two images with Browse above"}
              </div>
            ) : mode === "side-by-side" ? (
              <>
                <PictureViewport
                  ref={leftHandle}
                  label="Left image"
                  testId="picture-left"
                  image={imageSize}
                  state={views.left}
                  transform={transform}
                  checker
                  version={version}
                  draw={(ctx, zoom) => drawLeft(ctx, zoom, true)}
                  onChange={changeView("left")}
                  onHover={onHover}
                />
                <PictureViewport
                  ref={rightHandle}
                  label="Right image"
                  testId="picture-right"
                  image={imageSize}
                  state={sync ? views.left : views.right}
                  transform={transform}
                  checker
                  version={version}
                  draw={(ctx, zoom) => drawRight(ctx, zoom, true)}
                  onChange={changeView("right")}
                  onHover={onHover}
                />
              </>
            ) : (
              <PictureViewport
                ref={leftHandle}
                label={`${MODES.find((m) => m.id === mode)?.label} view`}
                testId="picture-main"
                image={imageSize}
                state={views.left}
                transform={transform}
                checker={mode !== "difference"}
                version={version}
                draw={drawCombined}
                onChange={changeView("left")}
                onHover={onHover}
              />
            )}
          </div>
          {showMeta && (
            <aside className="w-72 shrink-0 overflow-auto border-l border-dv-border bg-dv-panel text-xs" data-testid="picture-meta" aria-label="Image metadata">
              <div className="flex items-center justify-between border-b border-dv-border px-2 py-1">
                <span className="font-semibold text-dv-text">Metadata</span>
                <label className="flex items-center gap-1 text-[11px] text-dv-text-muted">
                  <input
                    type="checkbox"
                    checked={compareMeta}
                    data-testid="compare-metadata-toggle"
                    onChange={(e) => setCompareMeta(e.target.checked)}
                  />
                  Compare metadata
                </label>
              </div>
              <table className="w-full">
                <thead>
                  <tr className="text-left text-dv-text-muted">
                    <th className="px-2 py-1 font-medium">Property</th>
                    <th className="px-2 py-1 font-medium">Left</th>
                    <th className="px-2 py-1 font-medium">Right</th>
                  </tr>
                </thead>
                <tbody>
                  {metaRows.map((r) => {
                    const highlight = compareMeta && r.differs;
                    return (
                      <tr key={r.key} data-differs={highlight} className={clsx(highlight && "bg-dv-diff-bg text-dv-diff")}>
                        <td className="px-2 py-0.5">{r.label}</td>
                        <td className="break-all px-2 py-0.5 font-mono">{r.leftValue}</td>
                        <td className="break-all px-2 py-0.5 font-mono">{r.rightValue}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </aside>
          )}
        </div>
      </div>
    </ComparisonShell>
  );
}

export default PictureCompareView;
