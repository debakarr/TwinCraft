import {
  COMPLETE_ALIGN_MAX_BYTES,
  DEFAULT_HEX_DIFF_OPTIONS,
  type ByteRange,
  type HexDiffOptions,
  type HexDiffResult,
  type HexShift,
  type HexSource,
} from "./types";

export const HEX_DIFF_CHUNK_BYTES = 64 * 1024; // 64 KiB
export const FAST_LOOKAHEAD_BYTES = 64 * 1024; // 64 KiB
export const FAST_WINDOW_BYTES = 64;
export const DEFAULT_HEX_DIFF_TIMEOUT_MS = 10_000;

export interface HexDiffHooks {
  checkCancelled?: () => void;
  onProgress?: (done: number, total: number, phase: string) => void;
  timeoutMs?: number;
}

function buildIgnoreTable(ignoreValues?: number[]): Uint8Array | null {
  if (!ignoreValues || ignoreValues.length === 0) return null;
  const table = new Uint8Array(256);
  for (const v of ignoreValues) {
    if (Number.isInteger(v) && v >= 0 && v <= 255) {
      table[v] = 1;
    }
  }
  return table;
}

function bytesMatch(a: number, b: number, ignore: Uint8Array | null): boolean {
  if (a === b) return true;
  if (!ignore) return false;
  return ignore[a] === 1 || ignore[b] === 1;
}

/** Append or merge a differing range into a sorted range list. */
export function pushMergedRange(ranges: ByteRange[], offset: number, length: number): void {
  if (length <= 0) return;
  const last = ranges[ranges.length - 1];
  if (last && offset <= last.offset + last.length) {
    const newEnd = Math.max(last.offset + last.length, offset + length);
    last.length = newEnd - last.offset;
  } else {
    ranges.push({ offset, length });
  }
}

/** O(log D) check whether a byte offset falls inside any differing range. */
export function isOffsetDifferent(offset: number, differences: readonly ByteRange[]): boolean {
  let lo = 0;
  let hi = differences.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const r = differences[mid];
    if (offset < r.offset) {
      hi = mid - 1;
    } else if (offset >= r.offset + r.length) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

/** O(log D) check whether any byte in `[rowStart, rowEnd)` differs. */
export function rowHasDifference(
  rowStart: number,
  rowEnd: number,
  differences: readonly ByteRange[]
): boolean {
  let lo = 0;
  let hi = differences.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const r = differences[mid];
    const rEnd = r.offset + r.length;
    if (rEnd <= rowStart) {
      lo = mid + 1;
    } else if (r.offset >= rowEnd) {
      hi = mid - 1;
    } else {
      return true;
    }
  }
  return false;
}

/**
 * Find the next or previous differing range relative to `cursorOffset`.
 * Navigates every range including a single-byte diff at the very last byte.
 */
export function findAdjacentDiffRange(
  cursorOffset: number,
  differences: readonly ByteRange[],
  direction: "next" | "prev"
): ByteRange | null {
  if (differences.length === 0) return null;

  if (direction === "next") {
    let lo = 0;
    let hi = differences.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (differences[mid].offset <= cursorOffset) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo < differences.length ? differences[lo] : null;
  }

  // Previous difference: strictly before cursorOffset.
  let lo = 0;
  let hi = differences.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (differences[mid].offset < cursorOffset) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo > 0 ? differences[lo - 1] : null;
}

/**
 * Return the active shift whose `leftOffset <= offset`, or `null` if unshifted.
 */
export function lookupShiftAt(offset: number, shifts: readonly HexShift[]): HexShift | null {
  if (shifts.length === 0) return null;
  let lo = 0;
  let hi = shifts.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (shifts[mid].leftOffset <= offset) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (found < 0) return null;
  const s = shifts[found];
  return s.delta !== 0 ? s : null;
}

/**
 * Alignment "none": O(n) time, O(1) extra memory (two 64 KiB chunk buffers).
 * Compares identical offsets from `startLeft` / `startRight` up to EOF.
 */
async function diffNoneRange(
  left: HexSource,
  right: HexSource,
  ignore: Uint8Array | null,
  hooks: HexDiffHooks | undefined,
  differences: ByteRange[],
  startOffset = 0,
  initialIdentical = 0,
  initialDifferent = 0
): Promise<{ identicalBytes: number; differentBytes: number }> {
  const minSize = Math.min(left.size, right.size);
  const maxSize = Math.max(left.size, right.size);
  let identicalBytes = initialIdentical;
  let differentBytes = initialDifferent;

  let offset = startOffset;
  let openDiffStart = -1;
  let chunkIndex = 0;

  while (offset < minSize) {
    hooks?.checkCancelled?.();
    const len = Math.min(HEX_DIFF_CHUNK_BYTES, minSize - offset);
    const [lBuf, rBuf] = await Promise.all([left.read(offset, len), right.read(offset, len)]);
    const n = Math.min(lBuf.byteLength, rBuf.byteLength);
    if (n === 0) break;

    if (!ignore) {
      // Fast tight inner loop for the common case (no ignoreValues).
      for (let i = 0; i < n; i++) {
        if (lBuf[i] === rBuf[i]) {
          identicalBytes++;
          if (openDiffStart !== -1) {
            pushMergedRange(differences, openDiffStart, offset + i - openDiffStart);
            openDiffStart = -1;
          }
        } else {
          differentBytes++;
          if (openDiffStart === -1) openDiffStart = offset + i;
        }
      }
    } else {
      for (let i = 0; i < n; i++) {
        if (bytesMatch(lBuf[i], rBuf[i], ignore)) {
          identicalBytes++;
          if (openDiffStart !== -1) {
            pushMergedRange(differences, openDiffStart, offset + i - openDiffStart);
            openDiffStart = -1;
          }
        } else {
          differentBytes++;
          if (openDiffStart === -1) openDiffStart = offset + i;
        }
      }
    }

    offset += n;
    chunkIndex++;
    hooks?.onProgress?.(offset, Math.max(1, maxSize), "comparing");
    // Yield cooperatively every 128 chunks (8 MiB) so cancellation stays responsive
    // without adding measurable overhead to 1 GiB scans.
    if (chunkIndex % 128 === 0) {
      await Promise.resolve();
    }
  }

  if (openDiffStart !== -1) {
    pushMergedRange(differences, openDiffStart, offset - openDiffStart);
  }

  if (maxSize > offset) {
    const tailLen = maxSize - offset;
    differentBytes += tailLen;
    pushMergedRange(differences, offset, tailLen);
    hooks?.onProgress?.(maxSize, Math.max(1, maxSize), "comparing");
  }

  return { identicalBytes, differentBytes };
}

/** Rolling hash helpers (32-bit unsigned polynomial hash, base = 257). */
const ROLLING_BASE = 257;

function powMod32(base: number, exp: number): number {
  let result = 1;
  let b = base >>> 0;
  let e = exp;
  while (e > 0) {
    if (e & 1) result = Math.imul(result, b) >>> 0;
    b = Math.imul(b, b) >>> 0;
    e >>>= 1;
  }
  return result >>> 0;
}

function windowsEqual(
  a: Uint8Array,
  aOff: number,
  b: Uint8Array,
  bOff: number,
  len: number,
  ignore: Uint8Array | null
): boolean {
  for (let i = 0; i < len; i++) {
    if (!bytesMatch(a[aOff + i], b[bOff + i], ignore)) return false;
  }
  return true;
}

function chooseResyncWindow(leftAvail: number, rightAvail: number): number {
  const minAvail = Math.min(leftAvail, rightAvail);
  if (minAvail >= FAST_WINDOW_BYTES * 2) return FAST_WINDOW_BYTES;
  if (minAvail >= 32) return 16;
  if (minAvail >= 16) return 8;
  if (minAvail >= 8) return 4;
  return 0;
}

/**
 * Find the closest resynchronization point `(dl, dr)` inside two bounded lookahead
 * windows using a rolling hash. Returns `null` if no match of length `W` exists.
 */
function findResyncPoint(
  lWin: Uint8Array,
  rWin: Uint8Array,
  ignore: Uint8Array | null
): { dl: number; dr: number } | null {
  const W = chooseResyncWindow(lWin.byteLength, rWin.byteLength);
  if (W === 0) return null;

  // Quick check for small in-place substitutions (dl === dr <= 32) so localized
  // overwrites never generate spurious shifts.
  const maxInline = Math.min(32, lWin.byteLength - W, rWin.byteLength - W);
  for (let d = 1; d <= maxInline; d++) {
    if (windowsEqual(lWin, d, rWin, d, W, ignore)) {
      return { dl: d, dr: d };
    }
  }

  // Rolling hash map for left lookahead windows (when no ignoreValues wildcard).
  // With ignoreValues active, fall back to bounded direct scan of small offsets.
  if (ignore) {
    const limitL = Math.min(256, lWin.byteLength - W);
    const limitR = Math.min(256, rWin.byteLength - W);
    let best: { dl: number; dr: number; cost: number } | null = null;
    for (let dl = 0; dl <= limitL; dl++) {
      for (let dr = 0; dr <= limitR; dr++) {
        if (dl === 0 && dr === 0) continue;
        const cost = dl + dr;
        if (best && cost >= best.cost) continue;
        if (windowsEqual(lWin, dl, rWin, dr, W, ignore)) {
          best = { dl, dr, cost };
        }
      }
    }
    return best ? { dl: best.dl, dr: best.dr } : null;
  }

  const highPow = powMod32(ROLLING_BASE, W - 1);
  const leftTable = new Map<number, number[]>();

  let h = 0;
  for (let i = 0; i < W; i++) {
    h = (Math.imul(h, ROLLING_BASE) + lWin[i]) >>> 0;
  }
  const addHash = (hash: number, pos: number) => {
    const list = leftTable.get(hash);
    if (!list) {
      leftTable.set(hash, [pos]);
    } else if (list.length < 4) {
      list.push(pos);
    }
  };
  addHash(h, 0);

  for (let i = 1; i <= lWin.byteLength - W; i++) {
    h = (h - Math.imul(lWin[i - 1], highPow)) >>> 0;
    h = (Math.imul(h, ROLLING_BASE) + lWin[i + W - 1]) >>> 0;
    addHash(h, i);
  }

  let bestDl = -1;
  let bestDr = -1;
  let bestCost = Infinity;

  let rh = 0;
  for (let i = 0; i < W; i++) {
    rh = (Math.imul(rh, ROLLING_BASE) + rWin[i]) >>> 0;
  }

  for (let dr = 0; dr <= rWin.byteLength - W; dr++) {
    if (dr > bestCost) break;
    const candidates = leftTable.get(rh);
    if (candidates) {
      for (let c = 0; c < candidates.length; c++) {
        const dl = candidates[c];
        if (dl === 0 && dr === 0) continue;
        const cost = dl + dr;
        if (cost < bestCost && windowsEqual(lWin, dl, rWin, dr, W, null)) {
          bestDl = dl;
          bestDr = dr;
          bestCost = cost;
          break;
        }
      }
    }
    if (dr < rWin.byteLength - W) {
      rh = (rh - Math.imul(rWin[dr], highPow)) >>> 0;
      rh = (Math.imul(rh, ROLLING_BASE) + rWin[dr + W]) >>> 0;
    }
  }

  return bestDl >= 0 ? { dl: bestDl, dr: bestDr } : null;
}

/**
 * Alignment "fast": scans in bounded windows and resynchronizes after mismatches
 * via rolling hash within a 64 KiB lookahead. Degrades to `"none"` on timeout.
 */
async function diffFastSegment(
  left: HexSource,
  right: HexSource,
  lStartBound: number,
  lEndBound: number,
  rStartBound: number,
  rEndBound: number,
  ignore: Uint8Array | null,
  hooks: HexDiffHooks | undefined,
  deadline: number,
  totalBytes: number,
  differences: ByteRange[],
  shifts: HexShift[],
  state: { identicalBytes: number; differentBytes: number; degraded: boolean; lastDelta: number }
): Promise<void> {
  let lPos = lStartBound;
  let rPos = rStartBound;

  while (lPos < lEndBound && rPos < rEndBound) {
    hooks?.checkCancelled?.();
    if (Date.now() > deadline) {
      state.degraded = true;
      break;
    }

    const lChunkLen = Math.min(HEX_DIFF_CHUNK_BYTES, lEndBound - lPos);
    const rChunkLen = Math.min(HEX_DIFF_CHUNK_BYTES, rEndBound - rPos);
    const [lBuf, rBuf] = await Promise.all([
      left.read(lPos, lChunkLen),
      right.read(rPos, rChunkLen),
    ]);
    const common = Math.min(lBuf.byteLength, rBuf.byteLength);
    if (common === 0) break;

    let i = 0;
    while (i < common && bytesMatch(lBuf[i], rBuf[i], ignore)) {
      i++;
    }

    if (i > 0) {
      state.identicalBytes += i;
      lPos += i;
      rPos += i;
      hooks?.onProgress?.(Math.max(lPos, rPos), Math.max(1, totalBytes), "aligning");
      if (i === common) {
        await Promise.resolve();
        continue;
      }
    }

    // Mismatch begins at (lPos, rPos). Read bounded lookahead windows.
    const lLook = Math.min(FAST_LOOKAHEAD_BYTES, lEndBound - lPos);
    const rLook = Math.min(FAST_LOOKAHEAD_BYTES, rEndBound - rPos);
    const [lWin, rWin] = await Promise.all([left.read(lPos, lLook), right.read(rPos, rLook)]);

    const resync = findResyncPoint(lWin, rWin, ignore);
    if (resync) {
      const span = Math.max(1, Math.max(resync.dl, resync.dr));
      pushMergedRange(differences, lPos, span);
      state.differentBytes += span;

      lPos += resync.dl;
      rPos += resync.dr;

      const delta = rPos - lPos;
      if (delta !== state.lastDelta) {
        shifts.push({ leftOffset: lPos, rightOffset: rPos, delta });
        state.lastDelta = delta;
      }
    } else {
      // No resync in lookahead: consume half lookahead (or remaining) as differing.
      const stepL = Math.min(Math.max(1, lWin.byteLength >> 1), lEndBound - lPos);
      const stepR = Math.min(Math.max(1, rWin.byteLength >> 1), rEndBound - rPos);
      // If remaining fits in one lookahead, consume all of it.
      const consumeL = lEndBound - lPos <= FAST_LOOKAHEAD_BYTES ? lEndBound - lPos : stepL;
      const consumeR = rEndBound - rPos <= FAST_LOOKAHEAD_BYTES ? rEndBound - rPos : stepR;
      const span = Math.max(consumeL, consumeR);
      pushMergedRange(differences, lPos, span);
      state.differentBytes += span;
      lPos += consumeL;
      rPos += consumeR;
    }

    hooks?.onProgress?.(Math.max(lPos, rPos), Math.max(1, totalBytes), "aligning");
    await Promise.resolve();
  }

  // If timed out mid-segment, finish remaining bytes at current offset alignment.
  if (lPos < lEndBound && rPos < rEndBound) {
    while (lPos < lEndBound && rPos < rEndBound) {
      hooks?.checkCancelled?.();
      const len = Math.min(HEX_DIFF_CHUNK_BYTES, lEndBound - lPos, rEndBound - rPos);
      const [lBuf, rBuf] = await Promise.all([left.read(lPos, len), right.read(rPos, len)]);
      const n = Math.min(lBuf.byteLength, rBuf.byteLength);
      if (n === 0) break;
      let runStart = -1;
      for (let i = 0; i < n; i++) {
        if (bytesMatch(lBuf[i], rBuf[i], ignore)) {
          state.identicalBytes++;
          if (runStart !== -1) {
            pushMergedRange(differences, runStart, lPos + i - runStart);
            runStart = -1;
          }
        } else {
          state.differentBytes++;
          if (runStart === -1) runStart = lPos + i;
        }
      }
      if (runStart !== -1) {
        pushMergedRange(differences, runStart, lPos + n - runStart);
      }
      lPos += n;
      rPos += n;
    }
  }

  // Any remaining unmatched bytes on either side within this segment.
  const remL = lEndBound - lPos;
  const remR = rEndBound - rPos;
  if (remL > 0 || remR > 0) {
    const span = Math.max(remL, remR);
    pushMergedRange(differences, lPos, span);
    state.differentBytes += span;
  }
}

interface ContentChunk {
  offset: number;
  length: number;
  hash: number;
}

/**
 * Content-defined chunking (CDC) using a rolling 16-byte fingerprint so
 * insertions/deletions/prepended headers resync chunk boundaries cleanly.
 */
async function buildContentChunks(
  source: HexSource,
  avgBlock: number,
  hooks: HexDiffHooks | undefined,
  deadline: number
): Promise<{ chunks: ContentChunk[]; timedOut: boolean }> {
  const minBlock = Math.max(16, avgBlock >> 2);
  const maxBlock = avgBlock * 4;
  const mask = avgBlock - 1;
  const chunks: ContentChunk[] = [];

  let offset = 0;
  let chunkStart = 0;
  let chunkLen = 0;
  let fnv = 0x811c9dc5;
  let roll = 0;

  while (offset < source.size) {
    hooks?.checkCancelled?.();
    if (Date.now() > deadline) {
      return { chunks, timedOut: true };
    }
    const readLen = Math.min(HEX_DIFF_CHUNK_BYTES, source.size - offset);
    const buf = await source.read(offset, readLen);
    if (buf.byteLength === 0) break;

    for (let i = 0; i < buf.byteLength; i++) {
      const b = buf[i];
      fnv = Math.imul(fnv ^ b, 0x01000193) >>> 0;
      roll = (Math.imul(roll, 31) + b) >>> 0;
      chunkLen++;

      if (chunkLen >= maxBlock || (chunkLen >= minBlock && (roll & mask) === 0)) {
        chunks.push({ offset: chunkStart, length: chunkLen, hash: fnv });
        chunkStart = offset + i + 1;
        chunkLen = 0;
        fnv = 0x811c9dc5;
        roll = 0;
      }
    }

    offset += buf.byteLength;
    await Promise.resolve();
  }

  if (chunkLen > 0) {
    chunks.push({ offset: chunkStart, length: chunkLen, hash: fnv });
  }
  return { chunks, timedOut: false };
}

interface AnchorPair {
  leftOffset: number;
  rightOffset: number;
  length: number;
}

/**
 * Compute Longest Increasing Subsequence (LIS) over right-side offsets to
 * guarantee strictly monotonic anchor pairs. O(K log K).
 */
function monotonicAnchorsLis(candidates: AnchorPair[]): AnchorPair[] {
  const n = candidates.length;
  if (n <= 1) return candidates;

  const tailIdx = new Int32Array(n);
  const prevIdx = new Int32Array(n).fill(-1);
  let len = 0;

  for (let i = 0; i < n; i++) {
    const rOff = candidates[i].rightOffset;
    let lo = 0;
    let hi = len;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (candidates[tailIdx[mid]].rightOffset < rOff) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    if (lo > 0) prevIdx[i] = tailIdx[lo - 1];
    tailIdx[lo] = i;
    if (lo === len) len++;
  }

  const out: AnchorPair[] = new Array(len);
  let k = tailIdx[len - 1];
  for (let i = len - 1; i >= 0; i--) {
    out[i] = candidates[k];
    k = prevIdx[k];
  }
  return out;
}

/**
 * Alignment "complete": byte-level analogue of Patience Diff.
 * Builds content-defined chunks (target 1 KiB), finds unique verified anchors,
 * computes an LIS for strict monotonicity, then runs fast alignment on each gap.
 */
async function diffComplete(
  left: HexSource,
  right: HexSource,
  ignore: Uint8Array | null,
  hooks: HexDiffHooks | undefined,
  deadline: number
): Promise<HexDiffResult> {
  const maxSize = Math.max(left.size, right.size);
  const minSize = Math.min(left.size, right.size);
  const differences: ByteRange[] = [];
  const shifts: HexShift[] = [];
  const state = { identicalBytes: 0, differentBytes: 0, degraded: false, lastDelta: 0 };

  // Refuse complete alignment above 32 MiB budget -> degrade cleanly.
  if (maxSize > COMPLETE_ALIGN_MAX_BYTES) {
    state.degraded = true;
    await diffFastSegment(
      left,
      right,
      0,
      left.size,
      0,
      right.size,
      ignore,
      hooks,
      deadline,
      maxSize,
      differences,
      shifts,
      state
    );
    return {
      leftSize: left.size,
      rightSize: right.size,
      differences,
      shifts,
      identicalBytes: state.identicalBytes,
      differentBytes: state.differentBytes,
      degraded: true,
    };
  }

  // Tiny files (< 64 bytes): direct fast alignment handles them cleanly.
  if (minSize < 64) {
    await diffFastSegment(
      left,
      right,
      0,
      left.size,
      0,
      right.size,
      ignore,
      hooks,
      deadline,
      maxSize,
      differences,
      shifts,
      state
    );
    return {
      leftSize: left.size,
      rightSize: right.size,
      differences,
      shifts,
      identicalBytes: state.identicalBytes,
      differentBytes: state.differentBytes,
      degraded: state.degraded,
    };
  }

  const avgBlock = minSize >= 8192 ? 1024 : minSize >= 1024 ? 256 : 64;
  hooks?.onProgress?.(0, Math.max(1, maxSize), "indexing");

  const [leftCdc, rightCdc] = await Promise.all([
    buildContentChunks(left, avgBlock, hooks, deadline),
    buildContentChunks(right, avgBlock, hooks, deadline),
  ]);

  if (leftCdc.timedOut || rightCdc.timedOut) {
    state.degraded = true;
    const fallback = await diffNoneRange(left, right, ignore, hooks, differences);
    return {
      leftSize: left.size,
      rightSize: right.size,
      differences,
      shifts: [],
      identicalBytes: fallback.identicalBytes,
      differentBytes: fallback.differentBytes,
      degraded: true,
    };
  }

  // Key chunks by `length:hash` and retain only blocks occurring uniquely on both sides.
  const leftCounts = new Map<string, ContentChunk | null>();
  for (const c of leftCdc.chunks) {
    const key = `${c.length}:${c.hash}`;
    leftCounts.set(key, leftCounts.has(key) ? null : c);
  }
  const rightCounts = new Map<string, ContentChunk | null>();
  for (const c of rightCdc.chunks) {
    const key = `${c.length}:${c.hash}`;
    rightCounts.set(key, rightCounts.has(key) ? null : c);
  }

  const verifiedCandidates: AnchorPair[] = [];
  for (const c of leftCdc.chunks) {
    hooks?.checkCancelled?.();
    const key = `${c.length}:${c.hash}`;
    if (leftCounts.get(key) !== c) continue;
    const rChunk = rightCounts.get(key);
    if (!rChunk) continue;
    if (Date.now() > deadline) {
      state.degraded = true;
      break;
    }
    const [lb, rb] = await Promise.all([
      left.read(c.offset, c.length),
      right.read(rChunk.offset, rChunk.length),
    ]);
    if (lb.byteLength === c.length && rb.byteLength === rChunk.length) {
      if (windowsEqual(lb, 0, rb, 0, c.length, ignore)) {
        verifiedCandidates.push({
          leftOffset: c.offset,
          rightOffset: rChunk.offset,
          length: c.length,
        });
      }
    }
  }

  const anchors = monotonicAnchorsLis(verifiedCandidates);

  let prevL = 0;
  let prevR = 0;

  for (const anchor of anchors) {
    hooks?.checkCancelled?.();
    if (anchor.leftOffset < prevL || anchor.rightOffset < prevR) continue;

    if (anchor.leftOffset > prevL || anchor.rightOffset > prevR) {
      await diffFastSegment(
        left,
        right,
        prevL,
        anchor.leftOffset,
        prevR,
        anchor.rightOffset,
        ignore,
        hooks,
        deadline,
        maxSize,
        differences,
        shifts,
        state
      );
    }

    const delta = anchor.rightOffset - anchor.leftOffset;
    if (delta !== state.lastDelta) {
      shifts.push({
        leftOffset: anchor.leftOffset,
        rightOffset: anchor.rightOffset,
        delta,
      });
      state.lastDelta = delta;
    }
    state.identicalBytes += anchor.length;
    prevL = anchor.leftOffset + anchor.length;
    prevR = anchor.rightOffset + anchor.length;
  }

  if (prevL < left.size || prevR < right.size) {
    await diffFastSegment(
      left,
      right,
      prevL,
      left.size,
      prevR,
      right.size,
      ignore,
      hooks,
      deadline,
      maxSize,
      differences,
      shifts,
      state
    );
  }

  return {
    leftSize: left.size,
    rightSize: right.size,
    differences,
    shifts,
    identicalBytes: state.identicalBytes,
    differentBytes: state.differentBytes,
    degraded: state.degraded,
  };
}

/**
 * Compare two `HexSource` streams according to `options.alignment` (`none` | `fast` | `complete`).
 * Runs purely on chunk reads — never materializes full files or per-byte row arrays.
 */
export async function diffHexSources(
  left: HexSource,
  right: HexSource,
  options?: Partial<HexDiffOptions>,
  hooks?: HexDiffHooks
): Promise<HexDiffResult> {
  const opts: HexDiffOptions = { ...DEFAULT_HEX_DIFF_OPTIONS, ...options };
  const ignore = buildIgnoreTable(opts.ignoreValues);
  const timeoutMs = hooks?.timeoutMs ?? DEFAULT_HEX_DIFF_TIMEOUT_MS;
  const deadline = timeoutMs <= 0 ? Date.now() - 1 : Date.now() + timeoutMs;

  hooks?.checkCancelled?.();

  if (opts.alignment === "none") {
    const differences: ByteRange[] = [];
    const { identicalBytes, differentBytes } = await diffNoneRange(
      left,
      right,
      ignore,
      hooks,
      differences
    );
    return {
      leftSize: left.size,
      rightSize: right.size,
      differences,
      shifts: [],
      identicalBytes,
      differentBytes,
      degraded: false,
    };
  }

  if (opts.alignment === "fast") {
    const differences: ByteRange[] = [];
    const shifts: HexShift[] = [];
    const maxSize = Math.max(left.size, right.size);
    const state = { identicalBytes: 0, differentBytes: 0, degraded: false, lastDelta: 0 };
    await diffFastSegment(
      left,
      right,
      0,
      left.size,
      0,
      right.size,
      ignore,
      hooks,
      deadline,
      maxSize,
      differences,
      shifts,
      state
    );
    return {
      leftSize: left.size,
      rightSize: right.size,
      differences,
      shifts,
      identicalBytes: state.identicalBytes,
      differentBytes: state.differentBytes,
      degraded: state.degraded,
    };
  }

  return diffComplete(left, right, ignore, hooks, deadline);
}
