export {
  computeScrollMetrics,
  computeScrollTarget,
  DEFAULT_MAX_CACHED_HEIGHTS,
  domToVirtualScrollTop,
  LruHeightCache,
  MAX_VIRTUAL_SCROLL_HEIGHT,
  VirtualHeightModel,
  virtualToDomScrollTop,
  type ScrollMetrics,
} from "./heightIndex";
export {
  buildDiffGroups,
  buildMergeRows,
  buildProjectedRowsWithMetrics,
  buildRows,
  buildRowsWithMetrics,
  findDiffGroupIndex,
  projectMergeRows,
  rowKeyForDiffLine,
  type BuildDiffGroupsOptions,
  type DiffGroup,
  type MergeRow,
  type MergeRowKind,
  type MergeRowsBundle,
  type ProjectMergeRowsOptions,
  type ProjectedCollapsedRow,
  type ProjectedLineRow,
  type ProjectedMergeRowsBundle,
  type ProjectedRow,
  type ProjectedRowsBundle,
  type TextRow,
  type TextRowKind,
  type TextRowsBundle,
} from "./textRows";
export {
  buildRenderedSegments,
  type BuildSegmentsOptions,
  type RenderedSegment,
} from "./tokenSegments";
export {
  VirtualRows,
  type VirtualOverlayHelpers,
  type VirtualRowItem,
  type VirtualRowMeta,
  type VirtualRowsHandle,
  type VirtualRowsProps,
} from "./VirtualRows";
export { DiffRow, type DiffRowProps } from "./DiffRow";
export { CollapsedRow, type CollapsedRowProps } from "./CollapsedRow";
export { MergeRowView, type MergeResolveChoice, type MergeRowViewProps } from "./MergeRowView";
