export type EditorSide = "left" | "right" | "output";

export interface EditorSelection {
  anchor: number;
  head: number;
}

/** Serializable view state saved/restored across tab switches. */
export interface EditorViewState {
  anchor: number;
  head: number;
  scrollTop: number;
  scrollLeft: number;
}

export type DiffDecorationKind = "equal" | "inserted" | "deleted" | "modified";

export interface InlineDecorationRange {
  from: number;
  to: number;
  kind: "inserted" | "deleted" | "modified" | "search-match" | "search-match-active";
}

export interface BookmarkDecoration {
  slot?: number;
  label?: string;
  moved?: boolean;
  preview?: string;
}

export interface SideDecorations {
  /** 1-based line number -> diff classification for that line. */
  lineClasses: Map<number, DiffDecorationKind>;
  /** Document character-offset inline highlight ranges, clamped to their lines. */
  inlineRanges: InlineDecorationRange[];
  /** Optional 1-based line number of the active/current diff line. */
  currentLine?: number;
  /** Optional 1-based line numbers marked unimportant by comparison rules. */
  unimportantLines?: Set<number>;
  /** Optional 1-based line number -> bookmark marker metadata. */
  bookmarks?: Map<number, BookmarkDecoration>;
}

/** Minimal delta describing a single contiguous replacement in a document. */
export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

export interface EditResult {
  doc: string;
  change: TextChange;
  selection: EditorSelection;
}

export interface DocDigest {
  hash: string;
  length: number;
}

export interface FileStatSnapshot {
  size: number;
  lastModified: number;
}
