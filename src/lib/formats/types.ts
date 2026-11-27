import type { ComparisonRules } from "@/lib/compare/rules";

export type ViewKind =
  | "folder"
  | "folder-merge"
  | "sync"
  | "text"
  | "merge"
  | "patch"
  | "editor"
  | "hex"
  | "table"
  | "picture"
  | "archive";

export type FormatCategory =
  | "text"
  | "data"
  | "code"
  | "image"
  | "binary"
  | "archive"
  | "document"
  | "custom";

export const FORMAT_CATEGORIES: readonly FormatCategory[] = [
  "text",
  "data",
  "code",
  "image",
  "binary",
  "archive",
  "document",
  "custom",
] as const;

export type DetectionRuleKind =
  | "extension"
  | "filename"
  | "path"
  | "magic"
  | "content"
  | "mime"
  | "size";

export const DETECTION_RULE_KINDS: readonly DetectionRuleKind[] = [
  "extension",
  "filename",
  "path",
  "magic",
  "content",
  "mime",
  "size",
] as const;

export interface DetectionRule {
  id: string;
  kind: DetectionRuleKind;
  /** True includes matching files; false explicitly excludes them. */
  include: boolean;
  /** Weight contributed to candidate score when matched. */
  score: number;
  comment?: string;
  /** Pattern for extension (`*.proto`), filename (`Dockerfile`), path (regex), content (regex), mime (`application/json`). */
  pattern?: string;
  /** Optional regex flags (`i`, `m`, `s`). */
  flags?: string;
  caseSensitive?: boolean;
  /** Byte offset for `magic` signatures. */
  offset?: number;
  /** Hex bytes (`89 50 4E 47`) or ASCII string for `magic`. */
  signature?: string;
  signatureEncoding?: "hex" | "ascii";
  /** Optional hex bitmask for `magic`, same byte length as signature. */
  mask?: string;
  /** Max leading bytes scanned for `magic` or `content` rules (capped at 64 KiB). */
  maxScanBytes?: number;
  /** Minimum byte size for `size` rules. */
  minBytes?: number;
  /** Maximum byte size for `size` rules. */
  maxBytes?: number;
}

export interface FormatDisplayOptions {
  tabWidth?: number;
  columnLine?: number | null;
  showWhitespace?: boolean;
  wordWrap?: boolean;
  showLineNumbers?: boolean;
  fontSize?: number;
  accentColor?: string;
  lineWeights?: "normal" | "bold-diffs" | "compact";
}

export type ConversionFailureMode = "compare-raw" | "show-unsupported" | "fail";

export interface ConversionSpec {
  /** `"builtin"` or `"external"` (or legacy custom converter kind). */
  kind: "builtin" | "external" | string;
  /** Extractor or main-process approved external converter identifier. */
  id?: string;
  timeoutMs?: number;
  maxInputBytes?: number;
  failureMode?: ConversionFailureMode;
  /** Optional converter-specific JSON-serializable options. */
  options?: Record<string, unknown>;
}

export interface FileFormat {
  id: string;
  label: string;
  description?: string;
  category?: FormatCategory;
  icon?: string;
  /** Ordered masks, most specific first. Supports "*", "?", "**". */
  masks: string[];
  /** Optional structured detection rules evaluated alongside `masks`. */
  detection?: DetectionRule[];
  view: ViewKind;
  grammarId?: string;
  tabWidth?: number;
  /** Preferred decode order; detection can override. */
  encodingHint?: string;
  conversion?: ConversionSpec;
  display?: FormatDisplayOptions;
  /** Optional parent format id whose `rules` are inherited before local overrides. */
  parentFormatId?: string;
  rules: Partial<ComparisonRules>;
  /** Higher priority wins when two formats match equally. */
  priority: number;
  builtin: boolean;
  enabled: boolean;
  version?: number;
  updatedAt?: number;
}

export interface FormatOverride {
  formatId?: string;
  rules?: Partial<ComparisonRules>;
  tabWidth?: number;
  encoding?: string;
}

export interface ResolveContext {
  path: string;
  /** First 8 KiB of the file, optional. */
  sample?: Uint8Array;
  override?: FormatOverride;
  mimeType?: string;
  fileSize?: number;
  providerKind?: "local" | "browser" | "archive" | "snapshot";
}

export type BomEncoding = "utf-8" | "utf-16le" | "utf-16be" | "utf-32le" | "utf-32be";

export interface BomInfo {
  encoding: BomEncoding;
  length: number;
}

export interface FormatValidationIssue {
  field: string;
  severity: "error" | "warning" | "info";
  code: string;
  message: string;
  ruleIndex?: number;
}

export interface FormatConflict {
  kind: "extension-tie" | "shadows-builtin" | "unreachable-rule" | "no-detection";
  severity: "warning" | "info";
  formatId: string;
  otherFormatId?: string;
  maskOrPattern?: string;
  ruleIndex?: number;
  message: string;
}

export interface MatchedRuleTrace {
  ruleIndex: number;
  source: "mask" | DetectionRuleKind;
  include: boolean;
  detail: string;
  specificity: number;
  score: number;
}

export interface DetectionCandidateResult {
  format: FileFormat;
  matched: boolean;
  excluded: boolean;
  score: number;
  specificity: number;
  priority: number;
  matchedRules: MatchedRuleTrace[];
  reason: string;
}

export interface DetectionExplanation {
  winner: FileFormat;
  winnerReason: "override" | "user-rule" | "builtin-rule" | "content-sniff" | "fallback";
  view: ViewKind;
  effectiveRules: ComparisonRules;
  effectiveGrammarId?: string;
  scannedBytes: number;
  candidates: DetectionCandidateResult[];
}
