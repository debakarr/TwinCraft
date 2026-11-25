export type {
  InputKind,
  InputSlot,
  NavigationState,
  SessionDescriptor,
  SessionInput,
  ViewAcceptResult,
  ViewDefinition,
  ViewInputSpec,
  ViewKind,
  ViewProps,
  ViewResolveContext,
} from "./types";

export {
  BUILTIN_VIEWS,
  INPUT_SLOTS,
  getView,
  hasMixedFileAndFolder,
  inferInputKind,
  isBinaryContext,
  listCompatibleViews,
  listViews,
  presentInputs,
  registerView,
  resetViews,
  unregisterView,
} from "./registry";

export {
  ViewResolutionError,
  createSession,
  makeSessionInput,
  resolveView,
  type CreateSessionOptions,
  type ViewResolutionErrorCode,
} from "./resolve";

export {
  InvalidSessionUrlError,
  SESSION_URL_ACTION,
  SESSION_URL_SCHEME,
  isSessionUrl,
  parseSessionUrl,
  serializeSessionUrl,
} from "./url";

export {
  DEFAULT_EXPAND_STEP,
  DEFAULT_TEXT_DISPLAY_SETTINGS,
  FONT_FAMILY_OPTIONS,
  NARROW_LAYOUT_BREAKPOINT,
  collapsedKey,
  effectiveFontSize,
  effectiveLineHeight,
  expandCollapsedRange,
  filterMergeSegments,
  findProjectedIndexForOriginalLine,
  matchesMergeVisibility,
  normalizeDisplaySettings,
  originalLineOfDisplayRow,
  projectRows,
  readPersistedDisplaySettings,
  readPersistedMergeVisibility,
  serializeDisplaySettings,
  type DiffVisibility,
  type DisplayRow,
  type FontFamilyOption,
  type MergeSegmentFilterResult,
  type MergeVisibility,
  type TextDisplaySettings,
  type TextLayout,
} from "./textDisplay";

export {
  detectLineEndings,
  eolGlyph,
  eolLabel,
  hasRenderableWhitespace,
  isZeroWidthCode,
  tokenizeWhitespace,
  type LineEndingInfo,
  type LineEndingKind,
  type LineEndingSummary,
  type WhitespacePiece,
  type WhitespacePieceKind,
} from "./whitespace";

export {
  PREVIEW_CSP_REMOTE,
  PREVIEW_CSP_STRICT,
  buildPreviewSrcDoc,
  escapeHtml,
  isPreviewableGrammar,
  renderMarkdownToHtml,
  sanitizeCssText,
  sanitizeHtmlForPreview,
  sanitizePreviewUrl,
  type PreviewSanitizeOptions,
} from "./markupPreview";

export {
  computeAlignmentDetails,
  computeFileInfo,
  computeHexDetails,
  computeTextDetails,
  countLines,
  countWords,
  detectEncodingFromBytes,
  extractProviderScheme,
  summarizeRules,
  type AlignmentDetailsData,
  type FileInfoData,
  type HexDetailsData,
  type HexDumpRow,
  type SideTextStats,
  type TextDetailsData,
} from "./details";
