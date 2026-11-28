import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { clsx } from "clsx";
import {
  computeScrollMetrics,
  computeScrollTarget,
  DEFAULT_MAX_CACHED_HEIGHTS,
  domToVirtualScrollTop,
  LruHeightCache,
  VirtualHeightModel,
  virtualToDomScrollTop,
} from "./heightIndex";

export interface VirtualRowItem {
  key: string;
  height?: number;
}

export interface VirtualRowsHandle {
  scrollToIndex(index: number, align?: "start" | "center" | "nearest"): void;
  scrollToOffset(offset: number): void;
  getVisibleRange(): { start: number; end: number };
  getScrollTop(): number;
  invalidateHeights(): void;
}

export interface VirtualRowMeta {
  isActive: boolean;
}

export interface VirtualOverlayHelpers {
  getRowGeometry: (index: number) => { top: number; height: number } | null;
}

export interface VirtualRowsProps<T extends VirtualRowItem> {
  ref?: React.Ref<VirtualRowsHandle>;
  rows: T[];
  rowHeight: number;
  /** Optional explicit viewport height in px; otherwise measured via ResizeObserver. */
  height?: number;
  overscan?: number;
  /** Enable lazy measurement for wrapped / variable-height rows (default false). */
  variableHeight?: boolean;
  /** Maximum measured row heights kept in the LRU cache (default 20,000). */
  maxCachedHeights?: number;
  /** Keep viewport anchored to current row on edits above viewport unless true. */
  followChanges?: boolean;
  renderRow: (row: T, index: number, meta: VirtualRowMeta) => React.ReactNode;
  /** Optional persistent overlay rendered inside the scroll spacer (never unmounts on row re-key). */
  renderOverlay?: (helpers: VirtualOverlayHelpers) => React.ReactNode;
  onRangeChange?: (start: number, end: number) => void;
  onScrollTopChange?: (scrollTop: number) => void;
  onApproximateChange?: (approximate: boolean) => void;
  /** Invalidate measured row heights when this value changes (e.g. fontSize). */
  measureResetKey?: string | number;
  /** ARIA grid attributes. */
  role?: string;
  colCount?: number;
  ariaLabel?: string;
  activeIndex?: number;
  onActiveIndexChange?: (index: number) => void;
  onActivateRow?: (index: number, row: T) => void;
  emptyState?: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  testId?: string;
}

const DEFAULT_FALLBACK_HEIGHT = 600;
const ANCHOR_SEARCH_WINDOW = 2000;

export function VirtualRows<T extends VirtualRowItem>({
  ref,
  rows,
  rowHeight,
  height: explicitHeight,
  overscan = 8,
  variableHeight = false,
  maxCachedHeights = DEFAULT_MAX_CACHED_HEIGHTS,
  followChanges = false,
  renderRow,
  renderOverlay,
  onRangeChange,
  onScrollTopChange,
  onApproximateChange,
  measureResetKey,
  role = "grid",
  colCount = 2,
  ariaLabel,
  activeIndex = -1,
  onActiveIndexChange,
  onActivateRow,
  emptyState,
  className,
  style,
  testId = "virtual-rows",
}: VirtualRowsProps<T>) {
  const gridId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const spacerRef = useRef<HTMLDivElement>(null);
  const [measuredViewport, setMeasuredViewport] = useState<{ height: number; width: number }>({
    height: explicitHeight ?? DEFAULT_FALLBACK_HEIGHT,
    width: 0,
  });
  const viewportHeight = explicitHeight ?? measuredViewport.height;

  // Logical vertical scroll position (uncompressed px).
  const virtualScrollTopRef = useRef(0);
  const [, setScrollTick] = useState(0);
  const [layoutVersion, setLayoutVersion] = useState(0);

  // Height cache (LRU capped at maxCachedHeights) + index mapping for eviction cleanup.
  const cacheRef = useRef<LruHeightCache | null>(null);
  if (!cacheRef.current || cacheRef.current.capacity !== maxCachedHeights) {
    cacheRef.current = new LruHeightCache(maxCachedHeights);
  }
  const keyToIndexRef = useRef<Map<string, number>>(new Map());
  const mountedNodesRef = useRef<Map<number, HTMLElement>>(new Map());

  // Build layout model whenever row count or base rowHeight changes.
  // Fixed-height uniform rows stay on the O(1) zero-allocation fast path.
  const model = useMemo(() => {
    const m = new VirtualHeightModel(rows.length, rowHeight);
    const cache = cacheRef.current!;
    const keyMap = keyToIndexRef.current;
    keyMap.clear();

    // Apply explicit static per-row heights (e.g. merge conflict action bars)
    // and cached variable heights when affordable without blowing the 1M-row budget.
    const checkCache = variableHeight && cache.size > 0 && rows.length <= 50_000;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (checkCache) {
        const cached = cache.get(r.key);
        if (cached !== undefined) {
          m.setHeight(i, cached);
          keyMap.set(r.key, i);
          continue;
        }
      }
      if (r.height !== undefined && r.height !== rowHeight) {
        m.setHeight(i, r.height);
      }
    }
    return m;
  }, [rows, rowHeight, variableHeight]);

  // Track top visible row anchor across resize / wordWrap toggle / upstream row edits.
  const anchorRef = useRef<{
    index: number;
    key: string | null;
    offsetInRow: number;
    ratio: number;
  }>({ index: 0, key: null, offsetInRow: 0, ratio: 0 });

  const updateAnchorFromScroll = useCallback(
    (vScrollTop: number) => {
      if (rows.length === 0) {
        anchorRef.current = { index: 0, key: null, offsetInRow: 0, ratio: 0 };
        return;
      }
      const idx = model.indexForOffset(vScrollTop);
      const top = model.offsetForIndex(idx);
      const h = Math.max(1, model.heightOf(idx));
      const offsetInRow = Math.max(0, vScrollTop - top);
      anchorRef.current = {
        index: idx,
        key: rows[idx]?.key ?? null,
        offsetInRow,
        ratio: Math.min(1, offsetInRow / h),
      };
    },
    [model, rows]
  );

  // Track previous rows / mode / width to perform scroll anchoring & height invalidation.
  const prevRowsRef = useRef<T[]>(rows);
  const prevVariableRef = useRef(variableHeight);
  const prevRowHeightRef = useRef(rowHeight);
  const prevMeasureResetRef = useRef(measureResetKey);
  const prevWidthRef = useRef(0);
  const lastRangeRef = useRef<{ start: number; end: number; visibleStart: number; visibleEnd: number }>({
    start: 0,
    end: 0,
    visibleStart: 0,
    visibleEnd: 0,
  });

  // Compute current scroll metrics & visible window.
  // Read `layoutVersion` so React re-evaluates offsets when variable heights are measured.
  void layoutVersion;
  const totalHeight = model.totalHeight();
  const scrollMetrics = computeScrollMetrics(totalHeight, viewportHeight);
  const clampedVirtualTop = Math.max(
    0,
    Math.min(Math.max(0, totalHeight - viewportHeight), virtualScrollTopRef.current)
  );
  const range = model.getRange(clampedVirtualTop, viewportHeight, overscan);
  lastRangeRef.current = range;

  // Report approximate layout when wrap is on and file exceeds cache capacity.
  const isApproximate = variableHeight && rows.length > maxCachedHeights;
  const prevApproxRef = useRef(false);
  useEffect(() => {
    if (prevApproxRef.current !== isApproximate) {
      prevApproxRef.current = isApproximate;
      onApproximateChange?.(isApproximate);
    }
  }, [isApproximate, onApproximateChange]);

  // Apply a logical scrollTop to the DOM container and trigger re-render if needed.
  const applyVirtualScrollTop = useCallback(
    (nextVirtualTop: number, notify = true) => {
      const total = model.totalHeight();
      const metrics = computeScrollMetrics(total, viewportHeight);
      const maxVirtual = Math.max(0, total - viewportHeight);
      const clamped = Math.max(0, Math.min(maxVirtual, nextVirtualTop));
      virtualScrollTopRef.current = clamped;
      updateAnchorFromScroll(clamped);

      const el = containerRef.current;
      if (el) {
        if (spacerRef.current) {
          spacerRef.current.style.height = `${metrics.domHeight}px`;
        }
        const nextDomTop = virtualToDomScrollTop(clamped, metrics);
        if (Math.abs(el.scrollTop - nextDomTop) >= 0.5) {
          el.scrollTop = nextDomTop;
        }
      }
      setScrollTick((t) => t + 1);
      if (notify) onScrollTopChange?.(clamped);
    },
    [model, viewportHeight, updateAnchorFromScroll, onScrollTopChange]
  );

  // Preserve top visible row when `variableHeight`, `rowHeight`, or `measureResetKey` changes.
  useLayoutEffect(() => {
    const modeChanged = prevVariableRef.current !== variableHeight;
    const heightChanged = prevRowHeightRef.current !== rowHeight;
    const resetChanged = prevMeasureResetRef.current !== measureResetKey;

    if (modeChanged || heightChanged || resetChanged) {
      prevVariableRef.current = variableHeight;
      prevRowHeightRef.current = rowHeight;
      prevMeasureResetRef.current = measureResetKey;

      cacheRef.current?.clear();
      keyToIndexRef.current.clear();

      if (rows.length > 0 && virtualScrollTopRef.current > 0) {
        const anchor = anchorRef.current;
        const targetIdx = Math.max(0, Math.min(rows.length - 1, anchor.index));
        const targetTop =
          model.offsetForIndex(targetIdx) + anchor.ratio * model.heightOf(targetIdx);
        applyVirtualScrollTop(targetTop, false);
      }
    }
  }, [variableHeight, rowHeight, measureResetKey, rows.length, model, applyVirtualScrollTop]);

  // Scroll anchoring when `rows` mutates above the viewport (unless `followChanges`).
  useLayoutEffect(() => {
    const prevRows = prevRowsRef.current;
    if (prevRows === rows) return;
    prevRowsRef.current = rows;

    if (followChanges || rows.length === 0 || virtualScrollTopRef.current <= 0) return;
    const anchor = anchorRef.current;
    if (!anchor.key) return;

    // Fast check: same index still holds the anchor key.
    if (anchor.index < rows.length && rows[anchor.index]?.key === anchor.key) {
      const newTop = model.offsetForIndex(anchor.index) + anchor.offsetInRow;
      if (Math.abs(newTop - virtualScrollTopRef.current) >= 1) {
        applyVirtualScrollTop(newTop, false);
      }
      return;
    }

    // Bounded window search around previous anchor index (keeps 1M-row edits O(1)).
    const lo = Math.max(0, anchor.index - ANCHOR_SEARCH_WINDOW);
    const hi = Math.min(rows.length - 1, anchor.index + ANCHOR_SEARCH_WINDOW);
    for (let i = lo; i <= hi; i++) {
      if (rows[i].key === anchor.key) {
        const newTop = model.offsetForIndex(i) + anchor.offsetInRow;
        applyVirtualScrollTop(newTop, false);
        return;
      }
    }
  }, [rows, followChanges, model, applyVirtualScrollTop]);

  // Measure container viewport size via ResizeObserver; invalidate wrapped heights on width change.
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const syncSize = (nextHeight: number, nextWidth: number) => {
      const widthChanged =
        prevWidthRef.current > 0 && nextWidth > 0 && Math.abs(nextWidth - prevWidthRef.current) >= 1;
      prevWidthRef.current = nextWidth;

      if (explicitHeight === undefined && nextHeight > 0) {
        setMeasuredViewport((prev) =>
          prev.height === nextHeight && prev.width === nextWidth
            ? prev
            : { height: nextHeight, width: nextWidth }
        );
      } else if (widthChanged) {
        setMeasuredViewport((prev) =>
          prev.width === nextWidth ? prev : { ...prev, width: nextWidth }
        );
      }

      if (widthChanged && variableHeight) {
        const anchor = anchorRef.current;
        cacheRef.current?.clear();
        keyToIndexRef.current.clear();
        model.resetAll();
        // Restore any static per-row non-default heights
        if (rows.length <= 50_000) {
          for (let i = 0; i < rows.length; i++) {
            const h = rows[i].height;
            if (h !== undefined && h !== rowHeight) model.setHeight(i, h);
          }
        }
        const targetIdx = Math.max(0, Math.min(Math.max(0, rows.length - 1), anchor.index));
        const targetTop =
          rows.length > 0
            ? model.offsetForIndex(targetIdx) + anchor.ratio * model.heightOf(targetIdx)
            : 0;
        virtualScrollTopRef.current = targetTop;
        const metrics = computeScrollMetrics(model.totalHeight(), explicitHeight ?? nextHeight);
        el.scrollTop = virtualToDomScrollTop(targetTop, metrics);
        setLayoutVersion((v) => v + 1);
      }
    };

    syncSize(el.clientHeight, el.clientWidth);

    if (typeof ResizeObserver === "undefined") return;
    let rafId = 0;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const h = Math.round(entry.contentRect.height);
      const w = Math.round(entry.contentRect.width);
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => syncSize(h, w));
    });
    ro.observe(el);
    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [explicitHeight, variableHeight, model, rows, rowHeight]);

  // Batched measurement of mounted rows in variable-height mode (read all first, then write).
  const measureMountedRows = useCallback(() => {
    if (!variableHeight || mountedNodesRef.current.size === 0) return;
    const cache = cacheRef.current!;
    const keyMap = keyToIndexRef.current;

    // Phase 1: Batch DOM reads (no writes interleaved).
    const readings: Array<{ index: number; height: number }> = [];
    for (const [idx, node] of mountedNodesRef.current) {
      const h = Math.ceil(node.getBoundingClientRect().height);
      if (h > 0) readings.push({ index: idx, height: h });
    }

    // Phase 2: Apply height deltas to Fenwick model + bounded LRU cache.
    let changed = false;
    let aboveDelta = 0;
    const anchorIndex = anchorRef.current.index;

    for (let i = 0; i < readings.length; i++) {
      const { index, height } = readings[i];
      const row = rows[index];
      if (!row) continue;

      const evictedKey = cache.set(row.key, height);
      keyMap.set(row.key, index);
      if (evictedKey !== null) {
        const evictedIdx = keyMap.get(evictedKey);
        keyMap.delete(evictedKey);
        if (evictedIdx !== undefined && evictedIdx !== index && !mountedNodesRef.current.has(evictedIdx)) {
          const fallback = rows[evictedIdx]?.height ?? rowHeight;
          const evDiff = model.setHeight(evictedIdx, fallback);
          if (evDiff !== 0) {
            changed = true;
            if (evictedIdx < anchorIndex) aboveDelta += evDiff;
          }
        }
      }

      const diff = model.setHeight(index, height);
      if (diff !== 0) {
        changed = true;
        if (index < anchorIndex) aboveDelta += diff;
      }
    }

    if (changed) {
      // Scroll anchor: keep visible viewport stationary if rows above changed height.
      if (aboveDelta !== 0 && virtualScrollTopRef.current > 0) {
        const nextVirtual = Math.max(0, virtualScrollTopRef.current + aboveDelta);
        virtualScrollTopRef.current = nextVirtual;
        const el = containerRef.current;
        if (el) {
          const metrics = computeScrollMetrics(model.totalHeight(), viewportHeight);
          if (spacerRef.current) {
            spacerRef.current.style.height = `${metrics.domHeight}px`;
          }
          el.scrollTop = virtualToDomScrollTop(nextVirtual, metrics);
        }
      }
      setLayoutVersion((v) => v + 1);
    }
  }, [variableHeight, rows, rowHeight, model, viewportHeight]);

  // Measure synchronously before paint on visible range / width changes so wrapped rows never overlap.
  useLayoutEffect(() => {
    if (!variableHeight) return;
    measureMountedRows();
  }, [variableHeight, range.start, range.end, measuredViewport.width, measureResetKey, measureMountedRows]);

  // Notify caller when visible range changes.
  const prevNotifiedRangeRef = useRef<{ start: number; end: number }>({ start: -1, end: -1 });
  useEffect(() => {
    if (
      prevNotifiedRangeRef.current.start !== range.visibleStart ||
      prevNotifiedRangeRef.current.end !== range.visibleEnd
    ) {
      prevNotifiedRangeRef.current = { start: range.visibleStart, end: range.visibleEnd };
      onRangeChange?.(range.visibleStart, range.visibleEnd);
    }
  }, [range.visibleStart, range.visibleEnd, onRangeChange]);

  const scrollToIndexImpl = useCallback(
    (index: number, align: "start" | "center" | "nearest" | "end" = "nearest") => {
      if (rows.length === 0) return;
      const target = computeScrollTarget(
        model,
        index,
        viewportHeight,
        virtualScrollTopRef.current,
        align
      );
      applyVirtualScrollTop(target, true);
    },
    [rows.length, model, viewportHeight, applyVirtualScrollTop]
  );

  useImperativeHandle(
    ref,
    () => ({
      scrollToIndex(index: number, align: "start" | "center" | "nearest" = "nearest") {
        scrollToIndexImpl(index, align);
      },
      scrollToOffset(offset: number) {
        applyVirtualScrollTop(offset, true);
      },
      getVisibleRange() {
        return {
          start: lastRangeRef.current.visibleStart,
          end: lastRangeRef.current.visibleEnd,
        };
      },
      getScrollTop() {
        return virtualScrollTopRef.current;
      },
      invalidateHeights() {
        cacheRef.current?.clear();
        keyToIndexRef.current.clear();
        model.resetAll();
        setLayoutVersion((v) => v + 1);
      },
    }),
    [scrollToIndexImpl, applyVirtualScrollTop, model]
  );

  // Scroll event handler: skip React re-renders when the rendered slice is unchanged
  // on uncompressed fixed-height lists for steady 60 fps scrolling.
  const handleScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      const domTop = e.currentTarget.scrollTop;
      const metrics = computeScrollMetrics(model.totalHeight(), viewportHeight);
      const nextVirtual = domToVirtualScrollTop(domTop, metrics);
      virtualScrollTopRef.current = nextVirtual;
      updateAnchorFromScroll(nextVirtual);
      onScrollTopChange?.(nextVirtual);

      const nextRange = model.getRange(nextVirtual, viewportHeight, overscan);
      const prev = lastRangeRef.current;
      if (
        metrics.compressed ||
        nextRange.start !== prev.start ||
        nextRange.end !== prev.end ||
        nextRange.visibleStart !== prev.visibleStart ||
        nextRange.visibleEnd !== prev.visibleEnd
      ) {
        setScrollTick((t) => t + 1);
      }
    },
    [model, viewportHeight, overscan, updateAnchorFromScroll, onScrollTopChange]
  );

  // Keyboard grid navigation (keeps focus on the grid container across re-renders).
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (rows.length === 0) return;
      // Never hijack keystrokes while an inline editor inside the grid has focus.
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "TEXTAREA" ||
          target.tagName === "INPUT" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      // Do not intercept Alt+Arrow shortcuts handled at view level (e.g. next/prev diff).
      if (e.altKey || e.ctrlKey || e.metaKey) return;

      const pageStep = Math.max(1, Math.floor(viewportHeight / Math.max(1, rowHeight)) - 1);
      const cur = activeIndex >= 0 && activeIndex < rows.length ? activeIndex : range.visibleStart;
      let next: number | null = null;
      let align: "start" | "center" | "nearest" | "end" = "nearest";

      switch (e.key) {
        case "ArrowDown":
          next = Math.min(rows.length - 1, activeIndex < 0 ? 0 : cur + 1);
          break;
        case "ArrowUp":
          next = Math.max(0, activeIndex < 0 ? 0 : cur - 1);
          break;
        case "PageDown":
          next = Math.min(rows.length - 1, cur + pageStep);
          break;
        case "PageUp":
          next = Math.max(0, cur - pageStep);
          break;
        case "Home":
          next = 0;
          align = "start";
          break;
        case "End":
          next = rows.length - 1;
          align = "end";
          break;
        case "Enter": {
          // Let native buttons inside a row handle their own Enter activation.
          const tag = (e.target as HTMLElement | null)?.tagName;
          if (tag === "BUTTON" || tag === "A" || tag === "INPUT") return;
          if (activeIndex >= 0 && activeIndex < rows.length && onActivateRow) {
            e.preventDefault();
            onActivateRow(activeIndex, rows[activeIndex]);
          }
          return;
        }
        default:
          return;
      }

      if (next !== null) {
        e.preventDefault();
        onActiveIndexChange?.(next);
        scrollToIndexImpl(next, align);
      }
    },
    [
      rows,
      viewportHeight,
      rowHeight,
      activeIndex,
      range.visibleStart,
      onActiveIndexChange,
      onActivateRow,
      scrollToIndexImpl,
    ]
  );

  // Compute DOM translateY for each mounted row.
  // Uncompressed: exact `offsetForIndex(i)`.
  // Compressed (>15M px): anchored around `domScrollTop` so rows stay pixel-exact.
  const domScrollTop = virtualToDomScrollTop(clampedVirtualTop, scrollMetrics);
  const renderedRows: React.ReactNode[] = [];
  const seenKeys = new Set<string>();

  for (let i = range.start; i < range.end; i++) {
    const row = rows[i];
    const rowOffset = model.offsetForIndex(i);
    const domY = scrollMetrics.compressed
      ? domScrollTop + (rowOffset - clampedVirtualTop)
      : rowOffset;
    const isActive = i === activeIndex;
    const fixedHeight = !variableHeight ? model.heightOf(i) : undefined;

    // Guarantee React key uniqueness within the mounted window even if callers pass duplicate keys.
    const reactKey = seenKeys.has(row.key) ? `${row.key}@${i}` : row.key;
    seenKeys.add(reactKey);

    renderedRows.push(
      <div
        key={reactKey}
        id={`${gridId}-row-${i}`}
        role="row"
        aria-rowindex={i + 1}
        aria-selected={isActive || undefined}
        data-row-index={i}
        ref={
          variableHeight
            ? (node) => {
                if (node) mountedNodesRef.current.set(i, node);
                else mountedNodesRef.current.delete(i);
              }
            : undefined
        }
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          transform: `translate3d(0, ${domY}px, 0)`,
          ...(fixedHeight !== undefined
            ? { height: fixedHeight, contain: "strict" as const }
            : { minHeight: model.defaultRowHeight, contain: "layout style" as const }),
        }}
      >
        {renderRow(row, i, { isActive })}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      role={role}
      aria-rowcount={rows.length}
      aria-colcount={colCount}
      aria-label={ariaLabel}
      aria-activedescendant={
        activeIndex >= 0 && activeIndex < rows.length ? `${gridId}-row-${activeIndex}` : undefined
      }
      tabIndex={0}
      data-testid={testId}
      onScroll={handleScroll}
      onKeyDown={handleKeyDown}
      className={clsx("relative h-full w-full overflow-y-auto overflow-x-hidden outline-none", className)}
      style={{
        ...(explicitHeight !== undefined ? { height: explicitHeight } : undefined),
        ...style,
      }}
    >
      {rows.length === 0 ? (
        emptyState ?? <div className="p-4 text-sm text-tc-text-muted">Empty file</div>
      ) : (
        <div
          ref={spacerRef}
          data-testid="virtual-spacer"
          style={{
            position: "relative",
            width: "100%",
            height: scrollMetrics.domHeight,
          }}
        >
          {renderedRows}
          {renderOverlay && (
            // The inline editor lives in the grid; wrap it so the grid's only children are rows.
            <div role="row" style={{ display: "contents" }}>
              <div role="gridcell" style={{ display: "contents" }}>
                {renderOverlay({
                  getRowGeometry(index: number) {
                    if (index < 0 || index >= rows.length) return null;
                    const rowOffset = model.offsetForIndex(index);
                    const top = scrollMetrics.compressed
                      ? domScrollTop + (rowOffset - clampedVirtualTop)
                      : rowOffset;
                    return { top, height: model.heightOf(index) };
                  },
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
