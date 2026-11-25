import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { clsx } from "clsx";
import {
  VirtualHeightModel,
  computeScrollMetrics,
  computeScrollTarget,
  domToVirtualScrollTop,
  virtualToDomScrollTop,
} from "@/components/virtual";
import {
  byteToChar,
  byteToHexLower,
  formatOffset,
  isOffsetDifferent,
  lookupShiftAt,
  rowHasDifference,
  type ByteRange,
  type HexSearchMatch,
  type HexShift,
  type HexSource,
} from "@/lib/hex";

export const HEX_ROW_HEIGHT = 24;
const HEX_OVERSCAN = 10;

export interface HexVirtualPaneHandle {
  scrollToRow(rowIndex: number, align?: "start" | "center" | "nearest"): void;
  scrollToByteOffset(byteOffset: number, align?: "start" | "center" | "nearest"): void;
  getVisibleRange(): { start: number; end: number };
  getScrollTop(): number;
}

export interface HexVirtualPaneProps {
  ref?: React.Ref<HexVirtualPaneHandle>;
  leftSource: HexSource | null;
  rightSource: HexSource | null;
  /** Incrementing token to force re-reading visible bytes after patches/reloads. */
  dataVersion: number;
  bytesPerRow: number;
  offsetWidth: 8 | 16;
  offsetMode: "hex" | "dec";
  latin1: boolean;
  differences: readonly ByteRange[];
  shifts: readonly HexShift[];
  activeSide: "left" | "right";
  cursorOffset: number;
  selectionStart: number | null;
  selectionEnd: number | null;
  activeMatch: HexSearchMatch | null;
  leftDirtyOffsets: ReadonlySet<number>;
  rightDirtyOffsets: ReadonlySet<number>;
  pendingNibble: string | null;
  editable: boolean;
  onSelectByte: (side: "left" | "right", offset: number, extendSelection: boolean) => void;
  onDragExtend?: (side: "left" | "right", offset: number) => void;
  onHexDigitInput?: (digit: string) => void;
  onCancelEditNibble?: () => void;
  onNavigateOffset?: (nextOffset: number, extendSelection: boolean) => void;
  onVisibleBytesChange?: (info: {
    startOffset: number;
    leftBytes: Uint8Array;
    rightBytes: Uint8Array;
  }) => void;
  onScrollTopChange?: (scrollTop: number) => void;
  initialScrollTop?: number;
}

interface WindowSlice {
  startOffset: number;
  left: Uint8Array;
  right: Uint8Array;
}

const EMPTY_BYTES = new Uint8Array(0);

export function HexVirtualPane({
  ref,
  leftSource,
  rightSource,
  dataVersion,
  bytesPerRow,
  offsetWidth,
  offsetMode,
  latin1,
  differences,
  shifts,
  activeSide,
  cursorOffset,
  selectionStart,
  selectionEnd,
  activeMatch,
  leftDirtyOffsets,
  rightDirtyOffsets,
  pendingNibble,
  editable,
  onSelectByte,
  onDragExtend,
  onHexDigitInput,
  onCancelEditNibble,
  onNavigateOffset,
  onVisibleBytesChange,
  onScrollTopChange,
  initialScrollTop,
}: HexVirtualPaneProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const spacerRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef<"left" | "right" | null>(null);
  const restoredScrollRef = useRef(false);

  const hasLeft = leftSource !== null;
  const hasRight = rightSource !== null;
  const leftSize = leftSource?.size ?? 0;
  const rightSize = rightSource?.size ?? 0;
  const maxSize = Math.max(leftSize, rightSize);
  const rowCount = maxSize === 0 ? 0 : Math.ceil(maxSize / bytesPerRow);

  const [viewportHeight, setViewportHeight] = useState(500);
  const virtualScrollTopRef = useRef(0);
  const [, setScrollTick] = useState(0);
  const [windowSlice, setWindowSlice] = useState<WindowSlice>({
    startOffset: 0,
    left: EMPTY_BYTES,
    right: EMPTY_BYTES,
  });

  // Zero-allocation fixed-height layout model (handles 67M+ rows for 1 GiB files in O(1)).
  const model = useMemo(() => new VirtualHeightModel(rowCount, HEX_ROW_HEIGHT), [rowCount]);
  const totalHeight = model.totalHeight();
  const scrollMetrics = computeScrollMetrics(totalHeight, viewportHeight);
  const clampedVirtualTop = Math.max(
    0,
    Math.min(Math.max(0, totalHeight - viewportHeight), virtualScrollTopRef.current)
  );
  const range = model.getRange(clampedVirtualTop, viewportHeight, HEX_OVERSCAN);
  const lastRangeRef = useRef(range);
  lastRangeRef.current = range;

  // Measure viewport height via ResizeObserver.
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    if (typeof ResizeObserver === "undefined") return;
    let raf = 0;
    const ro = new ResizeObserver((entries) => {
      const h = Math.round(entries[0]?.contentRect.height ?? 0);
      if (h > 0) {
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => setViewportHeight(h));
      }
    });
    ro.observe(el);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, []);

  const applyVirtualScrollTop = useCallback(
    (nextVirtualTop: number, notify = true) => {
      const total = model.totalHeight();
      const metrics = computeScrollMetrics(total, viewportHeight);
      const maxVirtual = Math.max(0, total - viewportHeight);
      const clamped = Math.max(0, Math.min(maxVirtual, nextVirtualTop));
      virtualScrollTopRef.current = clamped;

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
    [model, viewportHeight, onScrollTopChange]
  );

  // Restore saved scroll position once rowCount is known.
  useEffect(() => {
    if (restoredScrollRef.current || rowCount === 0) return;
    restoredScrollRef.current = true;
    if (typeof initialScrollTop === "number" && initialScrollTop > 0) {
      applyVirtualScrollTop(initialScrollTop, false);
    }
  }, [rowCount, initialScrollTop, applyVirtualScrollTop]);

  const scrollToRow = useCallback(
    (rowIndex: number, align: "start" | "center" | "nearest" = "nearest") => {
      if (rowCount === 0) return;
      const target = computeScrollTarget(
        model,
        rowIndex,
        viewportHeight,
        virtualScrollTopRef.current,
        align
      );
      applyVirtualScrollTop(target, true);
    },
    [rowCount, model, viewportHeight, applyVirtualScrollTop]
  );

  const scrollToByteOffset = useCallback(
    (byteOffset: number, align: "start" | "center" | "nearest" = "center") => {
      const rowIndex = Math.max(0, Math.min(rowCount - 1, Math.floor(byteOffset / bytesPerRow)));
      scrollToRow(rowIndex, align);
    },
    [rowCount, bytesPerRow, scrollToRow]
  );

  useImperativeHandle(
    ref,
    () => ({
      scrollToRow,
      scrollToByteOffset,
      getVisibleRange: () => ({
        start: lastRangeRef.current.visibleStart,
        end: lastRangeRef.current.visibleEnd,
      }),
      getScrollTop: () => virtualScrollTopRef.current,
    }),
    [scrollToRow, scrollToByteOffset]
  );

  // Load only the visible + overscanned byte slice from LRU-backed HexSources.
  const winStartOffset = range.start * bytesPerRow;
  const winByteLength = Math.max(0, (range.end - range.start) * bytesPerRow);

  useEffect(() => {
    let cancelled = false;
    if (winByteLength === 0) {
      setWindowSlice({ startOffset: 0, left: EMPTY_BYTES, right: EMPTY_BYTES });
      return;
    }

    // Account for any shift affecting right-side window reads.
    const readLen = winByteLength + 16; // extra 16 bytes for endian inspection at bottom row
    void Promise.all([
      leftSource ? leftSource.read(winStartOffset, readLen) : Promise.resolve(EMPTY_BYTES),
      rightSource ? rightSource.read(winStartOffset, readLen) : Promise.resolve(EMPTY_BYTES),
    ]).then(([lBytes, rBytes]) => {
      if (cancelled) return;
      setWindowSlice({ startOffset: winStartOffset, left: lBytes, right: rBytes });
      onVisibleBytesChange?.({
        startOffset: winStartOffset,
        leftBytes: lBytes,
        rightBytes: rBytes,
      });
    });

    return () => {
      cancelled = true;
    };
  }, [leftSource, rightSource, winStartOffset, winByteLength, dataVersion, onVisibleBytesChange]);

  // Global mouseup to stop drag-selection cleanly.
  useEffect(() => {
    const onUp = () => {
      draggingRef.current = null;
    };
    window.addEventListener("mouseup", onUp);
    return () => window.removeEventListener("mouseup", onUp);
  }, []);

  const handleScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      const domTop = e.currentTarget.scrollTop;
      const metrics = computeScrollMetrics(model.totalHeight(), viewportHeight);
      const nextVirtual = domToVirtualScrollTop(domTop, metrics);
      virtualScrollTopRef.current = nextVirtual;
      onScrollTopChange?.(nextVirtual);

      const nextRange = model.getRange(nextVirtual, viewportHeight, HEX_OVERSCAN);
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
    [model, viewportHeight, onScrollTopChange]
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (maxSize === 0) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT")
      ) {
        return;
      }
      if (e.altKey || e.ctrlKey || e.metaKey) return;

      if (e.key === "Escape") {
        onCancelEditNibble?.();
        return;
      }

      if (editable && /^[0-9a-fA-F]$/.test(e.key)) {
        e.preventDefault();
        onHexDigitInput?.(e.key.toLowerCase());
        return;
      }

      const maxByte = Math.max(0, maxSize - 1);
      const pageRows = Math.max(1, Math.floor(viewportHeight / HEX_ROW_HEIGHT) - 1);
      let next: number | null = null;

      switch (e.key) {
        case "ArrowRight":
          next = Math.min(maxByte, cursorOffset + 1);
          break;
        case "ArrowLeft":
          next = Math.max(0, cursorOffset - 1);
          break;
        case "ArrowDown":
          next = Math.min(maxByte, cursorOffset + bytesPerRow);
          break;
        case "ArrowUp":
          next = Math.max(0, cursorOffset - bytesPerRow);
          break;
        case "PageDown":
          next = Math.min(maxByte, cursorOffset + pageRows * bytesPerRow);
          break;
        case "PageUp":
          next = Math.max(0, cursorOffset - pageRows * bytesPerRow);
          break;
        case "Home":
          next = 0;
          break;
        case "End":
          next = maxByte;
          break;
        default:
          return;
      }

      if (next !== null) {
        e.preventDefault();
        onNavigateOffset?.(next, e.shiftKey);
        scrollToByteOffset(next, "nearest");
      }
    },
    [
      maxSize,
      editable,
      cursorOffset,
      bytesPerRow,
      viewportHeight,
      onCancelEditNibble,
      onHexDigitInput,
      onNavigateOffset,
      scrollToByteOffset,
    ]
  );

  const selMin =
    selectionStart !== null && selectionEnd !== null
      ? Math.min(selectionStart, selectionEnd)
      : null;
  const selMax =
    selectionStart !== null && selectionEnd !== null
      ? Math.max(selectionStart, selectionEnd)
      : null;

  const domScrollTop = virtualToDomScrollTop(clampedVirtualTop, scrollMetrics);
  const paneMinWidth = useMemo(() => {
    const addrCh = offsetMode === "dec" ? (offsetWidth === 16 ? 13 : 11) : offsetWidth + 1;
    const hexCh = bytesPerRow * 3 + Math.floor(bytesPerRow / 8);
    const asciiCh = bytesPerRow + 2;
    return Math.ceil((addrCh + hexCh + asciiCh + 5) * 7.8);
  }, [bytesPerRow, offsetWidth, offsetMode]);

  const totalMinWidth = hasLeft && hasRight ? paneMinWidth * 2 + 2 : paneMinWidth;

  const renderSidePane = (
    side: "left" | "right",
    rowStart: number,
    sideSize: number,
    bytes: Uint8Array,
    dirtySet: ReadonlySet<number>,
    rowDiff: boolean,
    rowShift: HexShift | null
  ) => {
    const relBase = rowStart - windowSlice.startOffset;
    const hexCells: React.ReactNode[] = [];
    const asciiCells: React.ReactNode[] = [];

    for (let col = 0; col < bytesPerRow; col++) {
      const absOff = rowStart + col;
      const inFile = absOff < sideSize;
      const bufIdx = relBase + col;
      const hasByte = inFile && bufIdx >= 0 && bufIdx < bytes.byteLength;
      const b = hasByte ? bytes[bufIdx] : null;

      const isCursor = activeSide === side && absOff === cursorOffset;
      const isSelected =
        activeSide === side && selMin !== null && selMax !== null && absOff >= selMin && absOff <= selMax;
      const isDiff = hasLeft && hasRight && isOffsetDifferent(absOff, differences);
      const isShifted = !isDiff && rowShift !== null && inFile;
      const isDirty = dirtySet.has(absOff);
      const isMatch =
        activeMatch !== null &&
        absOff >= activeMatch.offset &&
        absOff < activeMatch.offset + activeMatch.length;

      const displayHex =
        isCursor && pendingNibble !== null && inFile
          ? `${pendingNibble}_`
          : b !== null
            ? byteToHexLower(b)
            : "  ";

      const cellClass = clsx(
        "inline-block w-[2.1ch] text-center cursor-pointer select-none",
        col > 0 && col % 8 === 0 && "ml-1.5",
        isDiff && "hex-byte-diff",
        !isDiff && isShifted && "hex-byte-shifted",
        isDirty && "hex-byte-dirty",
        isMatch && "hex-byte-match",
        isSelected && "hex-byte-selected",
        isCursor && "hex-byte-cursor",
        !inFile && "text-bc-text-muted/30 cursor-default"
      );

      hexCells.push(
        <span
          key={col}
          data-hex-cell={inFile ? "true" : undefined}
          data-side={side}
          data-offset={absOff}
          data-diff={isDiff ? "true" : undefined}
          data-shifted={isShifted ? "true" : undefined}
          data-dirty={isDirty ? "true" : undefined}
          className={cellClass}
          onMouseDown={(e) => {
            if (!inFile) return;
            e.preventDefault();
            containerRef.current?.focus();
            draggingRef.current = side;
            onSelectByte(side, absOff, e.shiftKey);
          }}
          onMouseEnter={() => {
            if (!inFile || draggingRef.current !== side) return;
            onDragExtend?.(side, absOff);
          }}
        >
          {displayHex}
        </span>
      );
      if (col < bytesPerRow - 1) {
        hexCells.push(" ");
      }

      asciiCells.push(
        <span
          key={col}
          data-ascii-cell={inFile ? "true" : undefined}
          data-side={side}
          data-offset={absOff}
          className={clsx(
            "inline-block w-[1ch] text-center cursor-pointer select-none",
            isDiff && "hex-byte-diff",
            !isDiff && isShifted && "hex-byte-shifted",
            isDirty && "hex-byte-dirty",
            isMatch && "hex-byte-match",
            isSelected && "hex-byte-selected",
            isCursor && "hex-byte-cursor",
            b !== null && (b < 0x20 || b > 0x7e) && !(latin1 && b >= 0xa0) && "text-bc-text-muted/60"
          )}
          onMouseDown={(e) => {
            if (!inFile) return;
            e.preventDefault();
            containerRef.current?.focus();
            draggingRef.current = side;
            onSelectByte(side, absOff, e.shiftKey);
          }}
          onMouseEnter={() => {
            if (!inFile || draggingRef.current !== side) return;
            onDragExtend?.(side, absOff);
          }}
        >
          {b !== null ? byteToChar(b, latin1) : " "}
        </span>
      );
    }

    return (
      <div
        className={clsx(
          "flex flex-1 min-w-0 items-center px-2 font-mono text-xs leading-6 whitespace-pre",
          rowDiff && "hex-row-diff",
          !rowDiff && rowShift !== null && "hex-row-shifted"
        )}
        style={{ minWidth: paneMinWidth }}
      >
        <span
          className="shrink-0 select-none pr-3 text-bc-text-muted tabular-nums"
          data-offset-col={side}
        >
          {formatOffset(rowStart, offsetWidth, offsetMode)}
        </span>
        <span className="shrink-0 pr-3" data-hex-row={side}>
          {hexCells}
        </span>
        <span className="shrink-0 border-l border-bc-border/60 pl-2" data-ascii-row={side}>
          {asciiCells}
        </span>
        {rowShift !== null && side === "right" && (
          <span
            className="ml-2 shrink-0 rounded bg-bc-accent/15 px-1 text-[10px] text-bc-accent"
            title={`Shifted by ${rowShift.delta > 0 ? "+" : ""}${rowShift.delta} bytes`}
          >
            {rowShift.delta > 0 ? `+${rowShift.delta}` : rowShift.delta}
          </span>
        )}
      </div>
    );
  };

  const renderedRows: React.ReactNode[] = [];
  for (let r = range.start; r < range.end; r++) {
    const rowStart = r * bytesPerRow;
    const rowEnd = rowStart + bytesPerRow;
    const rowOffsetPx = model.offsetForIndex(r);
    const domY = scrollMetrics.compressed
      ? domScrollTop + (rowOffsetPx - clampedVirtualTop)
      : rowOffsetPx;
    const rowDiff = hasLeft && hasRight && rowHasDifference(rowStart, rowEnd, differences);
    const rowShift = hasLeft && hasRight ? lookupShiftAt(rowStart, shifts) : null;

    renderedRows.push(
      <div
        key={r}
        role="row"
        aria-rowindex={r + 1}
        data-hex-row-index={r}
        data-row-offset={rowStart}
        className="flex divide-x divide-bc-border border-b border-bc-border/20"
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          height: HEX_ROW_HEIGHT,
          transform: `translate3d(0, ${domY}px, 0)`,
          contain: "strict",
        }}
      >
        {hasLeft &&
          renderSidePane(
            "left",
            rowStart,
            leftSize,
            windowSlice.left,
            leftDirtyOffsets,
            rowDiff,
            rowShift
          )}
        {hasRight &&
          renderSidePane(
            "right",
            rowStart,
            rightSize,
            windowSlice.right,
            rightDirtyOffsets,
            rowDiff,
            rowShift
          )}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      role="grid"
      aria-label="Hex comparison grid"
      aria-rowcount={rowCount}
      aria-colcount={hasLeft && hasRight ? 6 : 3}
      tabIndex={0}
      data-testid="hex-virtual-grid"
      onScroll={handleScroll}
      onKeyDown={handleKeyDown}
      className="relative flex-1 overflow-auto bg-bc-bg outline-none"
    >
      {/* Column header */}
      <div
        className="sticky top-0 z-10 flex divide-x divide-bc-border border-b border-bc-border bg-bc-panel/95 font-mono text-[11px] font-semibold text-bc-text-muted backdrop-blur-sm"
        style={{ minWidth: totalMinWidth }}
      >
        {hasLeft && (
          <div className="flex flex-1 items-center px-2 py-1" style={{ minWidth: paneMinWidth }}>
            <span className="shrink-0 pr-3" style={{ width: `${(offsetMode === "dec" ? (offsetWidth === 16 ? 13 : 11) : offsetWidth) + 2}ch` }}>
              Offset
            </span>
            <span className="shrink-0 pr-3">
              Hex (Left{editable && activeSide === "left" ? " · Editing" : ""})
            </span>
            <span className="ml-auto shrink-0 pl-2">
              {latin1 ? "Latin-1" : "ASCII"}
            </span>
          </div>
        )}
        {hasRight && (
          <div className="flex flex-1 items-center px-2 py-1" style={{ minWidth: paneMinWidth }}>
            <span className="shrink-0 pr-3" style={{ width: `${(offsetMode === "dec" ? (offsetWidth === 16 ? 13 : 11) : offsetWidth) + 2}ch` }}>
              Offset
            </span>
            <span className="shrink-0 pr-3">
              Hex (Right{editable && activeSide === "right" ? " · Editing" : ""})
            </span>
            <span className="ml-auto shrink-0 pl-2">
              {latin1 ? "Latin-1" : "ASCII"}
            </span>
          </div>
        )}
      </div>

      {rowCount === 0 ? (
        <div className="flex h-40 items-center justify-center text-sm text-bc-text-muted">
          Empty file (0 bytes)
        </div>
      ) : (
        <div
          ref={spacerRef}
          data-testid="hex-virtual-spacer"
          style={{
            position: "relative",
            width: "100%",
            minWidth: totalMinWidth,
            height: scrollMetrics.domHeight,
          }}
        >
          {renderedRows}
        </div>
      )}
    </div>
  );
}
