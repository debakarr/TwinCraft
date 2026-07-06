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
  content: string;
  change_type: ChangeType;
  inline_diffs: InlineDiff[];
}

export interface CompareStats {
  equal_lines: number;
  inserted_lines: number;
  deleted_lines: number;
  modified_lines: number;
  total_left: number;
  total_right: number;
}

export interface CompareResult {
  lines: DiffLine[];
  stats: CompareStats;
}

export interface TextCompareOptions {
  ignore_whitespace: boolean;
  ignore_case: boolean;
  ignore_blank_lines: boolean;
  word_wrap: boolean;
  tab_size: number;
}

export type EntryStatus =
  | "equal"
  | "different"
  | "left_only"
  | "right_only"
  | "left_newer"
  | "right_newer"
  | "left_orphan"
  | "right_orphan"
  | "folder_equal"
  | "folder_different"
  | "folder_left_only"
  | "folder_right_only"
  | "skipped"
  | "error";

export interface FolderEntry {
  name: string;
  relative_path: string;
  is_directory: boolean;
  status: EntryStatus;
  left_size: number | null;
  right_size: number | null;
  left_modified: number | null;
  right_modified: number | null;
  left_path: string | null;
  right_path: string | null;
  children: FolderEntry[];
  has_children: boolean;
  left_crc: number | null;
  right_crc: number | null;
}

export interface FolderCompareOptions {
  compare_contents: boolean;
  include_hidden: boolean;
  include_subfolders: boolean;
  file_filter: string | null;
  exclude_filter: string | null;
  respect_case: boolean;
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
  left_newer: number;
  right_newer: number;
  folders_compared: number;
}

export interface HexDiffBlock {
  offset: number;
  length: number;
  left_bytes: number[];
  right_bytes: number[];
}

export interface HexCompareResult {
  left_size: number;
  right_size: number;
  blocks: HexDiffBlock[];
  total_diffs: number;
}

export type CellStatus = "equal" | "different" | "left_only" | "right_only";
export type RowStatus = "equal" | "different" | "left_only" | "right_only";

export interface TableCell {
  value: string;
  status: CellStatus;
}

export interface TableRow {
  left_row_number: number | null;
  right_row_number: number | null;
  cells: TableCell[];
  row_status: RowStatus;
}

export interface TableSheet {
  name: string;
  headers: string[];
  rows: TableRow[];
}

export interface TableCompareResult {
  sheets: TableSheet[];
  left_row_count: number;
  right_row_count: number;
  diff_count: number;
}

export interface TableCompareOptions {
  key_column: number | null;
  ignore_case: boolean;
  ignore_whitespace: boolean;
  delimiter: string;
  align_by_name: boolean;
}

export interface ImageCompareResult {
  left_width: number;
  left_height: number;
  right_width: number;
  right_height: number;
  left_data_url: string;
  right_data_url: string;
  diff_data_url: string;
  diff_pixel_count: number;
  total_pixels: number;
  diff_percent: number;
  left_format: string;
  right_format: string;
}

export interface MediaTag {
  key: string;
  left_value: string | null;
  right_value: string | null;
  different: boolean;
}

export interface MediaCompareResult {
  left_format: string;
  right_format: string;
  left_duration: number | null;
  right_duration: number | null;
  left_bitrate: number | null;
  right_bitrate: number | null;
  tags: MediaTag[];
  tag_diff_count: number;
}

export interface VersionField {
  key: string;
  left_value: string | null;
  right_value: string | null;
  different: boolean;
}

export interface VersionCompareResult {
  fields: VersionField[];
  diff_count: number;
}

export interface RegistryEntry {
  key_path: string;
  value_name: string;
  left_value: string | null;
  right_value: string | null;
  different: boolean;
  left_only: boolean;
  right_only: boolean;
}

export interface RegistryCompareResult {
  entries: RegistryEntry[];
  diff_count: number;
  left_only_count: number;
  right_only_count: number;
}

export type MergeChangeType =
  | "stable"
  | "conflict"
  | "left_only"
  | "right_only"
  | "base_modified"
  | "both_modified";

export interface MergeLine {
  left_number: number | null;
  base_number: number | null;
  right_number: number | null;
  left_content: string | null;
  base_content: string | null;
  right_content: string | null;
  output: string;
  change_type: MergeChangeType;
  resolved: boolean;
}

export interface MergeResult {
  lines: MergeLine[];
  conflict_count: number;
  resolved_count: number;
  total_lines: number;
}

export type PatchLineType =
  | "context"
  | "added"
  | "removed"
  | "header"
  | "hunk_header"
  | "no_newline";

export interface PatchLine {
  line_type: PatchLineType;
  content: string;
  left_number: number | null;
  right_number: number | null;
}

export interface PatchHunk {
  old_start: number;
  old_count: number;
  new_start: number;
  new_count: number;
  lines: PatchLine[];
}

export interface PatchFile {
  old_path: string;
  new_path: string;
  hunks: PatchHunk[];
}

export interface PatchResult {
  files: PatchFile[];
  total_additions: number;
  total_deletions: number;
}

export type ComparisonType =
  | "text"
  | "merge"
  | "folder"
  | "sync"
  | "table"
  | "hex"
  | "picture"
  | "media"
  | "version"
  | "registry"
  | "patch";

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

export type Theme = "light" | "dark";
