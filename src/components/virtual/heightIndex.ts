/**
 * Pure virtualized layout & height-index primitives.
 *
 * Supports two modes:
 * 1. Fixed-height fast path: O(1) memory, O(1) offset/index lookup.
 * 2. Variable-height path: Fenwick tree (Binary Indexed Tree) of height deltas
 *    relative to `defaultRowHeight`, giving O(log n) `offsetForIndex`,
 *    O(log n) `indexForOffset` (via binary lifting), and O(log n) incremental
 *    updates when measured heights change.
 */

/**
 * Safe CSS vertical scroll-height ceiling across Chromium, Firefox, and WebKit.
 * When logical totalHeight exceeds this ceiling (e.g. 1M+ rows), we linearly
 * scale DOM scroll coordinates while keeping visible rows at exact pixel spacing.
 */
export const MAX_VIRTUAL_SCROLL_HEIGHT = 15_000_000;

export const DEFAULT_MAX_CACHED_HEIGHTS = 20_000;

/**
 * Bounded LRU cache for measured row heights keyed by stable `row.key`.
 * Backed by JS `Map` insertion order for O(1) get/set/evict.
 */
export class LruHeightCache {
  private readonly map = new Map<string, number>();
  private readonly maxEntries: number;
  private evicted = false;

  constructor(maxEntries: number = DEFAULT_MAX_CACHED_HEIGHTS) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get size(): number {
    return this.map.size;
  }

  get capacity(): number {
    return this.maxEntries;
  }

  get hasEvicted(): boolean {
    return this.evicted;
  }

  get(key: string): number | undefined {
    const val = this.map.get(key);
    if (val === undefined) return undefined;
    // Refresh recency
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  /**
   * Store a measured height for `key`. Returns the evicted key if the cache
   * exceeded capacity, or `null` otherwise.
   */
  set(key: string, height: number): string | null {
    if (this.map.has(key)) {
      this.map.delete(key);
      this.map.set(key, height);
      return null;
    }
    let evictedKey: string | null = null;
    if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next();
      if (!oldest.done) {
        evictedKey = oldest.value;
        this.map.delete(evictedKey);
        this.evicted = true;
      }
    }
    this.map.set(key, height);
    return evictedKey;
  }

  delete(key: string): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
    this.evicted = false;
  }
}

function highestPowerOfTwo(n: number): number {
  if (n <= 0) return 0;
  return 1 << (31 - Math.clz32(n));
}

/**
 * Layout index mapping between row index and vertical pixel offset.
 * Allocates zero per-row storage on the fixed-height fast path.
 */
export class VirtualHeightModel {
  readonly count: number;
  readonly defaultRowHeight: number;
  private tree: Float64Array | null = null;
  private deltas: Map<number, number> | null = null;
  private readonly maxBit: number;

  constructor(count: number, defaultRowHeight: number) {
    this.count = Math.max(0, count);
    this.defaultRowHeight = Math.max(1, defaultRowHeight);
    this.maxBit = highestPowerOfTwo(this.count);
  }

  /** True while no row deviates from `defaultRowHeight` (O(1) fast path). */
  get isUniform(): boolean {
    return this.tree === null;
  }

  /** Number of rows with a non-default height delta. */
  get customizedCount(): number {
    return this.deltas ? this.deltas.size : 0;
  }

  private ensureTree(): void {
    if (this.tree === null) {
      this.tree = new Float64Array(this.count + 1);
      this.deltas = new Map();
    }
  }

  private addTree(index: number, diff: number): void {
    const tree = this.tree!;
    const n = this.count;
    let i = index + 1;
    while (i <= n) {
      tree[i] += diff;
      i += i & -i;
    }
  }

  private prefixDelta(exclusiveEnd: number): number {
    const tree = this.tree;
    if (!tree) return 0;
    let sum = 0;
    let i = exclusiveEnd;
    while (i > 0) {
      sum += tree[i];
      i -= i & -i;
    }
    return sum;
  }

  /** Height of row `index` in px. */
  heightOf(index: number): number {
    if (index < 0 || index >= this.count) return 0;
    if (!this.deltas) return this.defaultRowHeight;
    return this.defaultRowHeight + (this.deltas.get(index) ?? 0);
  }

  /**
   * Update the height of row `index`. Returns the signed delta (`new - old`),
   * or `0` if unchanged. Runs in O(log n).
   */
  setHeight(index: number, height: number): number {
    if (index < 0 || index >= this.count) return 0;
    const clamped = Math.max(1, Math.round(height));
    const newDelta = clamped - this.defaultRowHeight;
    const oldDelta = this.deltas?.get(index) ?? 0;
    const diff = newDelta - oldDelta;
    if (diff === 0) return 0;

    this.ensureTree();
    if (newDelta === 0) {
      this.deltas!.delete(index);
    } else {
      this.deltas!.set(index, newDelta);
    }
    this.addTree(index, diff);
    return diff;
  }

  /** Reset row `index` back to `defaultRowHeight`. Returns signed delta. */
  resetHeight(index: number): number {
    return this.setHeight(index, this.defaultRowHeight);
  }

  /** Reset all measured deltas, returning to the O(1) uniform fast path. */
  resetAll(): void {
    this.tree = null;
    this.deltas = null;
  }

  /**
   * Pixel offset from top of the list to the top of `index`.
   * Accepts `index === count` to return total height.
   * O(1) on fixed-height fast path, O(log n) when variable heights exist.
   */
  offsetForIndex(index: number): number {
    if (this.count === 0) return 0;
    const clamped = Math.max(0, Math.min(this.count, index));
    if (!this.tree) return clamped * this.defaultRowHeight;
    return clamped * this.defaultRowHeight + this.prefixDelta(clamped);
  }

  /** Total scrollable height of all rows in px. */
  totalHeight(): number {
    return this.offsetForIndex(this.count);
  }

  /**
   * Largest row index `i` in `[0, count - 1]` whose top offset is `<= offset`.
   * O(1) on fixed-height fast path, O(log n) via Fenwick binary lifting otherwise.
   */
  indexForOffset(offset: number): number {
    if (this.count === 0 || offset <= 0) return 0;
    if (!this.tree) {
      return Math.min(this.count - 1, Math.floor(offset / this.defaultRowHeight));
    }
    const tree = this.tree;
    const n = this.count;
    const base = this.defaultRowHeight;
    let pos = 0;
    let acc = 0;
    let bit = this.maxBit;
    while (bit > 0) {
      const next = pos + bit;
      if (next <= n) {
        const blockHeight = bit * base + tree[next];
        if (acc + blockHeight <= offset) {
          pos = next;
          acc += blockHeight;
        }
      }
      bit >>= 1;
    }
    return Math.min(n - 1, pos);
  }

  /**
   * Compute visible and overscanned row range `[start, end)` (half-open)
   * for a viewport at `scrollTop` with height `viewportHeight`.
   */
  getRange(
    scrollTop: number,
    viewportHeight: number,
    overscan: number
  ): { visibleStart: number; visibleEnd: number; start: number; end: number } {
    if (this.count === 0) {
      return { visibleStart: 0, visibleEnd: 0, start: 0, end: 0 };
    }
    const clampedTop = Math.max(0, scrollTop);
    const visibleStart = this.indexForOffset(clampedTop);
    const bottomOffset = clampedTop + Math.max(1, viewportHeight) - 0.001;
    const visibleEnd = Math.min(this.count - 1, this.indexForOffset(bottomOffset));
    const pad = Math.max(0, overscan);
    const start = Math.max(0, visibleStart - pad);
    const end = Math.min(this.count, visibleEnd + pad + 1);
    return { visibleStart, visibleEnd, start, end };
  }
}

export interface ScrollMetrics {
  /** Logical total height of all rows (may exceed browser CSS limits). */
  totalHeight: number;
  /** Physical height given to the DOM spacer element (capped at MAX_VIRTUAL_SCROLL_HEIGHT). */
  domHeight: number;
  /** Multiplier mapping logical scrollTop -> DOM scrollTop (1 when uncompressed). */
  scale: number;
  /** True when scroll compression is active. */
  compressed: boolean;
}

/**
 * Compute physical DOM spacer height and logical <-> DOM scroll scale.
 * When `totalHeight <= maxDomHeight`, `scale === 1` (exact 1:1 pixel mapping).
 */
export function computeScrollMetrics(
  totalHeight: number,
  viewportHeight: number,
  maxDomHeight: number = MAX_VIRTUAL_SCROLL_HEIGHT
): ScrollMetrics {
  const safeTotal = Math.max(0, totalHeight);
  if (safeTotal <= maxDomHeight) {
    return { totalHeight: safeTotal, domHeight: safeTotal, scale: 1, compressed: false };
  }
  const vp = Math.max(1, viewportHeight);
  const logicalMaxScroll = Math.max(1, safeTotal - vp);
  const domMaxScroll = Math.max(1, maxDomHeight - vp);
  return {
    totalHeight: safeTotal,
    domHeight: maxDomHeight,
    scale: domMaxScroll / logicalMaxScroll,
    compressed: true,
  };
}

export function domToVirtualScrollTop(domScrollTop: number, metrics: ScrollMetrics): number {
  if (!metrics.compressed) return Math.max(0, domScrollTop);
  return Math.max(0, domScrollTop / metrics.scale);
}

export function virtualToDomScrollTop(virtualScrollTop: number, metrics: ScrollMetrics): number {
  if (!metrics.compressed) return Math.max(0, virtualScrollTop);
  return Math.max(0, virtualScrollTop * metrics.scale);
}

/**
 * Compute target logical scrollTop to bring `index` into view according to `align`.
 */
export function computeScrollTarget(
  model: VirtualHeightModel,
  index: number,
  viewportHeight: number,
  currentScrollTop: number,
  align: "start" | "center" | "nearest" | "end" = "nearest"
): number {
  if (model.count === 0) return 0;
  const clampedIdx = Math.max(0, Math.min(model.count - 1, index));
  const rowTop = model.offsetForIndex(clampedIdx);
  const rowHeight = model.heightOf(clampedIdx);
  const rowBottom = rowTop + rowHeight;
  const maxScroll = Math.max(0, model.totalHeight() - viewportHeight);

  let target: number;
  switch (align) {
    case "start":
      target = rowTop;
      break;
    case "center":
      target = rowTop - Math.max(0, (viewportHeight - rowHeight) / 2);
      break;
    case "end":
      target = rowBottom - viewportHeight;
      break;
    case "nearest":
      if (rowTop < currentScrollTop) {
        target = rowTop;
      } else if (rowBottom > currentScrollTop + viewportHeight) {
        target = rowBottom - viewportHeight;
      } else {
        target = currentScrollTop;
      }
      break;
  }

  return Math.max(0, Math.min(maxScroll, target));
}
