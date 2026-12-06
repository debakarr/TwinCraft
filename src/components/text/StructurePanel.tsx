import { useDeferredValue, useMemo, useState } from "react";
import { useT, type MessageKey } from "@/lib/i18n";
import { clsx } from "clsx";
import { Copy } from "lucide-react";
import {
  compareStructuredText,
  formatStructureReport,
  structureLanguageLabel,
  type ArrayMatchMode,
  type StructureChange,
  type StructureChangeKind,
  type StructureLanguage,
} from "@/lib/structure";

export interface StructurePanelProps {
  leftDoc: string;
  rightDoc: string;
  leftLanguage: StructureLanguage;
  rightLanguage: StructureLanguage;
  /** Jump the text panes to a 1-based line on one side. */
  onJumpToLine?: (side: "left" | "right", line: number) => void;
}

/** Rows rendered at once; the summary still counts every change. */
const RENDER_LIMIT = 1000;

const KIND_META: Record<StructureChangeKind, { sign: string; className: string }> = {
  added: { sign: "+", className: "bg-tc-add-bg text-tc-equal" },
  removed: { sign: "−", className: "bg-tc-del-bg text-tc-left" },
  changed: { sign: "~", className: "bg-tc-diff-bg text-tc-diff" },
  type: { sign: "!", className: "bg-tc-moved-bg text-tc-accent" },
};

const KIND_LABEL: Record<StructureChangeKind, MessageKey> = {
  added: "text.structure.kind.added",
  removed: "text.structure.kind.removed",
  changed: "text.structure.kind.changed",
  type: "text.structure.kind.type",
};
const KIND_CHIP: Record<StructureChangeKind, MessageKey> = {
  added: "text.structure.chip.added",
  removed: "text.structure.chip.removed",
  changed: "text.structure.chip.changed",
  type: "text.structure.chip.type",
};
const KIND_LOWER: Record<StructureChangeKind, MessageKey> = {
  added: "text.structure.lower.added",
  removed: "text.structure.lower.removed",
  changed: "text.structure.lower.changed",
  type: "text.structure.lower.type",
};

const KINDS: StructureChangeKind[] = ["added", "removed", "changed", "type"];

function parseKeyList(raw: string): string[] {
  return raw
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
}

export function StructurePanel({
  leftDoc,
  rightDoc,
  leftLanguage,
  rightLanguage,
  onJumpToLine,
}: StructurePanelProps) {
  const tr = useT();
  const [arrayMatch, setArrayMatch] = useState<ArrayMatchMode>("index");
  const [arrayKey, setArrayKey] = useState("id");
  const [tolerance, setTolerance] = useState("0");
  const [ignoreCase, setIgnoreCase] = useState(false);
  const [ignoreKeysRaw, setIgnoreKeysRaw] = useState("");
  const [hidden, setHidden] = useState<Set<StructureChangeKind>>(() => new Set());
  const [copied, setCopied] = useState(false);

  // Typing in a pane re-diffs the text first; the structure catches up a frame later.
  const left = useDeferredValue(leftDoc);
  const right = useDeferredValue(rightDoc);
  const ignoreKeys = useDeferredValue(ignoreKeysRaw);

  const outcome = useMemo(() => {
    const tol = Number(tolerance);
    return compareStructuredText(left, right, {
      allowComments: true,
      leftLanguage,
      rightLanguage,
      arrayMatch,
      arrayKey,
      numericTolerance: Number.isFinite(tol) && tol > 0 ? tol : 0,
      ignoreCase,
      ignoreKeys: parseKeyList(ignoreKeys),
    });
  }, [left, right, leftLanguage, rightLanguage, arrayMatch, arrayKey, tolerance, ignoreCase, ignoreKeys]);

  const visible = useMemo<StructureChange[]>(() => {
    if (!outcome.ok) return [];
    return outcome.result.changes.filter((c) => !hidden.has(c.kind));
  }, [outcome, hidden]);

  const toggleKind = (kind: StructureChangeKind) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  };

  const handleCopy = async () => {
    if (!outcome.ok) return;
    try {
      await navigator.clipboard.writeText(formatStructureReport(outcome.result));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  const textDiffers = leftDoc !== rightDoc;

  return (
    <div className="flex h-full flex-col gap-2" data-testid="structure-panel">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 shrink-0">
        <label className="flex items-center gap-1.5">
          <span className="text-tc-text-muted">{tr("text.structure.arrays")}</span>
          <select
            data-testid="structure-array-match"
            value={arrayMatch}
            onChange={(e) => setArrayMatch(e.target.value as ArrayMatchMode)}
            className="rounded border border-tc-border bg-tc-panel px-1 py-0.5 text-xs"
          >
            <option value="index">{tr("text.structure.byPosition")}</option>
            <option value="unordered">{tr("text.structure.ignoreOrder")}</option>
            <option value="key">{tr("text.structure.byKey")}</option>
          </select>
        </label>
        {arrayMatch === "key" && (
          <label className="flex items-center gap-1.5">
            <span className="text-tc-text-muted">{tr("text.structure.key")}</span>
            <input
              data-testid="structure-array-key"
              value={arrayKey}
              onChange={(e) => setArrayKey(e.target.value)}
              className="w-20 rounded border border-tc-border bg-tc-panel px-1 py-0.5 font-mono text-xs"
            />
          </label>
        )}
        <label className="flex items-center gap-1.5">
          <span className="text-tc-text-muted">{tr("text.structure.tolerance")}</span>
          <input
            data-testid="structure-tolerance"
            type="number"
            min={0}
            step="any"
            value={tolerance}
            onChange={(e) => setTolerance(e.target.value)}
            className="w-20 rounded border border-tc-border bg-tc-panel px-1 py-0.5 text-xs"
          />
        </label>
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            data-testid="structure-ignore-case"
            checked={ignoreCase}
            onChange={(e) => setIgnoreCase(e.target.checked)}
          />
          <span>{tr("text.structure.ignoreCase")}</span>
        </label>
        <label className="flex items-center gap-1.5">
          <span className="text-tc-text-muted">{tr("text.structure.ignoreKeys")}</span>
          <input
            data-testid="structure-ignore-keys"
            value={ignoreKeysRaw}
            placeholder="updatedAt, etag"
            onChange={(e) => setIgnoreKeysRaw(e.target.value)}
            className="w-36 rounded border border-tc-border bg-tc-panel px-1 py-0.5 font-mono text-xs"
          />
        </label>
        <button
          type="button"
          data-testid="structure-copy"
          onClick={() => void handleCopy()}
          disabled={!outcome.ok}
          className="ml-auto inline-flex items-center gap-1 rounded border border-tc-border px-2 py-0.5 text-xs text-tc-text-muted hover:text-tc-text disabled:opacity-40"
        >
          <Copy size={12} /> {copied ? tr("text.structure.copied") : tr("text.structure.copy")}
        </button>
      </div>

      {!outcome.ok ? (
        <div role="alert" data-testid="structure-error" className="text-tc-error">
          {tr("text.structure.parseError", {
            side: outcome.side,
            language: structureLanguageLabel(outcome.language),
            message: outcome.error.message,
            line: outcome.error.line,
            column: outcome.error.column,
          })}
        </div>
      ) : (
        <>
          <div
            role="status"
            data-testid="structure-summary"
            className="flex flex-wrap items-center gap-2 shrink-0"
          >
            {outcome.result.equal ? (
              <span className="font-medium text-tc-equal">
                {textDiffers ? tr("text.structure.equalFormatting") : tr("text.structure.equal")}
              </span>
            ) : (
              <>
                <span className="font-medium">
                  {outcome.result.truncated
                    ? tr("text.structure.totalTruncated", { count: outcome.result.summary.total })
                    : tr("text.structure.total", { count: outcome.result.summary.total })}
                </span>
                {KINDS.map((kind) => {
                  const count = outcome.result.summary[kind];
                  if (count === 0) return null;
                  const meta = KIND_META[kind];
                  const off = hidden.has(kind);
                  return (
                    <button
                      key={kind}
                      type="button"
                      aria-pressed={!off}
                      data-testid={`structure-filter-${kind}`}
                      title={
                        off
                          ? tr("text.structure.show", { kind: tr(KIND_LOWER[kind]) })
                          : tr("text.structure.hide", { kind: tr(KIND_LOWER[kind]) })
                      }
                      onClick={() => toggleKind(kind)}
                      className={clsx(
                        "rounded px-1.5 py-0.5 font-medium",
                        meta.className,
                        off && "opacity-40 line-through"
                      )}
                    >
                      {meta.sign} {tr(KIND_CHIP[kind], { count })}
                    </button>
                  );
                })}
              </>
            )}
            {(outcome.duplicateKeys.left.length > 0 || outcome.duplicateKeys.right.length > 0) && (
              <span data-testid="structure-duplicates" className="text-amber-600 dark:text-amber-400">
                {tr("text.structure.duplicates", {
                  keys: [...new Set([...outcome.duplicateKeys.left, ...outcome.duplicateKeys.right])].join(", "),
                })}
              </span>
            )}
          </div>

          {visible.length > 0 && (
            <ul
              aria-label={tr("text.structure.list")}
              data-testid="structure-list"
              className="flex-1 min-h-0 overflow-auto rounded border border-tc-border divide-y divide-tc-border"
            >
              {visible.slice(0, RENDER_LIMIT).map((change, idx) => {
                const meta = KIND_META[change.kind];
                const jumpSide: "left" | "right" = change.rightLine !== undefined ? "right" : "left";
                const jumpLine = change.rightLine ?? change.leftLine;
                return (
                  <li key={`${change.pathText}:${change.kind}:${idx}`} data-testid="structure-row">
                    <button
                      type="button"
                      disabled={!onJumpToLine || jumpLine === undefined}
                      onClick={() => jumpLine !== undefined && onJumpToLine?.(jumpSide, jumpLine)}
                      title={jumpLine !== undefined ? tr("text.structure.goTo", { side: jumpSide, line: jumpLine }) : undefined}
                      className="flex w-full items-baseline gap-2 px-2 py-1 text-left hover:bg-tc-selected-bg disabled:cursor-default"
                    >
                      <span
                        aria-label={tr(KIND_LABEL[change.kind])}
                        className={clsx("w-4 shrink-0 rounded text-center font-bold", meta.className)}
                      >
                        {meta.sign}
                      </span>
                      <span className="font-mono text-tc-text break-all" data-testid="structure-path">
                        {change.pathText}
                      </span>
                      <span className="ml-auto flex shrink-0 items-baseline gap-1.5 font-mono text-[11px]">
                        {change.leftPreview !== undefined && (
                          <span className="text-tc-left" title={tr("text.structure.leftValue")}>
                            {change.leftPreview}
                          </span>
                        )}
                        {change.leftPreview !== undefined && change.rightPreview !== undefined && (
                          <span aria-hidden className="text-tc-text-muted">
                            →
                          </span>
                        )}
                        {change.rightPreview !== undefined && (
                          <span className="text-tc-right" title={tr("text.structure.rightValue")}>
                            {change.rightPreview}
                          </span>
                        )}
                        <span className="text-tc-text-muted">
                          {change.leftLine !== undefined ? `L${change.leftLine}` : ""}
                          {change.leftLine !== undefined && change.rightLine !== undefined ? " " : ""}
                          {change.rightLine !== undefined ? `R${change.rightLine}` : ""}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {visible.length > RENDER_LIMIT && (
            <div className="text-tc-text-muted shrink-0">
              {tr("text.structure.limited", { shown: RENDER_LIMIT, total: visible.length })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
