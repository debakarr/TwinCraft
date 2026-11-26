import type { TokenSpan } from "@/lib/compare/grammar";
import type { ComparisonRules } from "@/lib/compare/rules";
import type { DiffMeta } from "@/lib/diff/strategy";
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
  | "folder_equal"
  | "folder_different"
  | "folder_left_only"
  | "folder_right_only";

export interface FolderEntry {
  name: string;
  relative_path: string;
  is_directory: boolean;
  status: EntryStatus;
  left_size: number | null;
  right_size: number | null;
  left_modified: number | null;
  right_modified: number | null;
  children: FolderEntry[];
  is_ignored?: boolean;
  /** Recorded when rules-based document text extraction failed and fell back to binary comparison. */
  conversion_fallback?: string;
}

export type FolderContentMode = "none" | "binary" | "rules";

export interface FolderCompareOptions {
  compare_contents: boolean;
  /** Content comparison mode. Extends `compare_contents` for rule-aware comparison. */
  content?: FolderContentMode;
  /** Optional comparison rules override used when `content === "rules"`. */
  rules?: Partial<ComparisonRules>;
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
