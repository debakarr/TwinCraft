import { useState, useRef, useEffect } from "react";
import { clsx } from "clsx";
import { AlertTriangle, FileCode2, FileOutput, SlidersHorizontal } from "lucide-react";
import {
  SUPPORTED_ENCODINGS,
  formatEncodingLabel,
  type BomPolicy,
  type EncodingConfidence,
  type LineEnding,
} from "@/lib/text";

export interface SideDocumentState {
  encoding: string;
  bom: boolean;
  confidence: EncodingConfidence;
  lineEnding: LineEnding;
  mixedLineEndings: boolean;
  lineEndingCounts: Record<LineEnding, number>;
  finalNewline: boolean;
  convertedFrom?: string;
  extractorId?: string;
  conversionWarnings?: string[];
}

export interface SavePolicySettings {
  bomPolicy: BomPolicy;
  trimTrailingWhitespace: boolean;
  ensureFinalNewline: boolean | "preserve";
  normalizeLineEndings: boolean;
}

export const DEFAULT_SAVE_POLICY: SavePolicySettings = {
  bomPolicy: "preserve",
  trimTrailingWhitespace: false,
  ensureFinalNewline: "preserve",
  normalizeLineEndings: true,
};

export type TextTransformAction =
  | { kind: "eol"; to: LineEnding }
  | { kind: "trim-trailing" }
  | { kind: "tabs-to-spaces" }
  | { kind: "spaces-to-tabs" }
  | { kind: "ensure-final-newline"; present: boolean };

export interface EncodingControlsProps {
  leftDocState: SideDocumentState;
  rightDocState: SideDocumentState;
  leftEncodingOverride: string;
  rightEncodingOverride: string;
  onChangeLeftEncoding: (encoding: string) => void;
  onChangeRightEncoding: (encoding: string) => void;
  compareLineEndings: boolean;
  onToggleCompareLineEndings: () => void;
  savePolicy: SavePolicySettings;
  onChangeSavePolicy: (patch: Partial<SavePolicySettings>) => void;
  onRequestTransform: (side: "left" | "right", action: TextTransformAction) => void;
  onSaveAsText?: (side: "left" | "right") => void;
  readOnly?: boolean;
  disabled?: boolean;
}

function eolShort(eol: LineEnding, mixed: boolean): string {
  const base = eol === "\r\n" ? "CRLF" : eol === "\r" ? "CR" : "LF";
  return mixed ? `Mixed (${base})` : base;
}

export function EncodingControls({
  leftDocState,
  rightDocState,
  leftEncodingOverride,
  rightEncodingOverride,
  onChangeLeftEncoding,
  onChangeRightEncoding,
  compareLineEndings,
  onToggleCompareLineEndings,
  savePolicy,
  onChangeSavePolicy,
  onRequestTransform,
  onSaveAsText,
  readOnly,
  disabled,
}: EncodingControlsProps) {
  const [open, setOpen] = useState(false);
  const [transformSide, setTransformSide] = useState<"left" | "right">("left");
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const anyMixed = leftDocState.mixedLineEndings || rightDocState.mixedLineEndings;
  const anyConverted = Boolean(leftDocState.convertedFrom || rightDocState.convertedFrom);
  const targetConverted =
    transformSide === "left"
      ? Boolean(leftDocState.convertedFrom)
      : Boolean(rightDocState.convertedFrom);

  const triggerLabel = `${formatEncodingLabel(leftDocState.encoding, leftDocState.bom)} · ${eolShort(leftDocState.lineEnding, leftDocState.mixedLineEndings)}`;

  return (
    <div ref={containerRef} className="relative inline-flex items-center gap-1">
      <button
        type="button"
        disabled={disabled}
        data-testid="encoding-controls-btn"
        title="Encoding, line endings, and text transforms"
        onClick={() => setOpen((v) => !v)}
        className={clsx(
          "toolbar-btn inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
          open
            ? "bg-dv-blue/15 text-dv-blue"
            : "text-dv-text-muted hover:text-dv-text",
          disabled && "opacity-40 cursor-not-allowed"
        )}
      >
        <FileCode2 size={14} />
        <span className="max-w-[140px] truncate">{triggerLabel}</span>
        {anyMixed && (
          <AlertTriangle
            size={12}
            data-testid="mixed-eol-badge"
            className="text-amber-500 shrink-0"
            aria-label="Mixed line endings detected"
          />
        )}
      </button>

      {anyConverted && (
        <span
          data-testid="converted-document-badge"
          className="inline-flex items-center gap-1 rounded bg-dv-blue/15 px-1.5 py-0.5 text-[11px] font-medium text-dv-blue"
          title="Document was converted to plain text for comparison (read-only)"
        >
          Converted from {leftDocState.convertedFrom ?? rightDocState.convertedFrom}
        </span>
      )}

      {open && (
        <div
          role="dialog"
          aria-label="Encoding and line ending controls"
          data-testid="encoding-controls-popover"
          className="absolute right-0 top-full z-40 mt-1 w-80 rounded-lg border border-dv-border bg-dv-panel p-3 text-xs text-dv-text shadow-lg space-y-3"
        >
          {/* Per-session encoding override */}
          <div className="space-y-2">
            <div className="flex items-center gap-1.5 font-semibold text-dv-text-muted uppercase tracking-wide text-[10px]">
              <SlidersHorizontal size={11} /> Encoding (Session Override)
            </div>
            {(
              [
                {
                  side: "left" as const,
                  label: "Left",
                  state: leftDocState,
                  value: leftEncodingOverride,
                  onChange: onChangeLeftEncoding,
                },
                {
                  side: "right" as const,
                  label: "Right",
                  state: rightDocState,
                  value: rightEncodingOverride,
                  onChange: onChangeRightEncoding,
                },
              ] as const
            ).map((item) => (
              <div key={item.side} className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor={`enc-select-${item.side}`} className="font-medium">
                    {item.label}:
                  </label>
                  <span
                    data-testid={`encoding-detected-${item.side}`}
                    className="text-[11px] text-dv-text-muted"
                  >
                    {formatEncodingLabel(item.state.encoding, item.state.bom, item.state.confidence)}
                  </span>
                </div>
                <select
                  id={`enc-select-${item.side}`}
                  data-testid={`encoding-select-${item.side}`}
                  value={item.value || "auto"}
                  disabled={Boolean(item.state.convertedFrom)}
                  onChange={(e) => item.onChange(e.target.value === "auto" ? "" : e.target.value)}
                  className="w-full rounded border border-dv-border bg-dv-bg px-2 py-1 text-xs text-dv-text disabled:opacity-50"
                >
                  <option value="auto">
                    Auto ({formatEncodingLabel(item.state.encoding, item.state.bom)})
                  </option>
                  {SUPPORTED_ENCODINGS.map((enc) => (
                    <option key={enc.id} value={enc.id}>
                      {enc.label}
                    </option>
                  ))}
                </select>
                {item.state.mixedLineEndings && (
                  <div
                    data-testid={`mixed-eol-warning-${item.side}`}
                    className="flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400"
                  >
                    <AlertTriangle size={11} />
                    <span>
                      Mixed line endings (LF: {item.state.lineEndingCounts["\n"]}, CRLF:{" "}
                      {item.state.lineEndingCounts["\r\n"]}, CR: {item.state.lineEndingCounts["\r"]})
                    </span>
                  </div>
                )}
              </div>
            ))}
          </div>

          <hr className="border-dv-border" />

          {/* Line ending comparison rule & Save policies */}
          <div className="space-y-1.5">
            <div className="font-semibold text-dv-text-muted uppercase tracking-wide text-[10px]">
              Line Endings &amp; Save Policy
            </div>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                data-testid="compare-line-endings-toggle"
                checked={compareLineEndings}
                onChange={onToggleCompareLineEndings}
              />
              <span>Compare line endings (CRLF vs LF)</span>
            </label>
            <div className="flex items-center justify-between gap-2">
              <span>UTF-8 BOM on save:</span>
              <select
                data-testid="bom-policy-select"
                value={savePolicy.bomPolicy}
                onChange={(e) =>
                  onChangeSavePolicy({ bomPolicy: e.target.value as BomPolicy })
                }
                className="rounded border border-dv-border bg-dv-bg px-1.5 py-0.5 text-xs"
              >
                <option value="preserve">Preserve</option>
                <option value="strip">Strip</option>
                <option value="add">Add</option>
              </select>
            </div>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                data-testid="save-trim-trailing-toggle"
                checked={savePolicy.trimTrailingWhitespace}
                onChange={(e) =>
                  onChangeSavePolicy({ trimTrailingWhitespace: e.target.checked })
                }
              />
              <span>Trim trailing whitespace on save</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                data-testid="save-ensure-newline-toggle"
                checked={savePolicy.ensureFinalNewline === true}
                onChange={(e) =>
                  onChangeSavePolicy({
                    ensureFinalNewline: e.target.checked ? true : "preserve",
                  })
                }
              />
              <span>Ensure final newline on save</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                data-testid="save-normalize-eol-toggle"
                checked={savePolicy.normalizeLineEndings}
                onChange={(e) =>
                  onChangeSavePolicy({ normalizeLineEndings: e.target.checked })
                }
              />
              <span>Normalize line endings on save</span>
            </label>
          </div>

          <hr className="border-dv-border" />

          {/* Whole-file text transforms (undoable with diff preview) */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-dv-text-muted uppercase tracking-wide text-[10px]">
                Text Transforms
              </span>
              <div className="inline-flex rounded border border-dv-border overflow-hidden text-[11px]">
                <button
                  type="button"
                  data-testid="transform-target-left"
                  onClick={() => setTransformSide("left")}
                  className={clsx(
                    "px-2 py-0.5",
                    transformSide === "left"
                      ? "bg-dv-blue/15 text-dv-blue font-medium"
                      : "text-dv-text-muted"
                  )}
                >
                  Left
                </button>
                <button
                  type="button"
                  data-testid="transform-target-right"
                  onClick={() => setTransformSide("right")}
                  className={clsx(
                    "px-2 py-0.5 border-l border-dv-border",
                    transformSide === "right"
                      ? "bg-dv-blue/15 text-dv-blue font-medium"
                      : "text-dv-text-muted"
                  )}
                >
                  Right
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-1">
              {(
                [
                  { id: "eol-lf", label: "Convert to LF", action: { kind: "eol", to: "\n" } },
                  { id: "eol-crlf", label: "Convert to CRLF", action: { kind: "eol", to: "\r\n" } },
                  { id: "eol-cr", label: "Convert to CR", action: { kind: "eol", to: "\r" } },
                  { id: "trim", label: "Trim trailing ws", action: { kind: "trim-trailing" } },
                  { id: "tabs-to-spaces", label: "Tabs → Spaces", action: { kind: "tabs-to-spaces" } },
                  { id: "spaces-to-tabs", label: "Spaces → Tabs", action: { kind: "spaces-to-tabs" } },
                  {
                    id: "ensure-nl",
                    label: "Add final newline",
                    action: { kind: "ensure-final-newline", present: true },
                  },
                  {
                    id: "strip-nl",
                    label: "Strip final newline",
                    action: { kind: "ensure-final-newline", present: false },
                  },
                ] as Array<{ id: string; label: string; action: TextTransformAction }>
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`transform-${item.id}`}
                  disabled={Boolean(readOnly || targetConverted)}
                  onClick={() => {
                    setOpen(false);
                    onRequestTransform(transformSide, item.action);
                  }}
                  className="rounded border border-dv-border px-2 py-1 text-left text-[11px] hover:bg-dv-bg disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          {anyConverted && onSaveAsText && (
            <>
              <hr className="border-dv-border" />
              <div className="space-y-1.5">
                <div className="font-semibold text-dv-text-muted uppercase tracking-wide text-[10px]">
                  Converted Document (Read-Only)
                </div>
                <div className="flex gap-1.5">
                  {leftDocState.convertedFrom && (
                    <button
                      type="button"
                      data-testid="save-as-text-left"
                      onClick={() => {
                        setOpen(false);
                        onSaveAsText("left");
                      }}
                      className="inline-flex flex-1 items-center justify-center gap-1 rounded border border-dv-border bg-dv-bg px-2 py-1 text-[11px] font-medium hover:border-dv-blue"
                    >
                      <FileOutput size={12} /> Save Left as text
                    </button>
                  )}
                  {rightDocState.convertedFrom && (
                    <button
                      type="button"
                      data-testid="save-as-text-right"
                      onClick={() => {
                        setOpen(false);
                        onSaveAsText("right");
                      }}
                      className="inline-flex flex-1 items-center justify-center gap-1 rounded border border-dv-border bg-dv-bg px-2 py-1 text-[11px] font-medium hover:border-dv-blue"
                    >
                      <FileOutput size={12} /> Save Right as text
                    </button>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
