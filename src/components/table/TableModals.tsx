import { useState } from "react";
import { Lock, Save, Trash2, X } from "lucide-react";
import { LOCKED_TOOLTIP } from "@/lib/sessions";
import type { LineEnding } from "@/lib/text";
import {
  describeTableEditOp,
  type AlignedColumn,
  type ColumnImportance,
  type CsvSerializeOptions,
  type TableColumn,
  type TableColumnRule,
  type TableColumnType,
  type TableDocumentMeta,
  type TableEditOp,
  type TableSide,
} from "@/lib/table";

/* ---------------- Column Rule Configuration Modal ---------------- */

export interface TableColumnRuleModalProps {
  column: AlignedColumn;
  rule: TableColumnRule;
  isKeyColumn: boolean;
  canEdit: boolean;
  onApply: (nextRule: TableColumnRule, isKey: boolean) => void;
  onDeleteColumn?: (side: TableSide, colIndex: number) => void;
  onClose: () => void;
}

export function TableColumnRuleModal({
  column,
  rule,
  isKeyColumn,
  canEdit,
  onApply,
  onDeleteColumn,
  onClose,
}: TableColumnRuleModalProps) {
  const [type, setType] = useState<TableColumnType>(rule.type ?? column.type);
  const [importance, setImportance] = useState<ColumnImportance>(
    rule.importance ?? column.importance
  );
  const [tolerance, setTolerance] = useState<string>(
    rule.tolerance !== undefined ? String(rule.tolerance) : ""
  );
  const [allowGrouping, setAllowGrouping] = useState<boolean>(Boolean(rule.allowGrouping));
  const [caseSensitive, setCaseSensitive] = useState<boolean>(rule.caseSensitive !== false);
  const [trim, setTrim] = useState<boolean>(Boolean(rule.trim));
  const [dateFormats, setDateFormats] = useState<string>((rule.dateFormats ?? []).join(", "));
  const [isKey, setIsKey] = useState<boolean>(isKeyColumn);

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    const parsedTol = tolerance.trim() !== "" ? Number(tolerance.trim()) : undefined;
    const formats = dateFormats
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const next: TableColumnRule = {
      type,
      importance,
      ...(parsedTol !== undefined && Number.isFinite(parsedTol) && parsedTol >= 0
        ? { tolerance: parsedTol }
        : {}),
      allowGrouping,
      caseSensitive,
      trim,
      ...(formats.length > 0 ? { dateFormats: formats } : {}),
    };
    onApply(next, isKey);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Column rules for ${column.label}`}
      data-testid="table-column-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSave}
        className="w-full max-w-md rounded-lg border border-tc-border bg-tc-panel p-4 shadow-xl"
      >
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-tc-text">Column: {column.label}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded p-1 text-tc-text-muted hover:text-tc-text"
          >
            <X size={14} />
          </button>
        </div>

        <div className="space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-tc-text-muted">Data type</span>
              <select
                data-testid="col-rule-type"
                value={type}
                onChange={(e) => setType(e.target.value as TableColumnType)}
                className="rounded border border-tc-border bg-tc-bg px-2 py-1 text-tc-text"
              >
                <option value="text">Text</option>
                <option value="number">Number</option>
                <option value="date">Date</option>
                <option value="boolean">Boolean</option>
              </select>
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-tc-text-muted">Importance</span>
              <select
                data-testid="col-rule-importance"
                value={importance}
                onChange={(e) => setImportance(e.target.value as ColumnImportance)}
                className="rounded border border-tc-border bg-tc-bg px-2 py-1 text-tc-text"
              >
                <option value="important">Important</option>
                <option value="unimportant">Unimportant</option>
                <option value="ignore">Ignore (hide)</option>
              </select>
            </label>
          </div>

          {(type === "number" || type === "date") && (
            <label className="flex flex-col gap-1">
              <span className="text-tc-text-muted">
                {type === "number" ? "Numeric tolerance (absolute)" : "Date tolerance (ms)"}
              </span>
              <input
                type="number"
                step="any"
                min="0"
                data-testid="col-rule-tolerance"
                placeholder={type === "number" ? "e.g. 0.01" : "e.g. 60000 (1 min)"}
                value={tolerance}
                onChange={(e) => setTolerance(e.target.value)}
                className="rounded border border-tc-border bg-tc-bg px-2 py-1 font-mono text-tc-text"
              />
            </label>
          )}

          {type === "number" && (
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={allowGrouping}
                onChange={(e) => setAllowGrouping(e.target.checked)}
              />
              <span>Accept thousands grouping (e.g. 1,234.50)</span>
            </label>
          )}

          {type === "date" && (
            <label className="flex flex-col gap-1">
              <span className="text-tc-text-muted">Additional date formats (comma-separated)</span>
              <input
                type="text"
                placeholder="MM/DD/YYYY, DD-MMM-YYYY"
                value={dateFormats}
                onChange={(e) => setDateFormats(e.target.value)}
                className="rounded border border-tc-border bg-tc-bg px-2 py-1 font-mono text-tc-text"
              />
            </label>
          )}

          {type === "text" && (
            <div className="flex items-center gap-4">
              <label className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={caseSensitive}
                  onChange={(e) => setCaseSensitive(e.target.checked)}
                />
                <span>Case sensitive</span>
              </label>
              <label className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={trim}
                  onChange={(e) => setTrim(e.target.checked)}
                />
                <span>Trim whitespace</span>
              </label>
            </div>
          )}

          {column.left && column.right && (
            <label className="flex items-center gap-2 border-t border-tc-border/60 pt-2">
              <input
                type="checkbox"
                data-testid="col-rule-key"
                checked={isKey}
                onChange={(e) => setIsKey(e.target.checked)}
              />
              <span className="font-medium">Use as Row Key column</span>
            </label>
          )}

          {canEdit && onDeleteColumn && (column.left || column.right) && (
            <div className="flex flex-wrap items-center gap-2 border-t border-tc-border/60 pt-2">
              {column.left && (
                <button
                  type="button"
                  onClick={() => {
                    onDeleteColumn("left", column.left!.index);
                    onClose();
                  }}
                  className="flex items-center gap-1 rounded border border-rose-500/40 px-2 py-1 text-rose-700 hover:bg-rose-500/10 dark:text-rose-300"
                >
                  <Trash2 size={12} /> Remove from Left
                </button>
              )}
              {column.right && (
                <button
                  type="button"
                  onClick={() => {
                    onDeleteColumn("right", column.right!.index);
                    onClose();
                  }}
                  className="flex items-center gap-1 rounded border border-rose-500/40 px-2 py-1 text-rose-700 hover:bg-rose-500/10 dark:text-rose-300"
                >
                  <Trash2 size={12} /> Remove from Right
                </button>
              )}
            </div>
          )}
        </div>

        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded border border-tc-border px-3 py-1 text-xs text-tc-text-muted hover:text-tc-text"
          >
            Cancel
          </button>
          <button
            type="submit"
            data-testid="col-rule-apply"
            className="btn-primary rounded px-3 py-1 text-xs font-medium text-white"
          >
            Apply
          </button>
        </div>
      </form>
    </div>
  );
}

/* ---------------- Pre-Save Review Modal ---------------- */

export interface TableSaveReviewModalProps {
  side: TableSide;
  fileName: string;
  meta: TableDocumentMeta;
  columns: readonly TableColumn[];
  pendingOps: readonly TableEditOp[];
  isLocked: boolean;
  saving: boolean;
  onConfirm: (serializeOpts: CsvSerializeOptions, forceSaveAs: boolean) => void;
  onClose: () => void;
}

export function TableSaveReviewModal({
  side,
  fileName,
  meta,
  columns,
  pendingOps,
  isLocked,
  saving,
  onConfirm,
  onClose,
}: TableSaveReviewModalProps) {
  const [delimiter, setDelimiter] = useState(meta.delimiter || ",");
  const [alwaysQuote, setAlwaysQuote] = useState(false);
  const [lineEnding, setLineEnding] = useState<LineEnding>(meta.lineEnding || "\n");
  const isXlsx = meta.sourceFormat === "xlsx";

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Review pending edits for ${side}`}
      data-testid="table-save-review-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg rounded-lg border border-tc-border bg-tc-panel p-4 shadow-xl"
      >
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-tc-text">
            Review &amp; Save {side === "left" ? "Left" : "Right"} ({fileName})
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded p-1 text-tc-text-muted hover:text-tc-text"
          >
            <X size={14} />
          </button>
        </div>

        {isLocked && (
          <div className="mb-3 flex items-center gap-2 rounded border border-amber-400/50 bg-amber-500/10 p-2 text-xs text-amber-800 dark:text-amber-300">
            <Lock size={14} /> {LOCKED_TOOLTIP}
          </div>
        )}

        {isXlsx && (
          <div className="mb-3 rounded border border-amber-400/50 bg-amber-500/10 p-2 text-xs text-amber-800 dark:text-amber-300">
            XLSX workbooks cannot be overwritten in-place without losing formulas/styles. Saving
            will export the active sheet as CSV/TSV via Save As.
          </div>
        )}

        <div className="mb-3 max-h-40 overflow-auto rounded border border-tc-border bg-tc-bg p-2 font-mono text-[11px]">
          {pendingOps.length === 0 ? (
            <div className="text-tc-text-muted">No pending edits on this side.</div>
          ) : (
            <ul className="space-y-1">
              {pendingOps.slice(0, 50).map((op, i) => (
                <li key={i} className="truncate">
                  • {describeTableEditOp(op, columns)}
                </li>
              ))}
              {pendingOps.length > 50 && (
                <li className="text-tc-text-muted">…and {pendingOps.length - 50} more changes</li>
              )}
            </ul>
          )}
        </div>

        <div className="mb-4 grid grid-cols-3 gap-2 text-xs">
          <label className="flex flex-col gap-1">
            <span className="text-tc-text-muted">Delimiter</span>
            <select
              value={delimiter}
              onChange={(e) => setDelimiter(e.target.value)}
              className="rounded border border-tc-border bg-tc-bg px-2 py-1 text-tc-text"
            >
              <option value=",">Comma (,)</option>
              <option value={"\t"}>Tab (\t)</option>
              <option value=";">Semicolon (;)</option>
              <option value="|">Pipe (|)</option>
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-tc-text-muted">Line ending</span>
            <select
              value={lineEnding}
              onChange={(e) => setLineEnding(e.target.value as LineEnding)}
              className="rounded border border-tc-border bg-tc-bg px-2 py-1 text-tc-text"
            >
              <option value={"\n"}>LF (\n)</option>
              <option value={"\r\n"}>CRLF (\r\n)</option>
              <option value={"\r"}>CR (\r)</option>
            </select>
          </label>
          <label className="flex items-end gap-1.5 pb-1.5">
            <input
              type="checkbox"
              checked={alwaysQuote}
              onChange={(e) => setAlwaysQuote(e.target.checked)}
            />
            <span>Always quote</span>
          </label>
        </div>

        <div className="flex items-center justify-between text-[11px] text-tc-text-muted">
          <span>
            Encoding: {meta.encoding.toUpperCase()}
            {meta.bom ? " (BOM)" : ""}
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded border border-tc-border px-3 py-1 text-xs text-tc-text-muted hover:text-tc-text"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={isLocked || saving}
              data-testid="table-confirm-save-btn"
              onClick={() =>
                onConfirm(
                  {
                    delimiter,
                    lineEnding,
                    alwaysQuote,
                    includeHeader: meta.hasHeader,
                    finalNewline: meta.finalNewline,
                  },
                  isXlsx
                )
              }
              className="btn-primary flex items-center gap-1 rounded px-3 py-1 text-xs font-medium text-white disabled:opacity-40"
            >
              <Save size={12} /> {isXlsx ? "Export CSV..." : saving ? "Saving..." : "Save"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
