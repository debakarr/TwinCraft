import { applyTextChange } from "./document";
import type { EditorSelection, TextChange } from "./types";

export const DEFAULT_MAX_UNDO_DEPTH = 500;
export const DEFAULT_COALESCE_MS = 500;

export interface UndoEntry<M = undefined> {
  from: number;
  to: number;
  deleted: string;
  inserted: string;
  selectionBefore: EditorSelection;
  selectionAfter: EditorSelection;
  timestamp: number;
  coalescable: boolean;
  metaBefore?: M;
  metaAfter?: M;
}

export interface RecordEditInput<M = undefined> {
  change: TextChange;
  deleted: string;
  selectionBefore: EditorSelection;
  selectionAfter: EditorSelection;
  timestamp?: number;
  coalescable?: boolean;
  metaBefore?: M;
  metaAfter?: M;
}

export interface UndoApplyResult<M = undefined> {
  doc: string;
  change: TextChange;
  selection: EditorSelection;
  meta?: M;
}

function canCoalesce<M>(
  prev: UndoEntry<M>,
  next: UndoEntry<M>,
  coalesceMs: number
): boolean {
  if (!prev.coalescable || !next.coalescable) return false;
  if (next.timestamp - prev.timestamp > coalesceMs) return false;
  if (prev.metaBefore !== undefined || next.metaBefore !== undefined) return false;

  // Consecutive forward single-char typing without newlines
  const prevIsPureInsert = prev.deleted.length === 0 && prev.inserted.length > 0;
  const nextIsSingleInsert =
    next.deleted.length === 0 &&
    next.inserted.length === 1 &&
    next.inserted !== "\n";
  if (prevIsPureInsert && nextIsSingleInsert && next.from === prev.from + prev.inserted.length) {
    return true;
  }

  // Consecutive single-char backward deletion (Backspace) without newlines
  const prevIsPureDelete = prev.inserted.length === 0 && prev.deleted.length > 0;
  const nextIsSingleDelete =
    next.inserted.length === 0 &&
    next.deleted.length === 1 &&
    next.deleted !== "\n";
  if (prevIsPureDelete && nextIsSingleDelete && next.to === prev.from) {
    return true;
  }

  return false;
}

/**
 * Delta-based per-pane undo/redo stack.
 * Stores only replaced substrings (`deleted` / `inserted`), keeping memory O(edit size)
 * even on 100k+ line documents.
 */
export class UndoStack<M = undefined> {
  private readonly maxDepth: number;
  private readonly coalesceMs: number;
  private undoItems: UndoEntry<M>[] = [];
  private redoItems: UndoEntry<M>[] = [];

  constructor(options?: { maxDepth?: number; coalesceMs?: number }) {
    this.maxDepth = options?.maxDepth ?? DEFAULT_MAX_UNDO_DEPTH;
    this.coalesceMs = options?.coalesceMs ?? DEFAULT_COALESCE_MS;
  }

  get undoCount(): number {
    return this.undoItems.length;
  }

  get redoCount(): number {
    return this.redoItems.length;
  }

  canUndo(): boolean {
    return this.undoItems.length > 0;
  }

  canRedo(): boolean {
    return this.redoItems.length > 0;
  }

  clear(): void {
    this.undoItems = [];
    this.redoItems = [];
  }

  record(input: RecordEditInput<M>): void {
    const entry: UndoEntry<M> = {
      from: input.change.from,
      to: input.change.to,
      deleted: input.deleted,
      inserted: input.change.insert,
      selectionBefore: input.selectionBefore,
      selectionAfter: input.selectionAfter,
      timestamp: input.timestamp ?? Date.now(),
      coalescable: input.coalescable ?? false,
      metaBefore: input.metaBefore,
      metaAfter: input.metaAfter,
    };

    // Any new edit invalidates the redo branch.
    this.redoItems = [];

    const prev = this.undoItems[this.undoItems.length - 1];
    if (prev && canCoalesce(prev, entry, this.coalesceMs)) {
      if (entry.deleted.length === 0) {
        // Append forward typed character
        prev.inserted += entry.inserted;
      } else {
        // Prepend backspaced character
        prev.from = entry.from;
        prev.deleted = entry.deleted + prev.deleted;
      }
      prev.selectionAfter = entry.selectionAfter;
      prev.timestamp = entry.timestamp;
      return;
    }

    this.undoItems.push(entry);
    if (this.undoItems.length > this.maxDepth) {
      this.undoItems.splice(0, this.undoItems.length - this.maxDepth);
    }
  }

  undo(doc: string): UndoApplyResult<M> | null {
    const entry = this.undoItems.pop();
    if (!entry) return null;

    const inverseChange: TextChange = {
      from: entry.from,
      to: entry.from + entry.inserted.length,
      insert: entry.deleted,
    };
    const nextDoc = applyTextChange(doc, inverseChange);
    this.redoItems.push(entry);
    return {
      doc: nextDoc,
      change: inverseChange,
      selection: entry.selectionBefore,
      meta: entry.metaBefore,
    };
  }

  redo(doc: string): UndoApplyResult<M> | null {
    const entry = this.redoItems.pop();
    if (!entry) return null;

    const forwardChange: TextChange = {
      from: entry.from,
      to: entry.to,
      insert: entry.inserted,
    };
    const nextDoc = applyTextChange(doc, forwardChange);
    this.undoItems.push(entry);
    return {
      doc: nextDoc,
      change: forwardChange,
      selection: entry.selectionAfter,
      meta: entry.metaAfter,
    };
  }
}
