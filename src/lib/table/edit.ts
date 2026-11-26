/**
 * Pure table editing operations (cell edit, add/delete row, add/delete column, undo/redo).
 *
 * Worker-safe: zero React, DOM, or fileStore imports.
 */
import type { TableColumn, TableDocument, TableRow } from "./types";

export type TableSide = "left" | "right";

export type TableEditOp =
  | {
      kind: "set-cell";
      side: TableSide;
      rowIndex: number;
      colIndex: number;
      oldValue: string;
      newValue: string;
    }
  | {
      kind: "add-row";
      side: TableSide;
      rowIndex: number;
      cells: string[];
    }
  | {
      kind: "delete-row";
      side: TableSide;
      rowIndex: number;
      removedRow: TableRow;
    }
  | {
      kind: "add-column";
      side: TableSide;
      colIndex: number;
      label: string;
    }
  | {
      kind: "delete-column";
      side: TableSide;
      colIndex: number;
      removedColumn: TableColumn;
      removedCells: string[];
    };

export interface TableEditHistory {
  undoStack: TableEditOp[];
  redoStack: TableEditOp[];
}

export function createTableEditHistory(): TableEditHistory {
  return { undoStack: [], redoStack: [] };
}

function cloneDocument(doc: TableDocument): TableDocument {
  return {
    ...doc,
    columns: doc.columns.map((c) => ({ ...c })),
    rows: doc.rows.map((r) => ({ ...r, cells: [...r.cells] })),
  };
}

/** Apply a single `TableEditOp` forward onto `doc`, returning a new `TableDocument`. */
export function applyTableEditOp(doc: TableDocument, op: TableEditOp): TableDocument {
  const next = cloneDocument(doc);
  if (op.kind === "set-cell") {
    const row = next.rows[op.rowIndex];
    if (!row) return next;
    while (row.cells.length <= op.colIndex) row.cells.push("");
    row.cells[op.colIndex] = op.newValue;
    return next;
  }
  if (op.kind === "add-row") {
    const cells = op.cells.length > 0 ? [...op.cells] : new Array<string>(next.columns.length).fill("");
    const insertAt = Math.max(0, Math.min(next.rows.length, op.rowIndex));
    const sourceLine =
      insertAt > 0 ? next.rows[insertAt - 1].sourceLine + 1 : next.hasHeader ? 2 : 1;
    next.rows.splice(insertAt, 0, {
      key: `added_${Date.now()}_${insertAt}`,
      cells,
      sourceLine,
    });
    return next;
  }
  if (op.kind === "delete-row") {
    if (op.rowIndex >= 0 && op.rowIndex < next.rows.length) {
      next.rows.splice(op.rowIndex, 1);
    }
    return next;
  }
  if (op.kind === "add-column") {
    const idx = Math.max(0, Math.min(next.columns.length, op.colIndex));
    const existingKeys = new Set(next.columns.map((c) => c.key.toLowerCase()));
    let key = op.label.trim() || `col${idx + 1}`;
    let suffix = 2;
    while (existingKeys.has(key.toLowerCase())) {
      key = `${op.label.trim() || "col"}_${suffix++}`;
    }
    next.columns.splice(idx, 0, {
      key,
      label: op.label.trim() || key,
      index: idx,
      type: "text",
      inferred: false,
    });
    next.columns.forEach((c, i) => {
      c.index = i;
    });
    for (const r of next.rows) {
      while (r.cells.length < idx) r.cells.push("");
      r.cells.splice(idx, 0, "");
    }
    return next;
  }
  if (op.kind === "delete-column") {
    if (op.colIndex >= 0 && op.colIndex < next.columns.length) {
      next.columns.splice(op.colIndex, 1);
      next.columns.forEach((c, i) => {
        c.index = i;
      });
      for (const r of next.rows) {
        if (op.colIndex < r.cells.length) {
          r.cells.splice(op.colIndex, 1);
        }
      }
    }
    return next;
  }
  return next;
}

/** Invert a `TableEditOp` (for Undo). */
export function invertTableEditOp(doc: TableDocument, op: TableEditOp): TableDocument {
  const next = cloneDocument(doc);
  if (op.kind === "set-cell") {
    const row = next.rows[op.rowIndex];
    if (!row) return next;
    while (row.cells.length <= op.colIndex) row.cells.push("");
    row.cells[op.colIndex] = op.oldValue;
    return next;
  }
  if (op.kind === "add-row") {
    if (op.rowIndex >= 0 && op.rowIndex < next.rows.length) {
      next.rows.splice(op.rowIndex, 1);
    }
    return next;
  }
  if (op.kind === "delete-row") {
    const idx = Math.max(0, Math.min(next.rows.length, op.rowIndex));
    next.rows.splice(idx, 0, { ...op.removedRow, cells: [...op.removedRow.cells] });
    return next;
  }
  if (op.kind === "add-column") {
    if (op.colIndex >= 0 && op.colIndex < next.columns.length) {
      next.columns.splice(op.colIndex, 1);
      next.columns.forEach((c, i) => {
        c.index = i;
      });
      for (const r of next.rows) {
        if (op.colIndex < r.cells.length) r.cells.splice(op.colIndex, 1);
      }
    }
    return next;
  }
  if (op.kind === "delete-column") {
    const idx = Math.max(0, Math.min(next.columns.length, op.colIndex));
    next.columns.splice(idx, 0, { ...op.removedColumn });
    next.columns.forEach((c, i) => {
      c.index = i;
    });
    for (let i = 0; i < next.rows.length; i++) {
      const r = next.rows[i];
      while (r.cells.length < idx) r.cells.push("");
      r.cells.splice(idx, 0, op.removedCells[i] ?? "");
    }
    return next;
  }
  return next;
}

export function describeTableEditOp(op: TableEditOp, columns: readonly TableColumn[]): string {
  const sideLabel = op.side === "left" ? "Left" : "Right";
  if (op.kind === "set-cell") {
    const colLabel = columns[op.colIndex]?.label ?? `col${op.colIndex + 1}`;
    return `${sideLabel} row ${op.rowIndex + 1}, "${colLabel}": "${op.oldValue}" -> "${op.newValue}"`;
  }
  if (op.kind === "add-row") {
    return `${sideLabel}: add row at #${op.rowIndex + 1}`;
  }
  if (op.kind === "delete-row") {
    return `${sideLabel}: delete row #${op.rowIndex + 1}`;
  }
  if (op.kind === "add-column") {
    return `${sideLabel}: add column "${op.label}"`;
  }
  return `${sideLabel}: delete column "${op.removedColumn.label}"`;
}
