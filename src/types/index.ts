import type { TokenSpan } from "@/lib/compare/grammar";
import type { ComparisonRules } from "@/lib/compare/rules";
import type { DiffMeta } from "@/lib/diff/strategy";
import type {
  ComparisonDetail,
  ContentTest,
  EntrySideInfo,
  FolderCriteria,
} from "@/lib/folder/criteria";
import type { AlignmentMatchMeta, AlignmentOverride } from "@/lib/folder/alignment";
import type { ViewKind } from "@/lib/formats/registry";

export type ChangeType = "equal" | "inserted" | "deleted" | "modified";

export interface InlineDiff {
  left_start: number;
  left_end: number;
  right_start: number;
  right_end: number;
  left_text: string;
  right_text: string;
}

export interface DiffLine {
  line_number_left: number | null;
  line_number_right: number | null;
  left_content: string | null;
  right_content: string | null;
  content: string;
  change_type: ChangeType;
  inline_diffs: InlineDiff[];
  /** True when this line is annotated as part of a moved block. */
  moved?: boolean;
  /** Shared group identifier linking a moved delete block and its matching insert block. */
  move_group_id?: number;
  /** True when this row's pairing came from a manual alignment command. */
  manual?: boolean;
  /** Syntax token spans for `left_content` (omitted when no grammar or line > 10k chars). */
  left_tokens?: TokenSpan[];
  /** Syntax token spans for `right_content` (omitted when no grammar or line > 10k chars). */
  right_tokens?: TokenSpan[];
  /** True when this changed line differs only in unimportant tokens. */
  unimportant?: boolean;
  /** Unimportant token spans on the left side (for secondary diff styling). */
  left_unimportant?: TokenSpan[];
  /** Unimportant token spans on the right side (for secondary diff styling). */
  right_unimportant?: TokenSpan[];
}

export interface CompareStats {
  equal_lines: number;
  inserted_lines: number;
  deleted_lines: number;
  modified_lines: number;
  /** Count of changed lines whose differences are solely unimportant. */
  unimportant_lines?: number;
  total_left: number;
  total_right: number;
}

export interface TextCompareOptions {
  ignore_whitespace: boolean;
  ignore_case: boolean;
  ignore_blank_lines: boolean;
}

export interface CompareResult {
  lines: DiffLine[];
  stats: CompareStats;
  /** True when the precise diff timed out and fell back to coarse prefix/suffix diff. */
  degraded?: boolean;
  /** Strategy diagnostics (algorithm requested/used, timing, degradation reason). */
  meta?: DiffMeta;
}

export type EntryStatus =
  | "equal"
  | "different"
  | "left_only"
  | "right_only"
  | "left_newer"
  | "right_newer"
  | "unknown"
  | "error"
  | "link"
  | "folder_equal"
  | "folder_different"
  | "folder_left_only"
  | "folder_right_only"
  | "folder_error"
  | "folder_link";

export interface FolderRollupCounts {
  totalFiles: number;
  equal: number;
  different: number;
  leftOnly: number;
  rightOnly: number;
  errors: number;
  unknown: number;
  links: number;
}

export interface FolderEntry {
  name: string;
  relative_path: string;
  is_directory: boolean;
  status: EntryStatus;
  /** Derived size on left side (retained for backwards compatibility alongside `left`). */
  left_size: number | null;
  /** Derived size on right side (retained for backwards compatibility alongside `right`). */
  right_size: number | null;
  /** Derived mtime on left side (retained for backwards compatibility alongside `left`). */
  left_modified: number | null;
  /** Derived mtime on right side (retained for backwards compatibility alongside `right`). */
  right_modified: number | null;
  /** Full provider metadata for the left entry, when present. */
  left?: EntrySideInfo;
  /** Full provider metadata for the right entry, when present. */
  right?: EntrySideInfo;
  /** Per-entry comparison pipeline verdict, method, reasons, and errors. */
  detail?: ComparisonDetail;
  /** Descendant rollup counts for directory entries. */
  rollup?: FolderRollupCounts;
  children: FolderEntry[];
  is_ignored?: boolean;
  /** Recorded when rules-based document text extraction failed and fell back to binary comparison. */
  conversion_fallback?: string;
  /** Actual relative path on the left side when paired across different paths (alignment override or flatten). */
  left_path?: string;
  /** Actual relative path on the right side when paired across different paths (alignment override or flatten). */
  right_path?: string;
  /** Winning alignment override metadata when this pair was formed by an alignment rule. */
  alignment?: AlignmentMatchMeta;
  /** True in flatten mode when multiple files share this basename and require manual alignment. */
  ambiguous?: boolean;
  /** Collision group key in flatten mode for ambiguous basenames. */
  collision_group?: string;
}

export type FolderContentMode = ContentTest;

export interface FolderCompareOptions {
  compare_contents: boolean;
  /** Content comparison mode. Extends `compare_contents` for criteria-aware comparison. */
  content?: FolderContentMode;
  /** Full comparison criteria configuration (issue #18). Overrides legacy `compare_contents`/`content` when set. */
  criteria?: FolderCriteria;
  /** Optional comparison rules override used when `content === "rules"`. */
  rules?: Partial<ComparisonRules>;
  /** Optional manual/mask alignment overrides applied before default name matching (issue #21). */
  alignmentOverrides?: AlignmentOverride[];
  include_hidden: boolean;
  include_subfolders: boolean;
  file_filter: string;
  exclude_filter: string;
  respect_case: boolean;
  respect_gitignore?: boolean;
}

export interface FolderCompareResult {
  entries: FolderEntry[];
  stats: FolderStats;
}

export interface FolderStats {
  equal: number;
  different: number;
  left_only: number;
  right_only: number;
  folders_compared: number;
  errors?: number;
  unknown?: number;
  links?: number;
}

export type MergeChangeType =
  | "stable"
  | "left_changed"
  | "right_changed"
  | "both_same"
  | "conflict";

export interface MergeSegment {
  change_type: MergeChangeType;
  base_start: number | null;
  base_end: number | null;
  left_start: number | null;
  left_end: number | null;
  right_start: number | null;
  right_end: number | null;
  base_lines: string[];
  left_lines: string[];
  right_lines: string[];
  resolved: boolean;
  output: string[];
}

export interface MergeResult {
  segments: MergeSegment[];
  conflict_count: number;
  total_output_lines: number;
  /** Whether the merged file should end with a newline. */
  trailing_newline: boolean;
  /** True when an underlying diff timed out and fell back to coarse prefix/suffix diff. */
  degraded?: boolean;
}

/** @deprecated Use `ViewKind` from `@/lib/views` instead. */
export type ComparisonType = ViewKind;

export type FolderDisplayFilter = "all" | "diffs" | "left" | "right";

export interface Session {
  id: string;
  name: string;
  type: ComparisonType;
  left_path?: string;
  right_path?: string;
  base_path?: string;
  created: number;
  modified: number;
}

export type Theme = "light" | "dark" | "system";
