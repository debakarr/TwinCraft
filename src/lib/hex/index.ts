export {
  COMPLETE_ALIGN_MAX_BYTES,
  DEFAULT_HEX_DIFF_OPTIONS,
  LARGE_FILE_WARN_BYTES,
  type ByteBaseInfo,
  type BytePatch,
  type ByteRange,
  type EndianInspection,
  type HexAlignment,
  type HexBytesPerRow,
  type HexCopyFormat,
  type HexDiffOptions,
  type HexDiffRegionSummary,
  type HexDiffResult,
  type HexEndian,
  type HexEvaluatedField,
  type HexPattern,
  type HexSearchMatch,
  type HexSearchMode,
  type HexSearchResult,
  type HexShift,
  type HexSource,
  type HexStructField,
  type HexStructFieldType,
  type HexStructSchema,
  type HexWordSize,
} from "./types";

export {
  BufferHexSource,
  DEFAULT_HEX_CACHE_CAP_BYTES,
  DEFAULT_HEX_CHUNK_SIZE,
  FileHexSource,
  PatchedHexSource,
  SyntheticHexSource,
  type FileHexSourceOptions,
  type FileHexSourceStats,
} from "./source";

export {
  DEFAULT_HEX_DIFF_TIMEOUT_MS,
  FAST_LOOKAHEAD_BYTES,
  FAST_WINDOW_BYTES,
  HEX_DIFF_CHUNK_BYTES,
  diffHexSources,
  findAdjacentDiffRange,
  isOffsetDifferent,
  lookupShiftAt,
  pushMergedRange,
  rowHasDifference,
  type HexDiffHooks,
} from "./diff";

export {
  decodeEndianValues,
  formatByteBases,
  formatFloat,
  parseOffsetInput,
  type ParseOffsetResult,
} from "./endian";

export {
  byteToChar,
  byteToHexLower,
  byteToHexUpper,
  bytesToBase64,
  computeEntropy,
  formatOffset,
  formatSelectionCopy,
} from "./format";

export {
  DEFAULT_MAX_SEARCH_MATCHES,
  DEFAULT_SEARCH_CHUNK_BYTES,
  InvalidHexPatternError,
  compileHexPattern,
  searchHexSource,
  type CompiledHexPattern,
  type HexSearchOptions,
} from "./search";

export {
  BUILTIN_STRUCT_SCHEMAS,
  buildDiffRegionSummary,
  detectStructSchema,
  evaluateStructSchema,
} from "./structure";
