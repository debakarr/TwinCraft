/**
 * Wall-clock budgets are tuned on a developer machine. Shared CI runners are
 * several times slower and noisier, so budgets scale up there. The budgets still
 * catch order-of-magnitude regressions; they are not micro-benchmarks.
 */
export const PERF_SCALE = process.env.CI ? 4 : 1;

export function perfBudget(ms: number): number {
  return ms * PERF_SCALE;
}
