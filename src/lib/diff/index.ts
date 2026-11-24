export {
  DEFAULT_DIFF_OPTIONS,
  InvalidAlignmentError,
  InvalidDiffPatternError,
  coarseRangeOps,
  coalesceOps,
  mergeDiffOptions,
  type AlignmentCommand,
  type AlignmentErrorCode,
  type ConcreteDiffAlgorithm,
  type DiffAlgorithm,
  type DiffExecutionResult,
  type DiffMeta,
  type DiffOp,
  type DiffOptions,
  type DiffPair,
  type DiffStrategy,
} from "./strategy";
export { myersStrategy, diffMyersRange } from "./myers";
export { patienceStrategy, diffPatienceRange, longestIncreasingMatches } from "./patience";
export { histogramStrategy, diffHistogramRange } from "./histogram";
export { anchorStrategy, diffAnchorRange } from "./anchor";
export {
  computeLineSimilarity,
  compileNeverAlignPatterns,
  pairReplaceBlock,
  type PairBlockParams,
} from "./pairing";
export { resolveAlignments, type ActiveAlignment } from "./alignment";
export { annotateMovedBlocks, MAX_MOVE_DETECT_LINES, MIN_MOVE_NON_EMPTY_LINES } from "./moves";
export {
  computeWordInlineDiff,
  createIntlWordSegmenter,
  getWordSegmenter,
  whitespaceSegmenter,
  type WordSegmenter,
  type WordSegmenterKind,
} from "./wordDiff";
export {
  applyDiffOps,
  diffOpsToArrayChanges,
  getDiffStrategy,
  listDiffStrategies,
  runDiff,
  selectAlgorithm,
  type RunDiffHooks,
} from "./engine";
