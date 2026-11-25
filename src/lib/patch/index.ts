export {
  formatHunk,
  parsePatch,
  patchStats,
  reversePatchHunk,
  unquotePath,
  type PatchDiagnostic,
  type PatchFile,
  type PatchFileMeta,
  type PatchHunk,
  type PatchLine,
  type PatchLineKind,
  type PatchSet,
} from "./parse";
export { ancestorsOf, defaultStrip, MAX_STRIP, resolvePatchPath, type ResolvedPatchPath } from "./paths";
export {
  applyPatchFile,
  DEFAULT_APPLY_OPTIONS,
  type ApplyOptions,
  type ApplyResult,
  type HunkResult,
  type HunkStatus,
  type RejectFile,
} from "./apply";
export {
  buildSideBySideHunkRows,
  buildUnifiedDiffPreview,
  type SideBySideCollapsedRow,
  type SideBySidePatchLineRow,
  type SideBySidePatchRow,
} from "./sideBySide";
export {
  commitPatchPlan,
  PatchApplyError,
  planPatchApply,
  verifyPathWithinRoot,
  type CommitPatchOptions,
  type PatchApplyErrorCode,
  type PatchApplyPlan,
  type PatchCommitSummary,
  type PatchFileAction,
  type PatchFilePlan,
  type PatchFileStatus,
  type PlanPatchOptions,
  type TargetSnapshot,
} from "./executor";
