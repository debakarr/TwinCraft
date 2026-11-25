export type SearchPane = "left" | "right" | "output";

export type SearchScope = "both" | "left" | "right" | "output";

export interface SearchQuery {
  text: string;
  regex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  /** Search only the current selection. */
  inSelection: boolean;
  /** Which panes to search. */
  scope: SearchScope;
  /** Treat `\n` in the query as a line break. */
  multiline: boolean;
}

export interface SearchMatch {
  pane: SearchPane;
  from: number; // document offset
  to: number;
  line: number; // 1-based
  column: number; // 1-based
  preview: string; // clipped to ~120 chars
}

export interface SearchResult {
  query: SearchQuery;
  matches: SearchMatch[];
  /** Per-pane counts, including panes with zero matches. */
  counts: Record<SearchPane, number>;
  truncated: boolean;
}

export interface ReplaceRequest {
  query: SearchQuery;
  replacement: string;
  target: "left" | "right" | "output" | "both";
  mode: "one" | "all" | "selection";
}

export interface Bookmark {
  pane: SearchPane;
  line: number;
  label?: string;
  createdAt: number;
  /** Optional numbered shortcut slot 0-9. */
  slot?: number;
  /** Snapshot of bookmarked line text used for re-anchoring on content mismatch. */
  lineText?: string;
  /** True when restored against a modified document hash until re-anchored. */
  moved?: boolean;
}

export interface PersistedBookmarksState {
  hashes: Partial<Record<SearchPane, string>>;
  items: Bookmark[];
}

export interface SearchSelectionRange {
  from: number;
  to: number;
}

export type SearchDocuments = Partial<Record<SearchPane, string>>;

export type SearchSelections = Partial<Record<SearchPane, SearchSelectionRange>>;

export interface LineMatchHighlight {
  /** 0-based start column on this line. */
  start: number;
  /** 0-based end column (exclusive) on this line. */
  end: number;
  /** True for the currently focused/active search match. */
  active: boolean;
}

export const DEFAULT_SEARCH_QUERY: SearchQuery = {
  text: "",
  regex: false,
  caseSensitive: false,
  wholeWord: false,
  inSelection: false,
  scope: "both",
  multiline: false,
};
