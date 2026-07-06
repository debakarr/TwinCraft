import { useState, useEffect, useCallback } from "react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { compareTableFiles } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";
import type { TableCompareResult, TableCell } from "@/types";
import { clsx } from "clsx";
import { KeyRound, CaseSensitive, Space } from "lucide-react";

export function TableView() {
  const { activeParams, fontSize } = useAppStore();
  const [leftPath, setLeftPath] = useState(activeParams?.left ?? "");
  const [rightPath, setRightPath] = useState(activeParams?.right ?? "");
  const [result, setResult] = useState<TableCompareResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeSheet, setActiveSheet] = useState(0);
  const [showOnlyDiffs, setShowOnlyDiffs] = useState(false);
  const [ignoreCase, setIgnoreCase] = useState(false);
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [keyColumn, setKeyColumn] = useState<number | null>(null);

  const runCompare = useCallback(async () => {
    if (!leftPath || !rightPath) return;
    setLoading(true);
    setError(null);
    try {
      const r = await compareTableFiles(leftPath, rightPath, {
        key_column: keyColumn,
        ignore_case: ignoreCase,
        ignore_whitespace: ignoreWhitespace,
        delimiter: ",",
        align_by_name: false,
      });
      setResult(r);
      setActiveSheet(0);
    } catch (e) {
      setError(String(e));
      setResult(null);
    } finally {
      setLoading(false);
    }
  }, [leftPath, rightPath, keyColumn, ignoreCase, ignoreWhitespace]);

  useEffect(() => {
    if (leftPath && rightPath) runCompare();
  }, [runCompare]);

  const sheet = result?.sheets[activeSheet];
  const visibleRows = sheet?.rows.filter(
    (r) => !showOnlyDiffs || r.row_status !== "equal"
  );

  const renderCellValue = (cell: TableCell, side: "left" | "right") => {
    const parts = cell.value.split("\n");
    const val = side === "left" ? parts[0] ?? "" : parts[1] ?? "";
    return val;
  };
  void renderCellValue;

  return (
    <ComparisonShell
      type="table"
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={setLeftPath}
      onRightPathChange={setRightPath}
      onRefresh={runCompare}
      loading={loading}
      toolbar={
        <>
          <ToolButton
            title="Use first column as key"
            active={keyColumn === 0}
            onClick={() => setKeyColumn(keyColumn === 0 ? null : 0)}
          >
            <KeyRound size={16} /> Key
          </ToolButton>
          <ToolButton
            title="Ignore case"
            active={ignoreCase}
            onClick={() => setIgnoreCase(!ignoreCase)}
          >
            <CaseSensitive size={16} />
          </ToolButton>
          <ToolButton
            title="Ignore whitespace"
            active={ignoreWhitespace}
            onClick={() => setIgnoreWhitespace(!ignoreWhitespace)}
          >
            <Space size={16} />
          </ToolButton>
          <ToolSeparator />
          <ToolButton
            title="Show differences only"
            active={showOnlyDiffs}
            onClick={() => setShowOnlyDiffs(!showOnlyDiffs)}
          >
            Diffs only
          </ToolButton>
          {result && result.sheets.length > 1 && (
            <>
              <ToolSeparator />
              <div className="flex items-center gap-1">
                {result.sheets.map((s, i) => (
                  <button
                    key={i}
                    onClick={() => setActiveSheet(i)}
                    className={clsx(
                      "px-2 py-0.5 rounded text-xs",
                      i === activeSheet ? "bg-bc-blue text-white" : "text-bc-text-muted hover:bg-bc-bg"
                    )}
                  >
                    {s.name}
                  </button>
                ))}
              </div>
            </>
          )}
        </>
      }
      footer={
        <div className="flex items-center gap-4">
          {result && (
            <>
              <span>Left rows: {result.left_row_count}</span>
              <span>Right rows: {result.right_row_count}</span>
              <span className="text-bc-diff">Differences: {result.diff_count}</span>
            </>
          )}
          {error && <span className="text-bc-diff">Error: {error}</span>}
        </div>
      }
    >
      {error ? (
        <div className="flex items-center justify-center h-full text-bc-diff p-4 text-center">
          {error}
        </div>
      ) : !result || !sheet ? (
        <div className="flex items-center justify-center h-full text-bc-text-muted">
          {loading ? "Comparing..." : "Select CSV files to compare"}
        </div>
      ) : (
        <div className="h-full overflow-auto">
          <table className="w-full text-sm border-collapse">
            <thead className="sticky top-0 bg-bc-panel border-b-2 border-bc-border z-10">
              <tr>
                <th className="px-2 py-1.5 text-left font-medium border-r border-bc-border w-12">L#</th>
                <th className="px-2 py-1.5 text-left font-medium border-r border-bc-border w-12">R#</th>
                {sheet.headers.map((h, i) => (
                  <th key={i} className="px-3 py-1.5 text-left font-medium border-r border-bc-border last:border-r-0">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visibleRows?.map((row, ri) => (
                <tr
                  key={ri}
                  className={clsx(
                    "border-b border-bc-border/30",
                    row.row_status === "different" && "bg-bc-diff-bg/50 dark:bg-bc-diff-bg-dark/30",
                    row.row_status === "left_only" && "bg-bc-del-bg/50 dark:bg-bc-del-bg-dark/30",
                    row.row_status === "right_only" && "bg-bc-add-bg/50 dark:bg-bc-add-bg-dark/30"
                  )}
                >
                  <td className="px-2 py-1 text-xs text-bc-text-muted border-r border-bc-border/30 tabular-nums">
                    {row.left_row_number ?? ""}
                  </td>
                  <td className="px-2 py-1 text-xs text-bc-text-muted border-r border-bc-border/30 tabular-nums">
                    {row.right_row_number ?? ""}
                  </td>
                  {row.cells.map((cell, ci) => (
                    <TableCellView key={ci} cell={cell} fontSize={fontSize} />
                  ))}
                </tr>
              ))}
              {visibleRows && visibleRows.length === 0 && (
                <tr>
                  <td colSpan={sheet.headers.length + 2} className="text-center text-bc-text-muted py-8">
                    No rows to display
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </ComparisonShell>
  );
}

function TableCellView({ cell, fontSize }: { cell: TableCell; fontSize: number }) {
  const parts = cell.value.split("\n");
  const leftVal = parts[0] ?? "";
  const rightVal = parts[1] ?? "";

  const colorClass =
    cell.status === "different"
      ? "text-bc-diff"
      : cell.status === "left_only"
      ? "text-bc-left"
      : cell.status === "right_only"
      ? "text-bc-right"
      : "text-bc-text";

  return (
    <td
      className={clsx(
        "px-3 py-1 border-r border-bc-border/30 last:border-r-0",
        colorClass
      )}
      style={{ fontSize: fontSize * 0.9 }}
      title={`Left: ${leftVal}\nRight: ${rightVal}`}
    >
      {cell.status === "different" ? (
        <span>
          <span className="line-through text-bc-left/60">{leftVal}</span>
          <span className="ml-1">{rightVal}</span>
        </span>
      ) : cell.status === "left_only" ? (
        leftVal
      ) : cell.status === "right_only" ? (
        rightVal
      ) : (
        leftVal
      )}
    </td>
  );
}
