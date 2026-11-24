/**
 * Linear-space Myers diff using Myers' middle-snake divide-and-conquer refinement.
 *
 * Guarantees O(N + M) memory (never O(N^2)) by dynamically sizing the forward and
 * reverse diagonal arrays to the actual edit distance D, plus explicit time-budget
 * checks that fall back cleanly to coarse prefix/suffix diff on expiry.
 */
import {
  checkBudgetNow,
  coalesceOps,
  coarseRangeOps,
  createBudgetContext,
  isBudgetExpired,
  type DiffBudgetContext,
  type DiffOp,
  type DiffOptions,
  type DiffStrategy,
} from "./strategy";

interface MiddleSnake {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  d: number;
}

class SnakeBuffer {
  vf: Int32Array;
  vb: Int32Array;
  offset: number;

  constructor(initialMaxD: number) {
    const cap = Math.max(64, initialMaxD);
    this.offset = cap + 1;
    this.vf = new Int32Array(2 * cap + 3);
    this.vb = new Int32Array(2 * cap + 3);
  }

  ensure(d: number): void {
    if (d + 1 < this.offset) return;
    let nextCap = this.offset - 1;
    while (nextCap <= d + 1) nextCap *= 2;
    const nextOffset = nextCap + 1;
    const nextVf = new Int32Array(2 * nextCap + 3);
    const nextVb = new Int32Array(2 * nextCap + 3);
    const shift = nextOffset - this.offset;
    nextVf.set(this.vf, shift);
    nextVb.set(this.vb, shift);
    this.vf = nextVf;
    this.vb = nextVb;
    this.offset = nextOffset;
  }
}

function findMiddleSnake(
  a: readonly string[],
  a0: number,
  n: number,
  b: readonly string[],
  b0: number,
  m: number,
  buf: SnakeBuffer,
  ctx: DiffBudgetContext
): MiddleSnake | null {
  const delta = n - m;
  const odd = (delta & 1) !== 0;
  const maxD = Math.ceil((n + m) / 2);

  buf.ensure(2);
  buf.vf[buf.offset + 1] = 0;
  buf.vb[buf.offset + 1] = 0;

  for (let d = 0; d <= maxD; d++) {
    if (isBudgetExpired(ctx)) return null;
    buf.ensure(d + 1);
    const vf = buf.vf;
    const vb = buf.vb;
    const off = buf.offset;

    // Forward pass
    for (let k = -d; k <= d; k += 2) {
      if ((k & 63) === 0 && isBudgetExpired(ctx)) return null;
      let x: number;
      if (k === -d || (k !== d && vf[off + k - 1] < vf[off + k + 1])) {
        x = vf[off + k + 1];
      } else {
        x = vf[off + k - 1] + 1;
      }
      let y = x - k;
      const x0 = x;
      const y0 = y;
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) {
        x++;
        y++;
        ctx.comparisons++;
      }
      vf[off + k] = x;

      if (odd) {
        const c = delta - k;
        if (c >= -(d - 1) && c <= d - 1) {
          const bx = n - vb[off + c];
          if (x >= bx) {
            return { x0, y0, x1: x, y1: y, d: 2 * d - 1 };
          }
        }
      }
    }

    // Backward pass in reversed coordinates rx = n - x, ry = m - y, c = rx - ry = delta - k
    for (let c = -d; c <= d; c += 2) {
      if ((c & 63) === 0 && isBudgetExpired(ctx)) return null;
      let rx: number;
      if (c === -d || (c !== d && vb[off + c - 1] < vb[off + c + 1])) {
        rx = vb[off + c + 1];
      } else {
        rx = vb[off + c - 1] + 1;
      }
      let ry = rx - c;
      const rx0 = rx;
      const ry0 = ry;
      while (rx < n && ry < m && a[a0 + n - 1 - rx] === b[b0 + m - 1 - ry]) {
        rx++;
        ry++;
        ctx.comparisons++;
      }
      vb[off + c] = rx;

      if (!odd) {
        const k = delta - c;
        if (k >= -d && k <= d) {
          const fx = vf[off + k];
          const bx = n - rx;
          if (fx >= bx) {
            return {
              x0: n - rx,
              y0: m - ry,
              x1: n - rx0,
              y1: m - ry0,
              d: 2 * d,
            };
          }
        }
      }
    }
  }

  return null;
}

function myersDivide(
  a: readonly string[],
  a0: number,
  a1: number,
  b: readonly string[],
  b0: number,
  b1: number,
  buf: SnakeBuffer,
  ctx: DiffBudgetContext,
  out: DiffOp[]
): void {
  // Strip common prefix and suffix in O(min(n, m)).
  let pre = 0;
  let n = a1 - a0;
  let m = b1 - b0;
  while (pre < n && pre < m && a[a0 + pre] === b[b0 + pre]) {
    pre++;
    ctx.comparisons++;
  }
  if (pre > 0) {
    out.push({
      type: "equal",
      leftStart: a0,
      leftEnd: a0 + pre,
      rightStart: b0,
      rightEnd: b0 + pre,
    });
  }

  const sA0 = a0 + pre;
  const sB0 = b0 + pre;
  n -= pre;
  m -= pre;

  let suf = 0;
  while (suf < n && suf < m && a[a1 - 1 - suf] === b[b1 - 1 - suf]) {
    suf++;
    ctx.comparisons++;
  }
  const sA1 = a1 - suf;
  const sB1 = b1 - suf;
  n -= suf;
  m -= suf;

  if (n === 0 && m > 0) {
    out.push({
      type: "insert",
      leftStart: sA0,
      leftEnd: sA0,
      rightStart: sB0,
      rightEnd: sB1,
    });
  } else if (m === 0 && n > 0) {
    out.push({
      type: "delete",
      leftStart: sA0,
      leftEnd: sA1,
      rightStart: sB0,
      rightEnd: sB0,
    });
  } else if (n === 1 && m === 1) {
    // Prefix/suffix stripping guarantees a[sA0] !== b[sB0].
    out.push({
      type: "replace",
      leftStart: sA0,
      leftEnd: sA1,
      rightStart: sB0,
      rightEnd: sB1,
    });
  } else if (n > 0 && m > 0) {
    if (checkBudgetNow(ctx)) {
      out.push(...coarseRangeOps(a, sA0, sA1, b, sB0, sB1, ctx));
    } else {
      const snake = findMiddleSnake(a, sA0, n, b, sB0, m, buf, ctx);
      if (!snake) {
        out.push(...coarseRangeOps(a, sA0, sA1, b, sB0, sB1, ctx));
      } else {
        myersDivide(a, sA0, sA0 + snake.x0, b, sB0, sB0 + snake.y0, buf, ctx, out);
        if (snake.x1 > snake.x0) {
          out.push({
            type: "equal",
            leftStart: sA0 + snake.x0,
            leftEnd: sA0 + snake.x1,
            rightStart: sB0 + snake.y0,
            rightEnd: sB0 + snake.y1,
          });
        }
        myersDivide(a, sA0 + snake.x1, sA1, b, sB0 + snake.y1, sB1, buf, ctx, out);
      }
    }
  }

  if (suf > 0) {
    out.push({
      type: "equal",
      leftStart: sA1,
      leftEnd: a1,
      rightStart: sB1,
      rightEnd: b1,
    });
  }
}

export function diffMyersRange(
  a: readonly string[],
  a0: number,
  a1: number,
  b: readonly string[],
  b0: number,
  b1: number,
  ctx: DiffBudgetContext
): DiffOp[] {
  const out: DiffOp[] = [];
  const buf = new SnakeBuffer(Math.min(1024, a1 - a0 + b1 - b0));
  myersDivide(a, a0, a1, b, b0, b1, buf, ctx, out);
  return coalesceOps(out);
}

export const myersStrategy: DiffStrategy = {
  id: "myers",
  diff(a: readonly string[], b: readonly string[], opts: DiffOptions): DiffOp[] {
    const ctx = createBudgetContext(opts.timeoutMs);
    return diffMyersRange(a, 0, a.length, b, 0, b.length, ctx);
  },
};
