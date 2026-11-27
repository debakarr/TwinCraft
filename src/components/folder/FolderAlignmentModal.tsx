import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Link2, Plus, Trash2, X } from "lucide-react";
import {
  createAlignmentOverrideId,
  validateAlignmentOverrides,
  type AlignmentOverride,
} from "@/lib/folder";

export interface FolderAlignmentModalProps {
  overrides: readonly AlignmentOverride[];
  /** Optional prefilled left/right path when invoked from a row's "Align with…" context menu. */
  initialLeftPath?: string;
  initialRightPath?: string;
  onApply: (next: AlignmentOverride[]) => void;
  onClose: () => void;
}

export function FolderAlignmentModal({
  overrides,
  initialLeftPath = "",
  initialRightPath = "",
  onApply,
  onClose,
}: FolderAlignmentModalProps) {
  const [draft, setDraft] = useState<AlignmentOverride[]>(() => overrides.map((o) => ({ ...o })));
  const [leftMask, setLeftMask] = useState("*.js");
  const [rightMask, setRightMask] = useState("*.ts");
  const [leftPath, setLeftPath] = useState(initialLeftPath);
  const [rightPath, setRightPath] = useState(initialRightPath);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const validation = useMemo(() => validateAlignmentOverrides(draft), [draft]);
  const diagByRule = useMemo(() => {
    const map = new Map<string, typeof validation.diagnostics>();
    for (const d of validation.diagnostics) {
      const list = map.get(d.overrideId);
      if (list) list.push(d);
      else map.set(d.overrideId, [d]);
    }
    return map;
  }, [validation.diagnostics]);

  const addMaskRule = () => {
    if (!leftMask.trim() && !rightMask.trim()) return;
    setDraft((prev) => [
      ...prev,
      {
        id: createAlignmentOverrideId(),
        leftMask: leftMask.trim(),
        rightMask: rightMask.trim(),
        enabled: true,
      },
    ]);
    setLeftMask("");
    setRightMask("");
  };

  const addExplicitPair = () => {
    if (!leftPath.trim() && !rightPath.trim()) return;
    setDraft((prev) => [
      ...prev,
      {
        id: createAlignmentOverrideId(),
        leftMask: "",
        rightMask: "",
        leftPath: leftPath.trim(),
        rightPath: rightPath.trim(),
        enabled: true,
      },
    ]);
    setLeftPath("");
    setRightPath("");
  };

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/45 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="folder-alignment-title"
        data-testid="folder-alignment-dialog"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[88vh] w-full max-w-2xl flex-col rounded-lg border border-bc-border bg-bc-panel shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-bc-border px-4 py-3">
          <div className="flex items-center gap-2">
            <Link2 size={15} className="text-bc-blue" />
            <h2 id="folder-alignment-title" className="text-sm font-semibold text-bc-text">
              Alignment Overrides
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close alignment overrides dialog"
            className="rounded p-1 text-bc-text-muted hover:bg-bc-bg hover:text-bc-text"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-3 text-xs">
          <p className="text-bc-text-muted">
            Pair differently named files before standard name matching. Explicit path pairs take
            precedence over mask rules; among masks, the first enabled match wins.
          </p>

          {/* Add mask rule */}
          <fieldset className="space-y-2 rounded border border-bc-border p-3">
            <legend className="px-1 font-semibold uppercase tracking-wide text-bc-text-muted">
              Add mask rule (stem pairing)
            </legend>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                aria-label="Left alignment mask"
                data-testid="alignment-left-mask-input"
                value={leftMask}
                onChange={(e) => setLeftMask(e.target.value)}
                placeholder="*.js"
                className="flex-1 rounded border border-bc-border bg-bc-bg px-2 py-1 font-mono text-xs"
                spellCheck={false}
              />
              <span className="text-bc-text-muted">↔</span>
              <input
                type="text"
                aria-label="Right alignment mask"
                data-testid="alignment-right-mask-input"
                value={rightMask}
                onChange={(e) => setRightMask(e.target.value)}
                placeholder="*.ts"
                className="flex-1 rounded border border-bc-border bg-bc-bg px-2 py-1 font-mono text-xs"
                spellCheck={false}
              />
              <button
                type="button"
                data-testid="alignment-add-mask-btn"
                onClick={addMaskRule}
                className="toolbar-btn inline-flex items-center gap-1 rounded border border-bc-blue/40 bg-bc-blue/10 px-2.5 py-1 font-medium text-bc-blue"
              >
                <Plus size={12} /> Add rule
              </button>
            </div>
          </fieldset>

          {/* Add explicit path pair */}
          <fieldset className="space-y-2 rounded border border-bc-border p-3">
            <legend className="px-1 font-semibold uppercase tracking-wide text-bc-text-muted">
              Add explicit path pair (manual align)
            </legend>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                aria-label="Left explicit relative path"
                data-testid="alignment-left-path-input"
                value={leftPath}
                onChange={(e) => setLeftPath(e.target.value)}
                placeholder="src/old.txt"
                className="flex-1 rounded border border-bc-border bg-bc-bg px-2 py-1 font-mono text-xs"
                spellCheck={false}
              />
              <span className="text-bc-text-muted">↔</span>
              <input
                type="text"
                aria-label="Right explicit relative path"
                data-testid="alignment-right-path-input"
                value={rightPath}
                onChange={(e) => setRightPath(e.target.value)}
                placeholder="src/new.txt"
                className="flex-1 rounded border border-bc-border bg-bc-bg px-2 py-1 font-mono text-xs"
                spellCheck={false}
              />
              <button
                type="button"
                data-testid="alignment-add-pair-btn"
                onClick={addExplicitPair}
                className="toolbar-btn inline-flex items-center gap-1 rounded border border-bc-border px-2.5 py-1 font-medium text-bc-text hover:bg-bc-bg"
              >
                <Plus size={12} /> Add pair
              </button>
            </div>
          </fieldset>

          {/* Active rules list */}
          <div className="space-y-1.5">
            <h3 className="font-semibold uppercase tracking-wide text-bc-text-muted">
              Configured rules ({draft.length})
            </h3>
            {draft.length === 0 ? (
              <p className="text-bc-text-muted">No alignment overrides configured for this session.</p>
            ) : (
              <div className="space-y-1.5">
                {draft.map((rule, idx) => {
                  const diags = diagByRule.get(rule.id) ?? [];
                  const isExplicit = Boolean(rule.leftPath || rule.rightPath);
                  return (
                    <div
                      key={rule.id}
                      data-testid={`alignment-rule-row-${idx}`}
                      className="space-y-1 rounded border border-bc-border bg-bc-bg/50 px-3 py-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <label className="flex items-center gap-2 font-mono">
                          <input
                            type="checkbox"
                            checked={rule.enabled}
                            onChange={(e) =>
                              setDraft((prev) =>
                                prev.map((r) =>
                                  r.id === rule.id ? { ...r, enabled: e.target.checked } : r
                                )
                              )
                            }
                          />
                          <span className="rounded bg-bc-panel px-1.5 py-px font-sans text-[10px] font-semibold uppercase text-bc-text-muted">
                            {isExplicit ? "Pair" : "Mask"}
                          </span>
                          <span>
                            {isExplicit
                              ? `${rule.leftPath ?? ""} ↔ ${rule.rightPath ?? ""}`
                              : `${rule.leftMask} ↔ ${rule.rightMask}`}
                          </span>
                        </label>
                        <button
                          type="button"
                          data-testid={`alignment-remove-rule-${idx}`}
                          aria-label="Remove alignment rule"
                          onClick={() => setDraft((prev) => prev.filter((r) => r.id !== rule.id))}
                          className="toolbar-btn rounded p-1 text-bc-text-muted hover:text-bc-diff"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                      {diags.map((d, di) => (
                        <div
                          key={di}
                          role="alert"
                          className={
                            d.severity === "error"
                              ? "flex items-center gap-1 text-[11px] text-bc-error"
                              : "flex items-center gap-1 text-[11px] text-amber-700 dark:text-amber-300"
                          }
                        >
                          <AlertTriangle size={11} className="shrink-0" />
                          <span>{d.message}</span>
                        </div>
                      ))}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between border-t border-bc-border px-4 py-3">
          <div className="text-[11px] text-bc-text-muted">
            {!validation.valid && (
              <span className="font-medium text-bc-error" data-testid="alignment-validation-summary">
                Fix invalid rules before applying.
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-sm"
            >
              Cancel
            </button>
            <button
              type="button"
              data-testid="alignment-apply-btn"
              disabled={!validation.valid}
              onClick={() => {
                onApply(validation.validOverrides);
                onClose();
              }}
              className="btn-primary rounded-md px-3 py-1.5 text-sm font-medium text-white disabled:opacity-40"
            >
              Apply
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
